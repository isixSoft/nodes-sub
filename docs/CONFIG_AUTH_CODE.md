# CONFIG_AUTH_CODE — `/config` 访问码换配置接口

> **由代码反推,2026-12-09。** 没有原稿;本文只描述当时 `routes/config.ts`、`auth.ts`、
> `settings.ts`、`main.ts` 里真实存在的行为。代码里找不到依据的地方标「代码里未体现」。
> 代码与本文不一致时,先改本文(同一个 PR 里 docs 提交在前),再改代码。

文中所有值都用占位符:`<访问码>`、`<PUSH_KEY>`、`<服务地址>`、`<推送地址>`。

## 1. 用途

Spigot 客户端用一个按季度轮换的 8 位访问码,向服务端换取推送配置(推送地址、推送密钥、
测速参数)。实现:`routes/config.ts` 的 `handleConfig()`。

## 2. 路由

- `main.ts`:`if (path === "/config") return await handleConfig(req);`
- 只匹配精确路径 `/config`(`/config/` 或 `/config/xxx` 不进这里,落到默认网页)。
- 查询参数不参与处理。
- 本路由在 `main.ts` 中没有被服务总开关(`/switch`)拦截的判断 —— 代码里未体现开关对 `/config` 的影响。

## 3. 请求

```
POST /config
Content-Type: application/json

{ "code": "<访问码>" }
```

- **方法**:只接受 `POST`。其它方法见第 7 节 405。
- **body**:JSON 对象,唯一使用的字段是 `code`(字符串)。其它字段忽略。
- **鉴权方式**:只靠 body 里的访问码,由 `auth.ts` 的 `isValidCode()` 判定。
  **不使用 `PUSH_KEY`**,也不读 cookie、`Authorization` 头。
- `Content-Type` 头本身不校验;服务端直接 `req.json()` 解析 body。
- 码在校验前做规范化:`trim()` 去首尾空白,再 `toUpperCase()` 转大写。
  所以客户端传小写或带首尾空格也能通过。

## 4. 访问码格式

- 长度 **8 位**。
- 字符集(`auth.ts` 的 `CHARS`):`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`,共 32 个字符,
  即大写字母去掉 `I`、`O`,数字去掉 `0`、`1`。
- `routes/config.ts` 先用正则 `^[A-HJ-NP-Z2-9]{8}$` 做格式预检(与 `CHARS` 对齐),
  不合格直接 401,不再调用 `isValidCode()`。格式合格不代表有效,有效性以 `auth.ts` 为准。

## 5. 按季度轮换规则(`auth.ts`)

- **季度**:`currentQuarter()` 按 **UTC** 计算,格式 `YYYY-Qn`,
  `n = floor(UTC 月份(0-11) / 3) + 1`。即 1-3 月 Q1、4-6 月 Q2、7-9 月 Q3、10-12 月 Q4,
  切换点是 UTC 时间每季度第一天 00:00(不是本地时区)。
- **生成**:`quarterCodes(quarter)` 对 `i = 0..9` 计算
  `SHA-256("<SEED>::<季度>::<i>")`,取摘要前 8 个字节,每个字节 `% 32` 映射到 `CHARS`,
  得到 8 位码。每个季度固定 **10 个**码;同一 SEED、同一季度结果恒定,不存库。
- **SEED 来源**:`getAppSettings().seed`(见第 8 节),即 Neon `app_settings.seed`,
  为空时回退环境变量 `SEED`。
- **判定**:`isValidCode(code)`:SEED 为空或码为空 → 无效;否则码必须在**当前季度**的
  10 个码里。
- **换季**:新季度开始后,上季度的码立即失效。代码里未体现宽限期,也不接受上一季度/下一季度的码。
- **更换 SEED**:会让当季全部 10 个码同时变化(由生成算法推出;代码里未体现专门的轮换/吊销操作)。
- **分发**:`main.ts` 每次请求都尽力触发 `mail.ts` 的 `maybeSendQuarterEmail()`,
  换季后第一次访问时把当季 10 个码发邮件给管理员;发送失败不影响请求。
- 同一批季度码也用于管理后台登录(`auth.ts` 的 `isAuthed()` 读 `auth` cookie 再调 `isValidCode()`)。

## 6. 限流

`routes/config.ts` 的 `rateLimited(ip)`:

- 键:请求头 `x-forwarded-for` 的第一个值(逗号分隔,去空白);没有该头时所有请求共用键 `unknown`。
- 窗口:固定窗口 60 秒,从该键第一次请求开始计时;窗口过后重新从 1 计数。
- 阈值:窗口内第 **21** 次及以后的请求返回 429(每窗口最多 20 次)。
- 计数在解析 body 之前进行,成功、失败的请求都计数。
- 状态存在进程内存(`Map`),是 best-effort:进程重启清零,多实例之间不共享。
  代码里未体现过期条目的清理、按码限流、或失败次数单独计数。
- `x-forwarded-for` 由客户端可控,代码里未体现对它的可信代理校验。

## 7. 返回

除 405 外,所有响应都带:

```
content-type: application/json; charset=utf-8
cache-control: no-store
```

### 7.1 成功:200

```json
{
  "pushUrl": "<推送地址>",
  "pushKey": "<PUSH_KEY>",
  "maxNodes": 100,
  "maxDelay": 800,
  "minKeep": 10,
  "geoipStrict": false
}
```

| 字段 | 含义 | 来源(主路径) |
| --- | --- | --- |
| `pushUrl` | 客户端推送测速结果的地址 | `app_settings.push_url` / env `PUSH_URL`;都为空时用 `<服务地址>/push`(取本次请求 URL 的 origin) |
| `pushKey` | 推送用密钥 | `app_settings.push_key` / env `PUSH_KEY` |
| `maxNodes` | 测速参数 | `spigot_max_nodes` / env `SPIGOT_MAX_NODES`,默认 100 |
| `maxDelay` | 测速参数 | `spigot_max_delay` / env `SPIGOT_MAX_DELAY`,默认 800 |
| `minKeep` | 测速参数 | `spigot_min_keep` / env `SPIGOT_MIN_KEEP`,默认 10 |
| `geoipStrict` | 测速参数 | `spigot_geoip_strict` / env `SPIGOT_GEOIP_STRICT`,默认 false |

上表数值只是代码里的默认值,不是线上值。各参数在客户端的具体语义:代码里未体现(服务端只透传)。

返回字段是**白名单**:只有上面 6 个。`AppSettings` 里的 `seed`、`resendApiKey`、
`adminEmail`、`mailFrom` 永远不返回。

**数据来源顺序**:

1. 若设置了 `DATABASE_URL`,先查旧表 `spigot_config`(`singleton = true` 的一行)。
   该行存在且 `push_key` 非空时,直接返回该行的 6 个字段(原样透传,不做类型规范化,
   `push_url` 为空时**不会**回退到 `<服务地址>/push`)。查询出错或表不存在时静默跳过。
2. 否则用 `getAppSettings()`(Neon `app_settings`,逐字段回退环境变量)。
   `pushKey` 为空时返回 503(见下)。

注意:成功响应会把 `<PUSH_KEY>` 下发给持有有效访问码的客户端 —— 这是接口的设计目的;
所以访问码本身等同于拿到推送权限的凭据。

### 7.2 失败

| 状态码 | 返回体 | 触发条件 |
| --- | --- | --- |
| 405 | 空 body,头 `allow: POST`(无 JSON 头) | 方法不是 `POST`(在限流之前判断,不计数) |
| 429 | `{"error":"too many requests"}` | 同一键 60 秒内超过 20 次 |
| 400 | `{"error":"bad request"}` | body 不是合法 JSON |
| 400 | `{"error":"bad request"}` | `code` 缺失、不是字符串,或去空白后为空 |
| 401 | `{"error":"unauthorized"}` | 规范化后的码不符合 8 位字符集格式 |
| 401 | `{"error":"unauthorized"}` | 格式合格但不是当前季度的有效码(含 SEED 为空的情况) |
| 503 | `{"error":"unavailable"}` | `isValidCode()` 判定过程抛异常 |
| 503 | `{"error":"unavailable"}` | 码有效,但旧表没有可用行且 `getAppSettings()` 的 `pushKey` 为空 |

判定顺序:405 → 429 → 400(JSON)→ 400(code)→ 401(格式)→ 401/503(`isValidCode`)→ 200/503(取配置)。

## 8. 不回显敏感信息的规则

代码里实际做到的:

- 所有失败返回体只有固定的 `error` 字符串(`bad request` / `unauthorized` /
  `too many requests` / `unavailable`),**不回显**提交的码、SEED、`PUSH_KEY`、
  数据库错误或异常信息。
- 格式不对与码无效返回同一个 401 和同一个返回体,调用方无法区分。
- `isValidCode()` 异常统一返回 503,不泄露"有效/无效"。
- 读 `spigot_config` 出错时静默回退,不把错误带进响应。
- 成功只返回第 7.1 节的白名单字段。
- 所有 JSON 响应带 `cache-control: no-store`。

代码里未体现的:请求日志对码的脱敏规则(`handleConfig` 本身不写日志)、CORS 头、
请求体大小限制、HTTPS 强制。

## 9. 相关代码

- `routes/config.ts` — 接口实现、格式预检、限流、白名单
- `auth.ts` — `CHARS`、`currentQuarter()`、`quarterCodes()`、`isValidCode()`
- `settings.ts` — `getAppSettings()`(Neon `app_settings`,30 秒缓存,读库失败回退 env)
- `main.ts` — 路由注册
- `mail.ts` — 换季发码邮件
