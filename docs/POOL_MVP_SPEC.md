## 本阶段大目标（POOL_MVP v0）

把现有“付费单池 + 免费雏形”升级成一个**多池节点分发系统**（可扩展，不只 paid/free）：

- **Spigot**：本地编辑/验证/筛选/发布终端
- **nodes-sub（Deno）**：分发与控制面（API/订阅合并）
- **Neon**：节点池数据源（真源）

**验收目标（这阶段做完算成）**：
1. 多池可管理（按 `poolId` 隔离，不互相覆盖）
2. `/l/...` 订阅输出 **付费主力在前、免费备用在后、去重、最多 99 条**
3. 支持 URL 过滤规则（默认关闭，不改旧行为）
4. 兼容现有链路：`/config /push /free/pool /free/verify /l/... /switch`
5. 不暴露密钥（push key/access code/DB URL）

## 需要多少功能（6 个功能块，15 个任务 P-001~P-015）

| 功能块 | 目的 | 要实现什么 | 代码落点（怎么搞） | 状态 |
|---|---|---|---|---|
| F1 池模型与存储（M1/P-001~P-004） | 建立通用池基础，兼容旧 `/push` | `pools/pool_nodes` 表、默认池（`paid-primary/free-published/free-candidate`）、池级读写/去重/隔离、`/push` 映射 paid-primary、`/pools` 查询 | `nodes-sub/pools.ts`(schema/init)；`pool_store.ts`(store)；`push_pool.ts`+`routes/push.ts`(兼容)；`routes/pools.ts`+`main.ts`(查询路由) | ✅ 完成 |
| F2 通用发布 API（M2/P-005） | 让任意池可发布 | `POST /pools/{poolId}/publish`（Bearer），`replace/append`，去重/计数/隔离，错误码清晰 | `nodes-sub/routes/pools.ts`(publish handler)；复用 `pool_store.ts` | ✅ 完成 |
| F3 订阅合并（M2/P-007） | 用户拿到主备合并结果 | 只合并 enabled+subscribe_enabled 池；`priority ASC,id ASC`；`uri_hash` 去重（主力优先）；cap 99；保留原鉴权/格式/日志；池不可用回退 KV | `nodes-sub/routes/subscribe.ts`；`routes/subscribe_merge_test.ts` | ✅ 完成（1条语义待确认：启用池为空/被过滤清空时是否回退KV） |
| F4 URL 过滤（M2/P-006,P-008 + M3/P-012） | 按 URL 规则清理节点（默认不影响） | 规则 `filterInclude/filterExclude`；完整 URI 大小写不敏感；`*`/子串；默认关闭；publish/merge 防御性接入；Spigot 编辑+预览 | `nodes-sub/pool_filter.ts`+测试；接入 `pool_store.ts/routes/pools.ts/routes/subscribe.ts`；Spigot 侧在 `src/services/deno-push.ts`/`src/pages/deno-push.tsx` 增加编辑与预览 | ✅ 后端完成 / ⏳ Spigot UI 未做 |
| F5 Spigot 多池操作台（M3/P-009~P-012） | 人工可控地拉取/筛选/发布 | P-009 池列表选择；P-010 paid 发布流；P-011 free 候选->`free-published`；P-012 过滤编辑+发布预览计数 | `src/services/deno-push.ts`(API client)；`src/pages/deno-push.tsx`(流程/UI)；`src/components/deno-push/*`(展示)；必要时本地存储（仅非密钥） | ⏳ P-009 有未提交草稿（待确认范围/收尾），P-010~012 未做 |
| F6 验证与上线（M4/P-013~P-015） | 防回归并可上线 | 自动化测试、兼容回归、Owner 部署迁移/冒烟 | `nodes-sub *_test.ts`/DB 集成测试；Spigot `pnpm typecheck`+手工冒烟；部署按 runbook（Owner 执行） | ⏳ 部分完成（已有测试基础） |

## 当前真实进度（避免 lost）

- **已完成并推送（nodes-sub）**：P-001~P-008（含真实 Neon 迁移/DB 集成测试通过）
- **进行中（Spigot，本地未提交）**：P-009 草稿改动在 3 个文件（`src/services/deno-push.ts`、`src/pages/deno-push.tsx`、`src/components/deno-push/node-table.tsx`）；`pnpm typecheck` 通过；**QA=PASS WITH RISKS**（未标 DONE）
- **未开始**：P-010~P-015（其中部署/冒烟含 Owner 动作）

---

> 以上为 owner 2026-12-09 贴出的 POOL_MVP v0 原文,原样保留,未改写。
> owner 已确认没有更完整的原稿。以下各节是 2026-12-09 新增的补充,每节注明来源。

## 4.1 池字段语义(由代码反推,2026-12-09)

> 来源:按 main(f3645f9)上的 `pools.ts`、`pool_store.ts`、`routes/pools.ts`、`routes/subscribe.ts`
> 反推,只记录代码里真实存在的字段和行为。`pools.ts` 里「字段语义见 POOL_MVP_SPEC 4.1」指的就是本节。
> 代码和本节不一致时,以代码为准,并在同一个 PR 里改本节。

### 表 `pools`(一行一个池)

| 列 | 类型 / 默认值 | 含义(代码里的实际用法) |
| --- | --- | --- |
| `id` | `TEXT` 主键 | 池 id(`poolId`)。所有池级读写都先过 `requirePoolId()`:必须是字符串,trim 后非空,最长 128 字符;不限字符集。 |
| `name` | `TEXT NOT NULL` | 展示名。 |
| `kind` | `TEXT NOT NULL` | 池类别,TS 类型 `PoolKind = "paid" \| "free" \| "custom"`。目前只用于展示,订阅合并不看它。 |
| `role` | `TEXT NOT NULL` | 池角色,TS 类型 `PoolRole = "primary" \| "backup" \| "candidate" \| "internal"`。目前只用于展示,订阅合并不看它。 |
| `priority` | `INTEGER NOT NULL` | 排序权重,**越小越靠前**。`GET /pools` 和订阅合并都按 `priority ASC, id ASC` 排序。 |
| `enabled` | `BOOLEAN`,默认 `true` | 池总开关。订阅合并只取 `enabled = true` 的池。 |
| `subscribe_enabled` | `BOOLEAN`,默认 `false` | 是否参与 `/l/...` 订阅合并。需要 `enabled` 和它同时为 `true`。 |
| `publish_mode` | `TEXT`,默认 `'manual'` | TS 类型 `PoolPublishMode = "manual" \| "spigot" \| "harvest" \| "system"`。目前只存储和展示,没有代码按它改变行为。 |
| `filter_include` | `JSONB`,默认 `[]` | URL 包含规则(字符串数组),见下面「URL 过滤」。 |
| `filter_exclude` | `JSONB`,默认 `[]` | URL 排除规则(字符串数组)。 |
| `updated_at` | `TIMESTAMPTZ`,默认 `now()` | 行的更新时间。插入时取默认值;`PATCH /pools/{poolId}` 改过滤规则时设为 `now()`(见下面「4.2」)。这是目前唯一更新 `pools` 行的路径。 |

索引:`idx_pools_subscribe (enabled, subscribe_enabled, priority)`。

`GET /pools` 返回的池视图(`toPoolView`,白名单字段):`id name kind role priority enabled subscribeEnabled publishMode filterInclude filterExclude nodeCount updatedAt`。
其中 `nodeCount` 不是列,是 `pool_nodes` 里该池的总行数(含停用节点)。

### 表 `pool_nodes`(一行一个池里的节点)

| 列 | 类型 / 默认值 | 含义(代码里的实际用法) |
| --- | --- | --- |
| `pool_id` | `TEXT NOT NULL`,外键 `pools(id) ON DELETE CASCADE` | 所属池。写入时只由调用参数决定,忽略节点里带的任何 poolId。 |
| `uri_hash` | `TEXT NOT NULL` | 去重键:`SHA-256(normalizeUri(uri))` 的十六进制。`normalizeUri` 只做 trim 和去掉 `#fragment`,其余原样(不转小写)。 |
| `uri` | `TEXT NOT NULL` | 原始节点 URI,**保留** `#fragment`(客户端显示名要用)。 |
| `name` | `TEXT`,默认 `''` | 节点名(最长 500 字符)。 |
| `protocol` | `TEXT`,默认 `''` | 协议;请求没给时从 URI 的 scheme 推断(小写)。 |
| `enabled` | `BOOLEAN`,默认 `true` | 节点开关。请求里 `enabled` 优先,否则 `disabled !== true`。传统 `/push` 的 `#OFF# ` 前缀映射为 `enabled=false`。订阅合并只取 `enabled = true` 的节点。 |
| `source` | `TEXT`,默认 `'manual'` | 来源标记。代码里实际写入的值:`legacy-push`(`/push` 镜像)、`admin`(后台同步)、`spigot`(`POST /pools/{poolId}/publish`)。 |
| `batch_tag` | `TEXT`,默认 `''` | 批次标记(最长 200 字符),由发布请求的 `batchTag` 提供。 |
| `meta_json` | `JSONB`,默认 `{}` | 附加信息;只接受 JSON 对象,其它一律存 `{}`。 |
| `sort_order` | `INTEGER`,默认 `0` | 池内顺序,读节点按 `sort_order ASC, uri_hash ASC`。replace 从 0 起编号;append 从池内现有最大值 +1 起编号,已存在的节点保留原 `sort_order`。 |
| `updated_at` | `TIMESTAMPTZ`,默认 `now()` | 行的更新时间;upsert 冲突时设为 `now()`。 |

主键 `(pool_id, uri_hash)`:同一个池里同一节点(忽略 fragment)只有一行;不同池之间互不影响。
索引:`idx_pool_nodes_enabled (pool_id, enabled, sort_order)`、`idx_pool_nodes_updated (pool_id, updated_at DESC)`。

### 写入语义(`pool_store.ts`)

- 写之前先确认池存在,不存在报 `pool_not_found`(`POST /pools/{poolId}/publish` 返回 404)。
- `replace`:一个事务里 `DELETE WHERE pool_id = $1` + 批量插入,只动目标池。
- `append`:按 `(pool_id, uri_hash)` upsert,只动目标池。
- 同一次请求内按 `uri_hash` 去重,第一条留下;缺 `uri` / 空白 `uri` 的行计入 `skipped`。
- 没配 `DATABASE_URL`:读返回空;写报 `no_database`(发布接口返回 503)。

### URL 过滤(`pool_filter.ts`,规则存在 `filter_include` / `filter_exclude`)

- 两个列表都为空 = 过滤关闭,行为与没有过滤完全一样(默认)。
- 匹配对象是完整 URI,不区分大小写;规则不含 `*` 时按子串匹配,含 `*` 时 `*` 匹配任意字符并整串匹配。
- 保留条件:(没有 include 规则 或 命中任一 include)且 不命中任一 exclude。
- 在哪里生效:`POST /pools/{poolId}/publish` 写库前(计入 `filtered`);订阅合并时每个池先过滤再去重。`/push` 镜像和后台同步写 paid-primary 时**不**过滤。 规则用 `PATCH /pools/{poolId}` 修改,见 4.2。

### 默认池种子(`pools.ts` 的 `DEFAULT_POOLS`)

| id | name | kind | role | priority | enabled | subscribe_enabled | publish_mode |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `paid-primary` | Paid Primary | paid | primary | 10 | true | true | manual |
| `free-published` | Free Published | free | backup | 100 | true | true | manual |
| `free-candidate` | Free Candidate | free | candidate | 999 | true | **false** | manual |

- `initPools()` 建表并插入种子,`ON CONFLICT (id) DO NOTHING`:已存在的池(包括运营改过的)不动,可重复执行。
- 触发时机:第一次需要写 paid-primary 时(`/push` 镜像或后台同步,`push_pool.ts`),或手工执行 `deno run --allow-env --allow-net pools.ts`。`GET /pools` 和订阅读取不会种池。
- `free-candidate` 只做候选,不参与订阅输出。

### 订阅合并(`routes/subscribe.ts`)

- 只取 `enabled = true` 且 `subscribe_enabled = true` 的池,按 `priority ASC, id ASC`;每个池只取 `enabled = true` 的节点。
- 按 `uri_hash` 去重,靠前的池(付费主力)赢;最多输出 `SUBSCRIBE_MERGE_CAP = 99` 条。
- 回退 KV 的情况:没配 `DATABASE_URL`;没有符合条件的池;读池抛异常(记 `console.warn`);
  **合并结果为 0 条**(见下面「已定决定」第 2 条,Issue #31)。
- 空池语义(Issue #31):合并结果 0 条 —— 池启用但为空(`empty`),或池里有节点但全部被 URL 过滤清空
  (`all-filtered`)—— 时回退 KV,并记一条 `console.warn` 日志,内容含原因(`empty` / `all-filtered`),
  **不含节点 URI 和密钥**。KV 也为空时,输出与「无节点」一致(空订阅,不报 500)。
  合并顺序、去重、99 上限、鉴权、输出格式都不变。
- 读池抛异常时的警告内容(Issue #57):只记一条固定文案
  `[subscribe] pool merge failed (<类型>), fallback to KV`,`<类型>` 是异常的 `e.name`(如 `Error`、`TypeError`),
  抛出的不是 `Error` 时写 `non-Error`。**不记异常消息(`e.message`)和堆栈**:数据库报错可能回显行内容,
  里面可能有节点 URI 或密钥。回退行为不变。
- paid-primary 新鲜度(Issue #53):付费节点以 KV 为准。`paid-primary` 最新节点的 `updated_at` 比 KV 的
  `nodes_updated` 早超过 5 秒(`PAID_STALE_TOLERANCE_MS`)时 —— 包括 paid-primary 为空 —— 合并时用 KV 里未停用的节点
  代替 paid-primary 这一份,其它池照常合并,并记一条 `[subscribe] paid-primary stale` 日志(只有数量)。KV 为空时不替换。
  规则与 `GET /push` 的回退一致。

## 4.2 修改池的 URL 过滤规则:`PATCH /pools/{poolId}`(Issue #41)

> 来源:Issue #41。本节先于代码提交;代码和本节不一致时,以本节为准修代码。

只能改两个字段:`filterInclude`、`filterExclude`。池的其它字段(名称、优先级、开关等)不能通过这个接口改。

**请求**

```
PATCH /pools/{poolId}
Authorization: Bearer <PUSH_KEY>
content-type: application/json

{ "filterInclude": ["..."], "filterExclude": ["..."] }
```

- 两个字段都可选,但**至少给一个**;没给的那个保持原值不变。
- 给了就是**整体替换**该列表(不是追加)。传 `[]` 表示清空;两个都清空 = 该池过滤关闭。
- 每个字段必须是数组,数组元素必须是字符串;`null`、对象、数字等都拒绝。
- 规范化复用 `pool_filter.ts` 的 `normalizeFilterRules`:每条 trim,丢掉空白条目,保持原顺序,不去重。
- 上限(常量在 `pool_filter.ts`):
  - 每侧(include / exclude 各自)规范化后**最多 100 条**(`MAX_FILTER_RULES`);
  - 单条规则 trim 后**最多 200 字符**(`MAX_FILTER_RULE_LENGTH`)。
- 请求体里出现这两个以外的任何字段 → 400(不静默忽略,避免以为改了其实没改)。
- `poolId` 同其它池接口:URL 解码后过 `requirePoolId()`(非空,最长 128 字符)。

**成功返回** `200`:

```json
{ "ok": true, "pool": { "id": "...", "filterInclude": [...], "filterExclude": [...], "...": "其余同 GET /pools 的池视图" } }
```

`pool` 是更新后重新读出来的池摘要(`toPoolView`,字段同 `GET /pools` 里 `pools[]` 的每一项)。

**错误码**(按判断顺序):

| 状态 | 情况 |
| --- | --- |
| 401 | 缺少或错误的 `Authorization: Bearer <PUSH_KEY>`(先于一切判断,不泄露池是否存在) |
| 405 | `/pools/{poolId}` 用了 `PATCH` 以外的方法(响应头 `Allow: PATCH`)。在此之前 `GET /pools/{poolId}` 返回 404,现在改为 405 |
| 503 | 未配置 `DATABASE_URL`,没有存储后端 |
| 400 | `poolId` 不是合法 URL 编码 / 为空 / 过长;请求体不是合法 JSON 或不是对象;两个字段都没给;有多余字段;字段不是数组;元素不是字符串;超过上限 |
| 404 | 池不存在 |
| 500 | 写库失败(只返回通用信息,细节记日志) |

错误响应体统一是 `{ "error": "<说明>" }`。

**生效时机**

- 只改 `pools` 行的 `filter_include` / `filter_exclude` 和 `updated_at`,**不重写、不删除池里已有的节点**,`nodeCount` 不变。
- 订阅合并(`/l/...`)每次请求都重新读池规则,所以**下一次订阅请求**就按新规则过滤输出。
- `POST /pools/{poolId}/publish` 在**下一次发布**时按新规则过滤写入。
- `/push` 镜像和后台同步写 paid-primary 时仍然不过滤(与 4.1 一致)。

## 已知缺口(2026-12-09)

> 来源:owner 2026-12-09 线上实测;修复见 PR 26(Issue #29,已合并为 f3645f9)。

- **F1 在原文里标了「✅ 完成」,但并不完整。** `/l/...` 自 2026-12-08 起优先读 Neon 池,
  而后台的 保存 / 清空 / 恢复上一版 / 导入备份 当时只写 KV,不写 paid-primary 池,
  结果后台改了节点、订阅不变。
  PR 26(Issue #29,f3645f9)已修复:`actions.ts` 在这些操作写完 KV 后调用
  `push_pool.ts` 的 `syncPaidPoolFromKvContent()` 把同一份内容同步到 paid-primary(清空也同步);
  同步失败时后台返回 `ok:false` 和原因。
- **原文验收目标第 4 条「兼容现有链路」清单少了后台。** 应为:
  `/config /push /free/pool /free/verify /l/... /switch` **以及后台节点操作(保存 / 清空 / 恢复上一版 / 导入备份)**。
  以后改池相关代码,回归时要把后台这几项算进去。
- 代码注释里还引用了 `spec 5`、`spec 5.3`、`spec 6`、`spec 6.3`(`pool_filter.ts`、`pool_store.ts`、
  `routes/subscribe.ts`),原文里没有这些编号的小节。对应内容已写在上面 4.1 的「URL 过滤」「订阅合并」里。

## 已定决定(owner 2026-12-09)

> 来源:owner 2026-12-09 确认。本 PR 只记录决定,不改代码。

1. **P-009 拆成三个 Issue:**
   - 多池列表与选择;
   - HTTPS 强化;
   - 访问码换配置(`/config`)客户端。
2. **空池语义:** 订阅合并后结果为 0 条(池启用但为空,或全部被 URL 过滤清空)时,回退 KV,
   并记一条日志(含原因,不含节点 URI 和密钥)。**由 Issue #31 的 PR 实现**;语义见上面 4.1「订阅合并」。
3. **Git 按 AGENTS.md:** 只推自己的功能分支;任务结束必须推送并开 PR;永远不推 main。
