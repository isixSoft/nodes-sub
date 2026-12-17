// compat_regression_test.ts — Issue #43 / P-014:现有链路兼容回归测试(只加测试)。
// 跑: PUSH_KEY=test deno test -A --unstable-kv compat_pools_regression_test.ts
// (main 上 compat_regression_test.ts 是 OpenCode 12-14 直接提交的另一份 P-014 测试;本文件侧重「池已启用」的 B 情况。)
//
// POOL_MVP 验收目标第 4 条:引入多池之后,老链路的行为一个都不能变。
// 每条链路测两种情况:
//
//   A. 没配 DATABASE_URL —— 直接调真实的路由处理函数(handleConfig / handlePush / ...)。
//   B. 池已启用(内存后端)—— 用 pool_store_memory.ts 的 MemoryBackend + createPoolStore
//      (与生产同一套服务层)。下面这些运行时入口**没有**注入口,它们直接读模块级的
//      poolsEnabled / poolStoreEnabled / freeStoreEnabled 常量和全局 neon 客户端:
//        handlePush、handleSubscribe、runAction("savenodes")、handleFreePool、
//        handleFreeVerify、handleConfig、handleSwitch
//      所以 B 情况只能对「有注入口的那一层」测:
//        /push       → mirrorLegacyPushToPaidPool(writer) + poolNodesToLegacyLines
//                      (handlePush POST/GET 里调用的就是这两个函数)
//        /l          → resolveSubscribeNodes(deps) + renderFormat
//                      (handleSubscribe 最后两步就是这两行)
//        后台保存    → syncPaidPoolFromKvContent(kv, writer)
//                      (runAction 的 syncNodesToPool 调用的就是它)
//      /config、/switch、/free/pool、/free/verify 不读池,也没有可注入的存储参数:
//      「无法在不改运行时代码的情况下注入」,见 PR 里的表格。
//
// 泄漏断言:测试里设了假的 PUSH_KEY / SEED / DATABASE_URL,每个响应(正文 + 头)
// 都去搜这些假值和本季度全部 10 个访问码。唯一的例外是 /config 成功时按契约返回 pushKey
// (Spigot 客户端拿它去推节点,见 routes/config.ts 头部注释)。

import { handleConfig } from "./routes/config.ts";
import { handlePush } from "./routes/push.ts";
import { handleSwitch } from "./routes/switch.ts";
import { handleFreePool, handleFreeVerify } from "./routes/free.ts";
import { handleSubscribe, type MergePoolSource, resolveSubscribeNodes } from "./routes/subscribe.ts";
import { runAction } from "./actions.ts";
import { addDevice, deleteDevice, getNodes, getServiceState, saveNodes, setServiceUp } from "./kv.ts";
import { quarterCodes } from "./auth.ts";
import { invalidateSettingsCache } from "./settings.ts";
import { FORMATS, renderFormat } from "./formats.ts";
import { createPoolStore, type PoolStore, poolStoreEnabled } from "./pool_store.ts";
import { MemoryBackend, seedPool } from "./pool_store_memory.ts";
import {
  legacyRawToLines,
  mirrorLegacyPushToPaidPool,
  PAID_PRIMARY_POOL_ID,
  type PaidPoolWriter,
  poolNodesToLegacyLines,
  syncPaidPoolFromKvContent,
} from "./push_pool.ts";
import { dbEnabled } from "./db.ts";
import { freeStoreEnabled } from "./free/store.ts";

// ---------------------------------------------------------------- 假密钥
//
// PUSH_KEY 不能沿用 CI 的 "test":clash 输出里本来就有 "url-test",搜它必然误报。
// 所以这里换成一个不会自然出现的假值,并在本文件结束时还原(env 是进程级的)。
const FAKE_PUSH_KEY = "pk-FAKE-n43-Zq7Wv";
const FAKE_SEED = "seed-FAKE-n43";
const FAKE_DB_PW = "n43-FAKE-DB-PW";
const FAKE_DB_HOST = "db-fake-n43.invalid"; // .invalid 是保留 TLD,永远解析不到
const FAKE_DB_URL = `postgresql://n43user:${FAKE_DB_PW}@${FAKE_DB_HOST}/n43db`;

const origEnv = {
  PUSH_KEY: Deno.env.get("PUSH_KEY"),
  SEED: Deno.env.get("SEED"),
  DATABASE_URL: Deno.env.get("DATABASE_URL"),
};
function restoreEnv(name: keyof typeof origEnv) {
  const v = origEnv[name];
  if (v === undefined) Deno.env.delete(name);
  else Deno.env.set(name, v);
}
Deno.env.set("PUSH_KEY", FAKE_PUSH_KEY);
Deno.env.set("SEED", FAKE_SEED);
invalidateSettingsCache();

const AUTH = { authorization: `Bearer ${FAKE_PUSH_KEY}` };

// A 情况的前提:本进程确实没配 DATABASE_URL(模块加载时读的那份)。
// 有人带着真库跑全量测试时,这些用例的前提不成立,明确跳过而不是假装测过。
const noDbMode = !dbEnabled && !poolStoreEnabled && !freeStoreEnabled;
const testA = noDbMode ? Deno.test : Deno.test.ignore;

// ---------------------------------------------------------------- 工具

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

let codesCache: string[] | null = null;
async function accessCodes(): Promise<string[]> {
  codesCache ??= await quarterCodes();
  return codesCache;
}

/** 读出响应(正文 + 头),并断言里面没有任何假密钥 / 访问码。 */
async function readNoLeak(
  label: string,
  res: Response,
  opts: { allowPushKey?: boolean; extra?: string[] } = {},
): Promise<{ status: number; body: string; headers: Headers }> {
  const body = await res.text();
  const hdr = [...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n");
  // base64 输出要解开再搜一遍,否则密钥被编码进去就看不见了。
  let decoded = "";
  try {
    decoded = atob(body.trim());
  } catch { /* 不是 base64 */ }
  const hay = [body, hdr, decoded].join("\n");
  const secrets: [string, string][] = [
    ["DATABASE_URL", FAKE_DB_URL],
    ["DATABASE_URL 密码", FAKE_DB_PW],
    ["DATABASE_URL 主机", FAKE_DB_HOST],
    ["SEED", FAKE_SEED],
    ...(await accessCodes()).map((c): [string, string] => ["访问码", c]),
    ...(opts.extra ?? []).map((s): [string, string] => ["请求里的值", s]),
  ];
  if (!opts.allowPushKey) secrets.push(["PUSH_KEY", FAKE_PUSH_KEY]);
  for (const [name, value] of secrets) {
    if (hay.includes(value)) throw new Error(`${label}: 响应里出现了 ${name}`);
  }
  return { status: res.status, body, headers: res.headers };
}

// 每种协议各一条,保证每个格式(包括只认 trojan/vmess/ss 的 Surge)都有节点可输出。
// 地址全用 example.com(保留域名)。
function sampleLines(tag: string): string[] {
  const vmess = btoa(JSON.stringify({
    v: "2",
    ps: `${tag}-vmess`,
    add: `${tag}-vmess.example.com`,
    port: "443",
    id: "11111111-2222-3333-4444-555555555555",
    aid: "0",
    net: "ws",
    type: "none",
    host: `${tag}-vmess.example.com`,
    path: "/ws",
    tls: "tls",
  }));
  return [
    `vless://11111111-2222-3333-4444-555555555555@${tag}-vless.example.com:443?encryption=none&security=tls&type=tcp#${tag}-vless`,
    `trojan://${tag}-pw@${tag}-trojan.example.com:443?sni=${tag}-trojan.example.com#${tag}-trojan`,
    `vmess://${vmess}`,
    `ss://${btoa("aes-128-gcm:ss-pw")}@${tag}-ss.example.com:8388#${tag}-ss`,
  ];
}

/** 渲染结果里能不能找到某个主机名(base64 格式要先解码)。 */
function mentions(body: string, needle: string): boolean {
  if (body.includes(needle)) return true;
  try {
    const plain = atob(body.trim());
    if (plain.includes(needle)) return true;
    // vmess 的主机名在 base64 JSON 里,再解一层
    return plain.split("\n").some((l) => {
      if (!l.startsWith("vmess://")) return false;
      try {
        return atob(l.slice(8)).includes(needle);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** 用内存后端搭两个默认池,和 routes/pool_e2e_test.ts 的 setup 一致。 */
function memoryPools(): { backend: MemoryBackend; store: PoolStore } {
  const backend = new MemoryBackend([]);
  backend.pools.set("paid-primary", seedPool("paid-primary", 10));
  backend.pools.set("free-published", seedPool("free-published", 100));
  return { backend, store: createPoolStore(backend) };
}

/** 把 paid-primary 的写入接到内存 store 上(生产里是 Neon 的 replacePoolNodes)。 */
function memoryWriter(store: PoolStore): PaidPoolWriter {
  return {
    enabled: true,
    ready: () => Promise.resolve(),
    replace: (inputs, o) => store.replacePoolNodes(PAID_PRIMARY_POOL_ID, inputs, { source: o.source }),
  };
}

/** 与 routes/subscribe.ts 的 loadSubscribePoolSources 同一读法,只是 store 换成注入的。 */
function loaderFor(store: PoolStore): () => Promise<MergePoolSource[] | null> {
  return async () => {
    const pools = (await store.listPools()).filter((p) => p.enabled && p.subscribeEnabled);
    if (pools.length === 0) return null;
    const out: MergePoolSource[] = [];
    for (const pool of pools) out.push({ pool, nodes: await store.listPoolNodes(pool.id, { enabledOnly: true }) });
    return out;
  };
}

/** 静音 subscribe 的回退日志(回退日志本身由 subscribe_merge_test.ts 断言)。 */
async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.warn = warn;
  }
}

// /l 的每一种后缀,外加不带后缀(走设备默认格式)。
const ALL_TAGS = ["", ...Object.keys(FORMATS)];

// ================================================================ /config

function configReq(body: unknown, ip: string, method = "POST"): Request {
  return new Request("http://sub.example.com/config", {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function notACode(): Promise<string> {
  const codes = await accessCodes();
  for (const c of ["ZZZZZZZZ", "YYYYYYYY", "XXXXXXXX"]) if (!codes.includes(c)) return c;
  throw new Error("测试用的错码恰好撞上了本季访问码");
}

testA("#43 /config [无 DATABASE_URL]:错码 401、乱请求 400、GET 405,都不回显 code / 密钥", async () => {
  const bad = await notACode();
  const r401 = await readNoLeak("/config 错码", await handleConfig(configReq({ code: bad }, "10.43.0.1")), {
    extra: [bad],
  });
  eq([r401.status, JSON.parse(r401.body)], [401, { error: "unauthorized" }], "错码 → 401 固定正文");

  const r400 = await readNoLeak("/config 非 JSON", await handleConfig(configReq("{nope", "10.43.0.1")));
  eq([r400.status, JSON.parse(r400.body)], [400, { error: "bad request" }], "非 JSON → 400");

  const r405 = await readNoLeak("/config GET", await handleConfig(configReq(null, "10.43.0.1", "GET")));
  eq([r405.status, r405.headers.get("allow")], [405, "POST"], "GET → 405 Allow: POST");
});

testA("#43 /config [无 DATABASE_URL]:有效访问码换到白名单字段(env 回退),不回显访问码", async () => {
  const code = (await accessCodes())[3];
  // 小写 + 空白:契约规定服务端 trim + 转大写
  const res = await handleConfig(configReq({ code: `  ${code.toLowerCase()} ` }, "10.43.0.2"));
  const r = await readNoLeak("/config 成功", res, { allowPushKey: true });
  eq(r.status, 200, "有效码 → 200");
  eq(r.headers.get("cache-control"), "no-store", "不许缓存");
  const j = JSON.parse(r.body);
  eq(Object.keys(j).sort(), ["geoipStrict", "maxDelay", "maxNodes", "minKeep", "pushKey", "pushUrl"], "只有白名单字段");
  eq(j.pushKey, FAKE_PUSH_KEY, "pushKey 按契约返回(唯一允许出现 PUSH_KEY 的响应)");
  eq(j.pushUrl, Deno.env.get("PUSH_URL") || "http://sub.example.com/push", "pushUrl 默认是本站 /push");
});

// B 情况:/config 不读池,池启不启用都不影响它;它自己直接 import neon,
// 没有注入口。这里能做的是「DATABASE_URL 配了但连不上」:config.ts 是在请求时
// 读 DATABASE_URL 的(其它模块是加载时读),所以临时设一个假的就能走到那条回退路径。
Deno.test("#43 /config [DATABASE_URL 配了但连不上]:回退 app_settings/env,不泄漏连接串", async () => {
  const code = (await accessCodes())[0];
  Deno.env.set("DATABASE_URL", FAKE_DB_URL);
  let res: Response;
  try {
    res = await handleConfig(configReq({ code }, "10.43.0.3"));
  } finally {
    restoreEnv("DATABASE_URL");
  }
  const r = await readNoLeak("/config 假 DB", res, { allowPushKey: true });
  eq(r.status, 200, "spigot_config 读失败要回退,不能 500/503");
  eq(JSON.parse(r.body).pushKey, FAKE_PUSH_KEY, "回退到 env 的 PUSH_KEY");
});

// ================================================================ /push

testA("#43 /push [无 DATABASE_URL]:POST 响应形状不变,GET 三种格式与 KV 原文一致", async () => {
  const lines = sampleLines("push-a");
  lines[1] = "#OFF# " + lines[1];
  const body = lines.join("\n") + "\n";

  const post = await readNoLeak(
    "POST /push",
    await handlePush(new Request("http://x/push", { method: "POST", headers: AUTH, body })),
  );
  eq(post.status, 200, "POST 200");
  const pj = JSON.parse(post.body);
  eq([Object.keys(pj).sort(), pj.ok, pj.count], [["at", "count", "ok"], true, 4], "POST 响应形状");
  eq(await getNodes(), body.trim(), "KV 原样保存(停用行带 #OFF#)");

  const get = async (q: string) =>
    await readNoLeak(`GET /push${q}`, await handlePush(new Request(`http://x/push${q}`, { headers: AUTH }), new URL(`http://x/push${q}`)));

  const uris = await get("");
  eq([uris.status, uris.body], [200, lines.join("\n") + "\n"], "uris:逐行原文");
  const b64 = await get("?format=base64");
  eq(atob(b64.body), lines.join("\n") + "\n", "base64:解开就是原文");
  const js = JSON.parse((await get("?format=json")).body);
  eq([js.count, js.nodes.length, js.nodes[1].disabled], [3, 4, true], "json:count 不含停用");

  for (const [method, b] of [["GET", undefined], ["POST", body]] as const) {
    const r = await readNoLeak(
      `${method} /push 无密钥`,
      await handlePush(new Request("http://x/push", { method, body: b }), new URL("http://x/push")),
    );
    eq([r.status, r.body], [401, "Unauthorized"], `${method} 无密钥 401`);
  }
});

Deno.test("#43 /push [池已启用·内存后端]:POST 镜像进 paid-primary,池读回的行与 KV 读回的逐字节一致", async () => {
  // handlePush 没有注入口(直接用模块级 poolsEnabled + 全局 Neon store),
  // 这里测它 POST/GET 里调用的同一组函数。
  const { backend, store } = memoryPools();
  const lines = sampleLines("push-b");
  lines[2] = "#OFF# " + lines[2];

  for (const body of [lines.join("\n"), btoa(lines.join("\n") + "\n")]) {
    const m = await mirrorLegacyPushToPaidPool(body, { writer: memoryWriter(store) });
    eq([m.ok, m.published], [true, 4], "镜像成功,4 条都进池");
    const fromPool = poolNodesToLegacyLines(await store.listPoolNodes(PAID_PRIMARY_POOL_ID, { enabledOnly: false }));
    eq(fromPool, legacyRawToLines(body), "GET /push 走池时的行 = 走 KV 时的行(#OFF#、顺序、fragment 都不变)");
  }
  eq(backend.nodes.get("free-published")?.size ?? 0, 0, "/push 只碰 paid-primary");

  const empty = await mirrorLegacyPushToPaidPool("", { writer: memoryWriter(store) });
  eq(empty.reason, "no_nodes", "推空不清池");
  eq((await store.listPoolNodes(PAID_PRIMARY_POOL_ID)).length, 4, "池内容保持上一次");
});

// ================================================================ /free/pool、/free/verify

testA("#43 /free/pool [无 DATABASE_URL]:无密钥 401;有密钥各格式都是明确的 503", async () => {
  const noKey = await readNoLeak(
    "/free/pool 无密钥",
    await handleFreePool(new Request("http://x/free/pool"), new URL("http://x/free/pool")),
  );
  eq(noKey.status, 401, "无密钥 401");
  for (const q of ["", "?format=base64", "?format=json&limit=-5&protos=vless"]) {
    const url = `http://x/free/pool${q}`;
    const r = await readNoLeak(`/free/pool${q}`, await handleFreePool(new Request(url, { headers: AUTH }), new URL(url)));
    eq(r.status, 503, `${q || "默认"} → 503`);
    eq(typeof JSON.parse(r.body).error, "string", "503 带 JSON error");
  }
});

testA("#43 /free/verify [无 DATABASE_URL]:无密钥 401;合法请求体 503(先校验后看存储)", async () => {
  const body = JSON.stringify({ results: [{ uriHash: "b".repeat(64), ok: true, latencyMs: 120 }] });
  const noKey = await readNoLeak(
    "/free/verify 无密钥",
    await handleFreeVerify(new Request("http://x/free/verify", { method: "POST", body })),
  );
  eq(noKey.status, 401, "无密钥 401");
  const r = await readNoLeak(
    "/free/verify",
    await handleFreeVerify(new Request("http://x/free/verify", { method: "POST", headers: AUTH, body })),
  );
  eq(r.status, 503, "合法请求体 → 503(没有存储后端)");
});

// ================================================================ /l/...

const DEV_USER = "n43-compat-user";
const DEV_ID = "4343434343";

async function withDevice<T>(fn: () => Promise<T>): Promise<T> {
  await deleteDevice(DEV_USER);
  await addDevice(DEV_USER, DEV_ID, "#43 兼容测试", "clash");
  try {
    return await fn();
  } finally {
    await deleteDevice(DEV_USER);
  }
}

async function subscribe(tag: string): Promise<Response> {
  const parts = tag ? ["l", DEV_USER, DEV_ID, tag] : ["l", DEV_USER, DEV_ID];
  const res = await handleSubscribe(parts, new Request(`http://x/${parts.join("/")}`));
  // handleSubscribe 把 recordHit / appendLog 放后台跑(不阻塞订阅)。等它们落完,
  // 免得 KV 操作跨到下一个测试里。
  await new Promise((r) => setTimeout(r, 20));
  return res;
}

testA("#43 /l [无 DATABASE_URL]:每种格式都 200,输出 = KV 节点按该格式渲染,不泄漏密钥", async () => {
  await setServiceUp(true);
  const lines = sampleLines("l-a");
  await saveNodes(btoa(lines.join("\n") + "\n"));
  const kv = await getNodes();
  await withDevice(async () => {
    for (const tag of ALL_TAGS) {
      const r = await readNoLeak(`/l/${tag || "(默认)"}`, await subscribe(tag));
      const spec = FORMATS[tag || "clash"];
      eq(r.status, 200, `${tag || "默认"} 200`);
      eq(r.headers.get("content-type"), spec.contentType, `${tag || "默认"} content-type`);
      eq(r.body, await renderFormat(tag || "clash", kv).text(), `${tag || "默认"}:输出等于 KV 直接渲染`);
      eq(mentions(r.body, "l-a-trojan.example.com"), true, `${tag || "默认"}:含 KV 节点`);
    }
    const unknown = await readNoLeak("/l 未知后缀", await subscribe("nope"));
    eq(unknown.status, 404, "未知后缀 404");
  });
  const wrongId = await handleSubscribe(["l", DEV_USER, "0000000000"], new Request("http://x/l"));
  eq((await readNoLeak("/l 错 id", wrongId)).status, 404, "设备不存在 404");
});

Deno.test("#43 /l [池已启用·内存后端]:每种格式都从池输出(付费在前),池空回退 KV", async () => {
  // handleSubscribe 没有注入口;它最后两步就是 resolveSubscribeNodes() + renderFormat(),这里注入内存 store。
  const { store } = memoryPools();
  const kvNodes = btoa(sampleLines("l-kv").join("\n") + "\n");
  const deps = { loadPoolSources: loaderFor(store), readKvNodes: () => Promise.resolve(kvNodes) };

  await store.replacePoolNodes("free-published", sampleLines("l-free").map((uri) => ({ uri })));
  await store.replacePoolNodes(PAID_PRIMARY_POOL_ID, sampleLines("l-paid").map((uri) => ({ uri })));
  const nodes = await quiet(() => resolveSubscribeNodes(deps));
  eq(atob(nodes).split("\n").filter(Boolean), [...sampleLines("l-paid"), ...sampleLines("l-free")], "付费在前免费在后");

  for (const tag of ALL_TAGS) {
    const r = await readNoLeak(`/l/${tag || "(默认)"} 池`, renderFormat(tag || "clash", nodes));
    eq(r.status, 200, `${tag || "默认"} 200`);
    eq(r.headers.get("content-type"), FORMATS[tag || "clash"].contentType, `${tag || "默认"} content-type`);
    eq(mentions(r.body, "l-paid-trojan.example.com"), true, `${tag || "默认"}:含付费池节点`);
    eq(mentions(r.body, "l-kv-trojan.example.com"), false, `${tag || "默认"}:池有节点时不混入 KV`);
  }

  // 两个池都清空 → 回退 KV,各格式与无 DATABASE_URL 时完全一样。
  await store.replacePoolNodes(PAID_PRIMARY_POOL_ID, []);
  await store.replacePoolNodes("free-published", []);
  const fallback = await quiet(() => resolveSubscribeNodes(deps));
  eq(fallback, kvNodes, "池空回退 KV 原文");
  for (const tag of ALL_TAGS) {
    eq(
      await renderFormat(tag || "clash", fallback).text(),
      await renderFormat(tag || "clash", kvNodes).text(),
      `${tag || "默认"}:回退后与纯 KV 输出逐字节一致`,
    );
  }
});

// ================================================================ /switch

function switchReq(method: string, body?: unknown, auth = true): Request {
  return new Request("http://x/switch", {
    method,
    headers: auth ? { ...AUTH, "content-type": "application/json" } : {},
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

testA("#43 /switch [无 DATABASE_URL]:鉴权、GET/POST 形状不变;关掉后 /l 404,开回恢复", async () => {
  await setServiceUp(true);
  for (const m of ["GET", "POST"]) {
    const r = await readNoLeak(`/switch ${m} 无密钥`, await handleSwitch(switchReq(m, m === "POST" ? { up: false } : undefined, false)));
    eq(r.status, 401, `${m} 无密钥 401`);
  }
  eq((await getServiceState()).up, true, "无密钥的 POST 不能改状态");

  const bad = await readNoLeak("/switch 字符串", await handleSwitch(switchReq("POST", { up: "false" })));
  eq(bad.status, 400, "up 必须是布尔");
  const notJson = await readNoLeak("/switch 非 JSON", await handleSwitch(switchReq("POST", "{x")));
  eq(notJson.status, 400, "非 JSON 400");

  await saveNodes(btoa(sampleLines("sw").join("\n") + "\n"));
  await withDevice(async () => {
    const off = JSON.parse((await readNoLeak("/switch 关", await handleSwitch(switchReq("POST", { up: false })))).body);
    eq([Object.keys(off).sort(), off.up], [["changedAt", "up"], false], "POST 返回 {up, changedAt}");
    const got = JSON.parse((await readNoLeak("/switch GET", await handleSwitch(switchReq("GET")))).body);
    eq(got.up, false, "GET 读到关");
    const down = await readNoLeak("/l 关闭时", await subscribe(""));
    eq([down.status, down.body], [404, "Not Found"], "关掉后订阅 404");

    const on = JSON.parse((await readNoLeak("/switch 开", await handleSwitch(switchReq("POST", { up: true })))).body);
    eq(on.up, true, "开回来");
    eq((await subscribe("")).status, 200, "开回来后订阅恢复");
  });
  await setServiceUp(true);
});

// ================================================================ 后台保存

testA("#43 后台保存 [无 DATABASE_URL]:savenodes 成功提示不变,KV 更新,/l 立即生效", async () => {
  await setServiceUp(true);
  const content = btoa(sampleLines("admin-a").join("\n") + "\n");
  const f = new FormData();
  f.set("nodes", content);
  const r = await runAction("savenodes", f);
  eq(r, { ok: true, msg: "节点已保存" }, "no_database 时按原样报成功,不报同步失败");
  eq(await getNodes(), content, "KV 已更新");

  await withDevice(async () => {
    const res = await readNoLeak("/l 保存后", await subscribe("base64"));
    eq(mentions(res.body, "admin-a-trojan.example.com"), true, "订阅读到刚保存的节点");
  });
});

Deno.test("#43 后台保存 [池已启用·内存后端]:KV 内容同步进 paid-primary,/l 跟着变;清空后回退 KV", async () => {
  // runAction 没有注入口(syncNodesToPool 用默认的 Neon writer);它调用的就是 syncPaidPoolFromKvContent。
  const { store } = memoryPools();
  const kvLines = sampleLines("admin-b");
  kvLines[0] = "#OFF# " + kvLines[0];
  const kvContent = btoa(kvLines.join("\n") + "\n");
  const deps = { loadPoolSources: loaderFor(store), readKvNodes: () => Promise.resolve("KV-FALLBACK") };

  const s = await syncPaidPoolFromKvContent(kvContent, memoryWriter(store));
  eq([s.ok, s.published], [true, 4], "整份覆盖写入 paid-primary");
  const out = atob(await quiet(() => resolveSubscribeNodes(deps))).split("\n").filter(Boolean);
  eq(out, kvLines.slice(1), "停用行不进 /l,其余按后台顺序");

  const cleared = await syncPaidPoolFromKvContent("", memoryWriter(store));
  eq(cleared.ok, true, "后台清空节点:池也清空");
  eq(await quiet(() => resolveSubscribeNodes(deps)), "KV-FALLBACK", "池空 → 回退 KV(与无 DATABASE_URL 一致)");
});

// ---------------------------------------------------------------- 收尾
Deno.test("#43 收尾:还原本文件改过的环境变量", () => {
  restoreEnv("PUSH_KEY");
  restoreEnv("SEED");
  restoreEnv("DATABASE_URL");
  invalidateSettingsCache();
});
