# GET /free/status — 免费池定时抓取健康状态(接口契约)

> 对应 Issue #30。只读接口,用来回答一个问题:**nodes-sub 的免费池定时抓取还在不在按时跑、跑得对不对?**
> 实现:`routes/free.ts`(`handleFreeStatus`)、`free/health.ts`(判定纯函数 `assessHarvest`)。

## 范围

- 新路由 `GET /free/status`,后台免费池页 `{ADMIN_PATH}/free` 顶部显示同一份判定结果的横幅。
- **不返回任何节点 URI**(也不返回任何含 `://` 的字符串;源报错信息里的 URL 会被替换成 `<url>`)。
- 不改抓取逻辑,不改 cron。

## 鉴权与错误

按下面的顺序判断:

| 情况 | 状态码 | 响应体 |
|---|---|---|
| 没带 `Authorization: Bearer <PUSH_KEY>`,或 PUSH_KEY 不对,或服务端没配 PUSH_KEY | 401 | `Unauthorized` |
| 鉴权通过但方法不是 GET | 405 | `Method Not Allowed` |
| 没配 `DATABASE_URL`(免费池没有存储后端) | 503 | `{"error":"未配置 DATABASE_URL,免费池没有存储后端"}` |
| 正常 | 200 | 见下 |

PUSH_KEY 与 `/push`、`/free/pool` 用的是同一个(环境变量或后台设置)。

## 响应(200,`application/json`)

```jsonc
{
  "harvest": {
    "state": "ok",                // ok | degraded | overdue | never,判定见下
    "message": "正常:1 小时前跑完一轮,5 个源全部成功,入库 3120 条。", // 给人看的一句话
    "lastRunAt": "2026-12-09T11:00:40.000Z",   // 最近一轮最后一条记录的时间;never 时为 null
    "hoursSinceLastRun": 1,       // 距今小时数,保留 1 位小数;never 时为 null
    "intervalHours": 6,           // cron 周期
    "overdueAfterHours": 7,       // 超过这个小时数没新一轮 = overdue
    "lastRound": [                // 最近一轮每个源一行,按源 id 排序
      { "ts": "…", "source": "<源 id>", "ok": true, "parsed": 812, "kept": 640, "err": "" }
    ],
    "sourcesOk": 5,
    "sourcesFailed": 0,
    "keptLastRound": 3120,        // 最近一轮成功源的入库数之和
    "missingSources": []          // 当前已启用、但最近一轮里没有记录的源 id
  },
  "pool": {
    "total": 4012,                // free_node 总条数
    "creds": 1380,                // 不同凭据数
    "byProto": [{ "proto": "vless", "n": 1500 }]  // 按协议计数
  },
  "at": "2026-12-09T12:00:00.000Z" // 服务端生成响应的时间
}
```

### 「最近一轮」怎么认

数据来自 `free_harvest` 表(每个源每轮一行)。取最新一条记录的时间,往前 30 分钟内的记录都算同一轮
(同一轮里各源是顺序抓的,时间戳会差几秒到几分钟)。

## 判定(`assessHarvest`,按顺序,先命中先返回)

1. **never**:一条抓取记录都没有。所有已启用源都列入 `missingSources`。
2. **overdue**:距最近一轮超过 **7 小时**(cron 每 6 小时一轮,留 1 小时余量)—— 定时任务大概停了。
3. **degraded**:最近一轮里**任一源失败**,或者最近一轮**入库总数为 0**。
4. **ok**:以上都不是。

`missingSources`(启用了但最近一轮没出现的源)在每种状态下都会列出,但本身不改变 state。

## 后台横幅

后台免费池页顶部:颜色(ok 绿色,其它红色)+ 状态标签 + `message` 一句话 + 最近一轮各源结果
(源 id、成功/失败、解析数、入库数、错误)+ 缺席的已启用源。没配 `DATABASE_URL` 时不显示横幅。

## 用法

```bash
curl -s -H "Authorization: Bearer $PUSH_KEY" https://<你的域名>/free/status | jq '.harvest.state, .harvest.lastRunAt, .pool.total'
curl -s -o /dev/null -w '%{http_code}\n' https://<你的域名>/free/status   # 不带 key → 401
```
