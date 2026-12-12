# 多池 MVP 上线手册(DEPLOY_POOL_MVP)

> 对应 Issue #44。只写给 owner 用:**合并 PR = 上线,冒烟只由 owner 做**(AGENTS.md 第 0 节)。
> 本文所有说法都以代码为准,出处写在每节开头;代码改了而本文没改,以代码为准并回来改本文。
> 域名、密钥、用户名、设备 id 一律是 `<占位符>`,不要把真实值提交进仓库或贴进公开 Issue。

## 0. 先知道这三件事

1. **main 一更新,Deno Deploy 就自动部署上线。** 没有预发环境,每合一个 PR 就是一次上线。
   所以下面是「合一个 → 等部署完成 → 冒烟 → 再合下一个」,不要连着点合并。
2. **Deno KV 仍是兼容层和兜底数据源。** 设备、节点正文(含 5 份历史)、服务开关、访问日志缓冲都还在 KV;
   Neon 是多池、免费池、设置、日志归档的存储。Neon 不可用时哪些接口会退回 KV,见第 5.3 节。
3. **Neon 的表全部由代码在运行时自动建(`CREATE ... IF NOT EXISTS`),不需要手工跑 SQL。**
   唯一需要留心的是「默认池种子」何时写入,见第 2.2 节。

## 1. 环境变量

出处:`grep -rn 'Deno.env.get' --include=*.ts .`(测试文件除外)。在 Deno Deploy 项目设置里配置,这里只写名字和用途。

| 名字 | 用途 | 没配时 |
| --- | --- | --- |
| `DATABASE_URL` | Neon 连接串。`settings.ts`、`db.ts`、`pools.ts`、`pool_store.ts`、`free/store.ts`、`store_migrate.ts`、`routes/config.ts` 都读它。**唯一必须保留在 env 里的变量** | 所有 Neon 功能降级:`/pools*`、`/free/pool`、`/free/status`、`/free/verify` 返回 503;`/l` 与 `GET /push` 只读 KV;定时抓取不注册;设置只读 env |
| `PUSH_KEY` | `Authorization: Bearer` 密钥,用于 `/push`、`/switch`、`/pools*`、`/free/pool`、`/free/status`、`/free/verify`;`/config` 会把它下发给 Spigot | 上述接口一律 401;`/config` 返回 503 |
| `SEED` | 季度登录码 / Spigot access code 的种子(`auth.ts`),后台登录和 `/config` 都靠它 | 后台无法登录,`/config` 一律 401 |
| `RESEND_API_KEY` | 季度发码邮件(`mail.ts`) | 不发邮件,其它不受影响 |
| `ADMIN_EMAIL` | 发码邮件收件人 | 同上 |
| `MAIL_FROM` | 发件人,默认 `onboarding@resend.dev` | 用默认值 |
| `PUSH_URL` | `/config` 下发给 Spigot 的推送地址 | 用请求的 `<origin>/push` |
| `SPIGOT_MAX_NODES` / `SPIGOT_MAX_DELAY` / `SPIGOT_MIN_KEEP` / `SPIGOT_GEOIP_STRICT` | `/config` 下发给 Spigot 的参数,默认 100 / 800 / 10 / false | 用默认值 |

**取值优先级(`settings.ts` 的 `getAppSettings`)**:除 `DATABASE_URL` 外,上面每一项先读 Neon 表 `app_settings`
的那一行,该字段为空才用 env;读 Neon 出错时整体回退到 env。结果在进程内缓存 30 秒,所以改完 `app_settings`
最多 30 秒后生效。

只在测试里用、线上不要配的:`ALLOW_DB_TESTS`(见 `docs/DB_INTEGRATION_TEST.md`)。

## 2. Neon:建表与种子

### 2.1 每张表什么时候建、谁写数据

| 表 | 建表时机(都是自动、幂等) | 数据怎么来 | 出处 |
| --- | --- | --- | --- |
| `app_settings` | 第一次 `getAppSettings()`(几乎每个带鉴权的请求都会调) | **手动**:后台「系统」里的「导入环境变量到 Neon」(action `importsettings`)。没有这行时回退 env | `settings.ts` |
| `access_log` | 第一次刷日志(KV 里攒够 50 条未归档)或后台看访问统计 | 自动,从 KV 日志缓冲批量刷入 | `db.ts` |
| `free_node` / `free_harvest` / `free_check` | 第一次调用免费池任一函数(含定时抓取) | 定时抓取(每 6 小时,UTC `0 */6 * * *`)、后台手动抓取、`POST /free/verify` | `free/store.ts`、`main.ts` |
| `pools` / `pool_nodes` 及 3 个索引 | 第一次读或写池(`GET /pools`、`/l` 合并、`GET /push` 读快照、发布) | 见 2.2 | `pools.ts` 的 `ensurePoolSchema()` |
| `kv_devices` / `kv_nodes_state` / `kv_nodes_history` / `kv_service_state` / `kv_mail_flags` / `kv_log_state` | 只在后台点「KV 导入 Neon」(action `importkv`)或「KV 状态」(`kvstatus`)时 | **手动**,一次性复制,**线上没有任何读路径用它们**;不删 KV | `store_migrate.ts` |
| `spigot_config` | **代码从不建这张表** | `/config` 会先尝试读它(旧部署遗留),读不到就用 `app_settings` | `routes/config.ts` |

所有建表语句都是 `CREATE TABLE/INDEX IF NOT EXISTS` 或 `ADD COLUMN IF NOT EXISTS`,没有 `DROP` / `TRUNCATE`。
上线不需要手工执行任何 SQL。

### 2.2 默认池种子(重要)

`pools.ts` 的 `initPools()` 建表并插入 3 个默认池,`ON CONFLICT (id) DO NOTHING`(已存在的池、包括改过过滤规则的,一律不动):

| id | kind / role | priority | subscribeEnabled |
| --- | --- | --- | --- |
| `paid-primary` | paid / primary | 10 | true |
| `free-published` | free / backup | 100 | true |
| `free-candidate` | free / candidate | 999 | **false**(不进订阅) |

**只建表不会种池。** `initPools()` 只在这三处被调用:

1. `POST /push` 成功写 KV 之后镜像到 `paid-primary` 时(`push_pool.ts`,同一次请求里先种池再写节点);
2. 后台「保存节点 / 恢复上一版 / 导入备份」之后同步到 `paid-primary` 时(`actions.ts` → `syncPaidPoolFromKvContent`);
3. 手动:`deno task migrate:pools`(= `deno run --allow-env --allow-net pools.ts`,需要本机设好 `DATABASE_URL`)。

所以线上如果还没有过一次推送或后台保存,`GET /pools` 会是 `{"pools": []}`,`/l` 走 KV —— 这是正常的。

**注意(PR 38 合并之前):** 在当前 main 上,只要存在 `enabled && subscribeEnabled` 的池,`/l` 就用池合并的结果,
**合并为 0 条时也照样输出空订阅**(Issue #31 的问题,PR 38 修)。因此在 PR 38 上线前:

- **不要单独跑 `deno task migrate:pools`** —— 它只种 3 个空池,会让 `/l` 立刻变成空订阅;
- 如果需要种池,用后台「节点内容」→ 不改内容直接保存(第 4.13 节),它在同一个操作里种池并把 KV 节点写进 `paid-primary`。

PR 38 上线后,池合并为 0 条会回退 KV,单独种池就无害了。

连测试库跑集成测试的步骤见 `docs/DB_INTEGRATION_TEST.md`,本文不重复。

## 3. 上线顺序

按下面顺序**一个一个**合并。每合一个:

1. 在 GitHub 上点合并(只有 owner 能做);
2. 等 Deno Deploy 出现这次提交的新部署、并成为生产部署(在 Deno Deploy 控制台看);
3. 跑第 4 节里这一步对应的冒烟命令,全部符合「期望」再合下一个;不符合就按第 5 节回滚。

main 要求「合并前分支是最新的」,所以前一个合并后,后一个 PR 要先把 main 合进来、检查重新跑绿才能合(由 PR 作者处理)。

| 顺序 | PR | 内容 | 线上行为变化 | 这一步之后要跑的冒烟 |
| --- | --- | --- | --- | --- |
| 0 | — | 合并前先跑一遍,记下基线 | — | 4.0 基线 |
| 1 | PR 36 | `docs/POOL_MVP_SPEC.md` | 无(只有文档) | 4.1 `/l`、4.2 `GET /push` |
| 2 | PR 37 | `GET /free/status` + 后台免费池横幅 | 新增接口 | 4.8 `/free/status`,外加 4.1 |
| 3 | PR 38 | 订阅合并为 0 条时回退 KV | `/l` 在池全空/全被过滤时不再输出空订阅 | 4.1、4.4 `GET /pools` |
| 4 | PR 45 | `PATCH /pools/{poolId}` 改过滤规则 | 新增接口 | 4.6 PATCH(含恢复),外加 4.1 |
| 5 | PR 46 | README 改 Spigot 链接(包含 PR 37 的提交) | PR 37 已合则无变化 | 4.1、4.8 |
| 6 | PR 47 | P-013 多池端到端测试(只加测试) | 无 | 4.1 |
| 7 | PR 48 | P-014 兼容回归测试(只加测试) | 无 | 4.1 |
| 8 | 本 PR(#44) | 本手册 | 无 | 无 |

全部合完后,按第 4 节从头到尾完整跑一遍,把结果贴回 Issue #44。

## 4. 冒烟命令

先在本机终端设好占位符(换成真实值,**不要**把这几行连同真实值存进仓库或贴进 Issue):

```bash
BASE='https://<域名>'          # 线上域名,不带结尾斜杠
KEY='<PUSH_KEY>'               # 与线上 PUSH_KEY / app_settings.push_key 相同
U='<用户名>'                    # 后台「设备管理」里的一台设备
ID='<设备id>'                   # 该设备订阅链接里的 10 位 id
CODE='<本季度登录码>'            # 后台登录 / Spigot access code(8 位)
ADMIN='<ADMIN_PATH>'           # 后台路径,见 config.ts 的 ADMIN_PATH(以 / 开头)
```

需要 `curl`;部分命令用 `jq` 只为看得清楚,没有 `jq` 去掉 `| jq ...` 即可。
标了「**会改数据**」的命令都写了怎么恢复;没标的都是只读或只会被拒绝(4xx),不改任何数据。

### 4.0 基线(合并前先跑,结果留着对比)

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/l/$U/$ID/clash"
curl -sS -H "Authorization: Bearer $KEY" "$BASE/push?format=json" | jq '.count, .updatedAt'
curl -sS -H "Authorization: Bearer $KEY" "$BASE/pools" | jq '.pools[] | {id, enabled, subscribeEnabled, nodeCount, filterInclude, filterExclude}'
curl -sS -H "Authorization: Bearer $KEY" "$BASE/switch"
```

期望:`200`;一个数字和一个毫秒时间戳;池列表(还没种池时是空,见 2.2);`{"up":true,...}`。
把 `free-candidate` 的 `filterInclude` / `filterExclude` 原样记下来,4.6 恢复时要用。

### 4.1 订阅 `/l/<用户>/<id>/<格式>`(路由 `main.ts`:`parts[0] === "l"`,3 或 4 段 → `routes/subscribe.ts`)

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/l/$U/$ID/clash"
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/l/$U/$ID"
curl -sS "$BASE/l/$U/$ID/base64" | base64 -d | wc -l
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/l/$U/$ID/no-such-format"
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/l/$U/0000000000/clash"
```

期望:
- 前两条 `200`(第二条用设备的默认格式);
- 第三条是节点行数:大于 0;走池合并时不超过 99(`SUBSCRIBE_MERGE_CAP`),走 KV 时不超过 100(`NODE_CAP`);
- 第四条 `404`(`Unknown client tag`);第五条 `404`(id 不对)。

可用格式:`clash`、`openclash`、`singbox`、`base64`、`v2box`、`v2rayn`、`surge`、`quanx`、`loon`(`formats.ts`)。
服务开关关闭时所有 `/l` 都是 404,见 4.11。

### 4.2 `GET /push`(`routes/push.ts`)

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/push"
curl -sS -H "Authorization: Bearer $KEY" "$BASE/push?format=json" | jq '.count, .updatedAt, (.nodes | length)'
curl -sS -H "Authorization: Bearer $KEY" "$BASE/push" | head -n 3
```

期望:第一条 `401`;第二条三个值,`count` 是未停用节点数,`nodes` 长度含停用节点;第三条是分享链接原文(停用的带 `#OFF# ` 前缀)。
`format` 还支持 `base64`。读的是 `paid-primary`(不比 KV 旧时)否则 KV,输出格式两者一样。

### 4.3 `POST /push`(**会改数据**)

先跑只会被拒绝的两条:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$BASE/push" --data-binary 'x'
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $KEY" "$BASE/push" --data-binary ''
```

期望:`401`;`400`(`Empty body`)。两条都不改数据。

完整写入验证(可选,**会覆盖家人订阅的节点,只用原样回推**):

```bash
curl -sS -H "Authorization: Bearer $KEY" "$BASE/push" > push-backup.txt    # 备份,含 #OFF# 行
wc -l push-backup.txt                                                       # 必须大于 0 才继续
curl -sS -X POST -H "Authorization: Bearer $KEY" --data-binary @push-backup.txt "$BASE/push"
curl -sS -H "Authorization: Bearer $KEY" "$BASE/pools/paid-primary/nodes" | jq '.count, .pool.updatedAt'
```

期望:POST 返回 `{"ok":true,"count":<行数>,"at":"..."}`;随后 `paid-primary` 的 `count` 等于备份里的行数(去重后)。
没种过池的话,这一步会顺带种好 3 个默认池(2.2)。

恢复:内容是原样回推,节点不变;KV 历史多了一版。真要回到推送前的版本,用后台「节点内容」→「恢复上一版」(4.13),
或再 `POST` 一次 `push-backup.txt`。

### 4.4 `GET /pools`(`routes/pools.ts`)

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/pools"
curl -sS -H "Authorization: Bearer $KEY" "$BASE/pools" | jq '.pools[] | {id, priority, enabled, subscribeEnabled, nodeCount}'
```

期望:`401`;种过池后是 `paid-primary` / `free-published` / `free-candidate` 三项,按 priority 升序,
`free-candidate` 的 `subscribeEnabled` 为 `false`。没配 `DATABASE_URL` 时是 `503`。

### 4.5 `GET /pools/{id}/nodes`

```bash
curl -sS -H "Authorization: Bearer $KEY" "$BASE/pools/paid-primary/nodes" | jq '.count, .pool.id, .nodes[0].protocol'
curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $KEY" "$BASE/pools/no-such-pool/nodes"
curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $KEY" "$BASE/pools/paid-primary/nodes?format=uris"
```

期望:节点数、`"paid-primary"`、一个协议名;`404`(池不存在);`400`(v0 只支持 `format=json`)。

### 4.6 `PATCH /pools/{id}`(PR 45 起;**会改数据**,只在 `free-candidate` 上做)

先跑只会被拒绝的:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X PATCH -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"name":"x"}' "$BASE/pools/free-candidate"
curl -sS -o /dev/null -w '%{http_code}\n' -X PATCH -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"filterExclude":["x"]}' "$BASE/pools/no-such-pool"
curl -sS -o /dev/null -w '%{http_code}\n' -X GET -H "Authorization: Bearer $KEY" "$BASE/pools/free-candidate"
```

期望:`400`(只允许 `filterInclude` / `filterExclude`);`404`;`405`。都不改数据。

改一次再改回来:

```bash
curl -sS -H "Authorization: Bearer $KEY" "$BASE/pools" \
  | jq '.pools[] | select(.id=="free-candidate") | {filterInclude, filterExclude}' > free-candidate-filters.json
cat free-candidate-filters.json
curl -sS -X PATCH -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"filterExclude":["smoke-test-never-matches"]}' "$BASE/pools/free-candidate" | jq '.ok, .pool.filterExclude'
```

期望:`true` 和 `["smoke-test-never-matches"]`。`free-candidate` 不进订阅,`/l` 不受影响。

恢复(必须做):

```bash
curl -sS -X PATCH -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  --data-binary @free-candidate-filters.json "$BASE/pools/free-candidate" | jq '.ok, .pool.filterInclude, .pool.filterExclude'
```

期望:`true`,两组规则与 `free-candidate-filters.json` 一致。

### 4.7 `POST /pools/{id}/publish`(**会改数据**,只在 `free-candidate` 上做)

**不要对 `paid-primary` / `free-published` 做发布冒烟** —— 它们 `subscribeEnabled=true`,会直接改家人的订阅。

先跑只会被拒绝的:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"mode":"bogus","nodes":[]}' "$BASE/pools/free-candidate/publish"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"nodes":[]}' "$BASE/pools/no-such-pool/publish"
```

期望:`400`(mode 只支持 replace / append);`404`。

备份 → 追加一条测试节点 → 恢复:

```bash
curl -sS -H "Authorization: Bearer $KEY" "$BASE/pools/free-candidate/nodes" > free-candidate-backup.json
jq '.count' free-candidate-backup.json
curl -sS -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"mode":"append","batchTag":"smoke","nodes":[{"uri":"trojan://smoke@192.0.2.1:443#smoke-test"}]}' \
  "$BASE/pools/free-candidate/publish" | jq '.ok, .mode, .published, .filtered'
```

`192.0.2.1` 是 RFC 5737 保留的文档地址,不指向任何真实机器。
期望:`true`、`"append"`、`1`、`0`(`free-candidate` 有过滤规则把它挡掉时是 `published: 0, filtered: 1`,也算通过)。

恢复(必须做)——用备份整池覆盖回去:

```bash
jq '{mode:"replace", nodes:[.nodes[] | {uri, name, protocol, enabled, source, batchTag, meta}]}' free-candidate-backup.json > free-candidate-restore.json
curl -sS -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  --data-binary @free-candidate-restore.json "$BASE/pools/free-candidate/publish" | jq '.ok, .published'
curl -sS -H "Authorization: Bearer $KEY" "$BASE/pools/free-candidate/nodes" | jq '.count'
```

期望:`.count` 回到备份里的数字(备份为空时就是用空数组清空,得到 0)。
说明:`replace` 也会套用该池的过滤规则;备份里的节点当初就是在同一套规则下进来的,正常不会少。

### 4.8 `GET /free/status`(PR 37 起;契约见 `docs/FREE_STATUS.md`)

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/free/status"
curl -sS -H "Authorization: Bearer $KEY" "$BASE/free/status" | jq '.harvest.state, .harvest.lastRunAt, .pool.total'
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $KEY" "$BASE/free/status"
```

期望:`401`;`"ok"`(刚上线 cron 还没跑过一轮时是 `"never"`,超过 7 小时没新一轮是 `"overdue"`)、时间、数字;`405`。

### 4.9 `GET /free/pool`

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/free/pool"
curl -sS -H "Authorization: Bearer $KEY" "$BASE/free/pool?format=json&limit=5" | jq '.count, (.nodes[0] | keys)'
curl -sS -H "Authorization: Bearer $KEY" "$BASE/free/pool?limit=3" | wc -l
```

期望:`401`;不超过 5 的数字和节点字段名;不超过 3 行。参数还有 `perCred`、`protos`、`days`、`format=base64`(见 `routes/free.ts`)。

### 4.10 `POST /free/verify`

只会被拒绝的(推荐只跑这几条):

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$BASE/free/verify" -d '{}'
curl -sS -o /dev/null -w '%{http_code}\n' -X GET -H "Authorization: Bearer $KEY" "$BASE/free/verify"
curl -sS -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"results":[]}' "$BASE/free/verify"
curl -sS -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"results":[{"uriHash":"abc","ok":true}]}' "$BASE/free/verify"
```

期望:`401`;`405`;`400` `results 是空的…`;`400` `第 0 条的 uriHash 不是 64 位十六进制…`。都不改数据。

可选的 200 验证(**有轻微副作用,不可恢复**):

```bash
curl -sS -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"results":[{"uriHash":"0000000000000000000000000000000000000000000000000000000000000000","ok":false,"err":"smoke"}]}' \
  "$BASE/free/verify" | jq '.ok, .received, .saved, .skipped'
```

期望:`true`、`1`、`0`、`1`(这个 hash 不在 `free_node` 里,不会写入任何行)。
副作用:服务端照常按「保留最近 7 轮」清理,可能提前删掉最老的一轮实测记录(下一次真实上报本来也会删掉它)。

### 4.11 `/switch`(**POST 会改数据**)

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/switch"
curl -sS -H "Authorization: Bearer $KEY" "$BASE/switch"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $KEY" -d '{"up":"true"}' "$BASE/switch"
```

期望:`401`;`{"up":true,"changedAt":...}`;`400`(`up` 必须是布尔值,不改数据)。

**不要在冒烟里 `POST {"up":false}`** —— 那会让所有 `/l` 立刻 404。如确需验证,只在 GET 显示 `"up":true` 时执行
`POST {"up":true}`(状态不变,只刷新 `changedAt`):

```bash
curl -sS -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"up":true}' "$BASE/switch"
```

万一误关:同一条命令(`{"up":true}`)即可恢复;`/switch` 本身不受开关影响。

### 4.12 `/config`

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/config"
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -d '{"code":"AAAAAAAA"}' "$BASE/config"
curl -sS -X POST -H 'content-type: application/json' -d "{\"code\":\"$CODE\"}" "$BASE/config" | jq 'keys'
```

期望:`405`;`401`;`["geoipStrict","maxDelay","maxNodes","minKeep","pushKey","pushUrl"]`。
第三条的完整响应里有 `pushKey`,只看 `keys`,不要把完整输出贴出去。同一 IP 每分钟超过 20 次会 `429`。

### 4.13 后台改节点(登录态 cookie,不是 PUSH_KEY)

后台的节点改动走 `{ADMIN_PATH}/os/act`(桌面版)或 `{ADMIN_PATH}`(旧版 POST),同一份 `actions.ts`;
保存 / 恢复上一版 / 导入备份之后都会把 KV 同步到 `paid-primary`。

先验证登录态(只读):

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -H 'x-os: 1' "$BASE$ADMIN/os/app/nodes"
curl -sS -o /dev/null -w '%{http_code}\n' -H 'x-os: 1' -b "auth=$CODE" "$BASE$ADMIN/os/app/nodes"
```

期望:`401`(未登录);`200`(节点内容片段)。

保存验证(**会改数据**,用浏览器做):

1. 记下 `curl -sS -H "Authorization: Bearer $KEY" "$BASE/pools/paid-primary/nodes" | jq '.count, .nodes[0].updatedAt'`;
2. 浏览器打开 `<域名><ADMIN_PATH>` 登录 →「节点内容」→ **不改任何内容**直接保存;
3. 期望提示「节点已保存」;**如果出现「订阅池同步失败」**,说明 KV 已改但订阅没跟上,按提示再保存一次,仍失败就按第 5 节处理;
4. 再跑第 1 步的命令:`count` 不变,`updatedAt` 变新;4.1 的 `/l` 仍为 `200`、行数不变。

恢复:内容没变,无需恢复;KV 历史多了一版。需要回到之前那版时点「恢复上一版」,它同样会同步到 `paid-primary`。

## 5. 回滚

### 5.1 回到上一次部署(最快)

在 Deno Deploy 控制台的部署列表里,把上一次正常的部署重新设为生产部署。几秒内生效,不需要改代码。
注意:这只换代码,**不回滚数据** —— Neon 里已建的表、已写的池节点、KV 里的节点都保留。
之后 main 上的下一次合并又会自动部署最新代码,所以紧接着要做 5.2。

### 5.2 revert PR

在 GitHub 上对出问题的 PR 点「Revert」生成 revert PR,走同样的检查,由 owner 合并 → 自动部署。
这才是让 main 与线上一致的正式回滚。后面还没合的 PR 如果依赖它,也要一起暂停。

### 5.3 KV 兜底(代码里已有的自动降级)

| 情况 | 行为 | 出处 |
| --- | --- | --- |
| 没配 `DATABASE_URL` | `/l` 读 KV;`GET /push` 读 KV;`POST /push` 只写 KV;池/免费池接口 503;定时抓取不注册;设置读 env | `pool_store.ts`、`push_pool.ts`、`routes/*.ts`、`main.ts` |
| 读池出错(Neon 暂时不可用) | `/l` 回退 KV;`GET /push` 回退 KV;设置回退 env | `routes/subscribe.ts`、`push_pool.ts`、`settings.ts` |
| 池合并为 0 条(全空或全被过滤) | **PR 38 起**回退 KV 并记日志 `[subscribe] pool merge empty`;PR 38 之前输出空订阅 | `routes/subscribe.ts` |
| `POST /push` 镜像到池失败 | KV 照常保存、响应不变;`GET /push` 因池比 KV 旧而回退 KV;**`/l` 仍读池(旧数据)**,日志 `[push] paid-primary 同步失败` | `routes/push.ts`、`push_pool.ts` |
| 后台保存后同步池失败 | KV 已改,提示「订阅池同步失败」 | `actions.ts` |

最后手段:在 Deno Deploy 项目设置里**临时删掉 `DATABASE_URL`**,整个服务退回纯 KV 模式(上表第一行)。
前提是 `PUSH_KEY`、`SEED` 等仍在 env 里 —— 删掉 `DATABASE_URL` 后不再读 `app_settings`,env 里没有就会全部 401、后台登不上。
恢复时把 `DATABASE_URL` 加回去即可,Neon 数据没被动过。

## 6. 路由核对表

本文每条命令对应的 `main.ts` 分派(审查用):

| 本文接口 | `main.ts` 判断 | 处理函数 |
| --- | --- | --- |
| `/l/<用户>/<id>[/<格式>]` | `parts[0] === "l"` 且 3 或 4 段 | `handleSubscribe`(`routes/subscribe.ts`) |
| `GET/POST /push` | `path === "/push"` | `handlePush`(`routes/push.ts`) |
| `GET/POST /switch` | `path === "/switch"` | `handleSwitch`(`routes/switch.ts`) |
| `POST /config` | `path === "/config"` | `handleConfig`(`routes/config.ts`) |
| `GET /pools`、`GET /pools/{id}/nodes`、`POST /pools/{id}/publish`、`PATCH /pools/{id}` | `path === "/pools" \|\| path.startsWith("/pools/")` | `handlePools`(`routes/pools.ts`) |
| `GET /free/pool` | `path === "/free/pool"` | `handleFreePool`(`routes/free.ts`) |
| `GET /free/status` | `path === "/free/status"` | `handleFreeStatus`(`routes/free.ts`) |
| `POST /free/verify` | `path === "/free/verify"` | `handleFreeVerify`(`routes/free.ts`) |
| `{ADMIN_PATH}/os/app/nodes`、`{ADMIN_PATH}/os/act` | `path.startsWith(ADMIN_PATH + "/os/")` | `handleOs`(`routes/os.ts`)→ `runAction`(`actions.ts`) |
| `{ADMIN_PATH}`(浏览器登录、旧版后台) | `path === ADMIN_PATH` | `handleAdmin`(`routes/admin.ts`) |
