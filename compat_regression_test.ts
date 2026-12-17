// compat_regression_test.ts — P-014 兼容回归:池化改动之后,老接口的行为必须不变。
//
// 覆盖规格 D5「兼容现有链路」:
//   /config  /push  /free/pool  /free/verify(见 free/verify_test.ts)  /l/...  /switch
//
// 这里**只测路由层契约**(状态码/字段/格式),不碰真实数据库:
//   - 免费池用 routes/free.ts 的 FreePoolDeps 注入假存储,验证格式与 limit 夹取;
//   - /push 和 /l 走本地 KV,与线上未配 DATABASE_URL 时的回退路径一致;
//   - /config 走 settings.ts 的 env 回退。
//
// 跑: $env:PUSH_KEY='test-key'; deno test -A --unstable-kv compat_regression_test.ts

import { quarterCodes } from "./auth.ts";
import { renderFormat } from "./formats.ts";
import {
  addDevice,
  deleteDevice,
  getNodes,
  saveNodes,
  setDevice,
  setServiceUp,
} from "./kv.ts";
import { handleConfig } from "./routes/config.ts";
import { handleFreePool, type FreePoolDeps } from "./routes/free.ts";
import { handlePush } from "./routes/push.ts";
import { handleSwitch } from "./routes/switch.ts";
import {
  handleSubscribe,
  mergeSubscribeNodeUris,
  SUBSCRIBE_MERGE_CAP,
} from "./routes/subscribe.ts";
import { invalidateSettingsCache } from "./settings.ts";

// 跟其他测试一样自带测试密钥/种子,不依赖跑测试的人事先配置。
const TEST_KEY = "test-key";
const TEST_SEED = "compat-test-seed-not-a-real-secret";
Deno.env.set("PUSH_KEY", TEST_KEY);
Deno.env.set("SEED", TEST_SEED);
Deno.env.set("SPIGOT_MAX_NODES", "42");
Deno.env.set("SPIGOT_MAX_DELAY", "555");
Deno.env.set("SPIGOT_MIN_KEEP", "7");
Deno.env.set("SPIGOT_GEOIP_STRICT", "true");
Deno.env.delete("PUSH_URL");
invalidateSettingsCache();

const AUTH = { authorization: `Bearer ${TEST_KEY}` };

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

// ================================================================ /config

let ipSeq = 0;
function nextIp(): string {
  ipSeq += 1;
  return `10.77.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
}

/** 每个请求换一个来源 IP,避开路由里按 IP 的进程内限流(20 次/分钟)。 */
function configPost(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return handleConfig(
    new Request("http://nodes.test/config", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": nextIp(),
        ...headers,
      },
      body: raw,
    }),
  );
}

Deno.test("/config:只收 POST,非法 JSON / 缺 code 是 400", async () => {
  const get = await handleConfig(new Request("http://nodes.test/config"));
  eq(get.status, 405, "GET /config 应 405");
  eq(get.headers.get("allow"), "POST", "405 应带 Allow: POST");
  await get.body?.cancel();

  eq((await configPost("{")).status, 400, "非法 JSON");
  eq((await configPost({})).status, 400, "缺少 code");
  eq((await configPost({ code: 12345 })).status, 400, "code 不是字符串");
  eq((await configPost({ code: "   " })).status, 400, "空白 code");
});

Deno.test("/config:格式不对或不是本季有效码,统一 401,不回显 code", async () => {
  invalidateSettingsCache();
  const codes = await quarterCodes();
  const wrong = ["AAAA2345", "BBBB2345", "CCCC2345"].find((c) => !codes.includes(c));
  assert(wrong, "应能构造一个格式合法但无效的码");

  const short = await configPost({ code: "abc" });
  eq(short.status, 401, "格式预检失败的码应 401");
  const shortBody = await short.text();
  eq(shortBody.includes("abc"), false, "响应不能回显 code");

  const validShapeWrong = await configPost({ code: wrong });
  eq(validShapeWrong.status, 401, "格式对但不在本季码里应 401");
  const body = await validShapeWrong.text();
  eq(body.includes(wrong), false, "响应不能回显 code");
  eq(body.includes(TEST_SEED), false, "响应不能回显 seed");
});

Deno.test("/config:有效码返回白名单字段(env 回退路径),不夹带别的密钥", async () => {
  if (Deno.env.get("DATABASE_URL")) return; // 有库时走 spigot_config/app_settings,由 DB 集成测试覆盖
  invalidateSettingsCache();
  const codes = await quarterCodes();
  const res = await configPost({ code: codes[0].toLowerCase() }); // 兼容大小写/空白
  eq(res.status, 200, "有效码应 200");
  eq(res.headers.get("cache-control"), "no-store", "配置不能缓存");
  eq(res.headers.get("content-type"), "application/json; charset=utf-8", "JSON 响应");

  const raw = await res.text();
  const j = JSON.parse(raw);
  eq(
    Object.keys(j).sort(),
    ["geoipStrict", "maxDelay", "maxNodes", "minKeep", "pushKey", "pushUrl"],
    "字段白名单",
  );
  eq(j.pushKey, TEST_KEY, "pushKey 是客户端需要的字段");
  eq(j.pushUrl, "http://nodes.test/push", "没配 PUSH_URL 时回退到本站 /push");
  eq(j.maxNodes, 42, "SPIGOT_MAX_NODES");
  eq(j.maxDelay, 555, "SPIGOT_MAX_DELAY");
  eq(j.minKeep, 7, "SPIGOT_MIN_KEEP");
  eq(j.geoipStrict, true, "SPIGOT_GEOIP_STRICT");

  for (const forbidden of [TEST_SEED, "resendApiKey", "adminEmail", "mailFrom"]) {
    eq(raw.includes(forbidden), false, `响应不能包含 ${forbidden}`);
  }
});

Deno.test("/config:配了 PUSH_URL 时原样返回(不强行改写成本站)", async () => {
  if (Deno.env.get("DATABASE_URL")) return;
  Deno.env.set("PUSH_URL", "https://push.example.test/custom");
  invalidateSettingsCache();
  try {
    const codes = await quarterCodes();
    const res = await configPost({ code: codes[1] });
    eq(res.status, 200, "有效码应 200");
    eq((await res.json()).pushUrl, "https://push.example.test/custom", "PUSH_URL 覆盖");
  } finally {
    Deno.env.delete("PUSH_URL");
    invalidateSettingsCache();
  }
});

Deno.test("/config:没有 pushKey 时 503,不谎报成功", async () => {
  if (Deno.env.get("DATABASE_URL")) return;
  const codes = await quarterCodes();
  Deno.env.delete("PUSH_KEY");
  invalidateSettingsCache();
  try {
    const res = await configPost({ code: codes[0] });
    eq(res.status, 503, "无 pushKey 应 503");
    eq((await res.json()).error, "unavailable", "通用错误,不泄露细节");
  } finally {
    Deno.env.set("PUSH_KEY", TEST_KEY);
    invalidateSettingsCache();
  }
});

// ================================================================ /push

const SAMPLE = [
  "vless://aaa@1.1.1.1:443#US_1",
  "#OFF# trojan://p@2.2.2.2:443#SG_1",
  "vmess://eyJ2IjoiMiJ9#x",
].join("\n") + "\n";

function push(method: string, body?: string, q = ""): Promise<Response> {
  return handlePush(
    new Request(`http://nodes.test/push${q}`, { method, headers: AUTH, body }),
    new URL(`http://nodes.test/push${q}`),
  );
}

Deno.test("/push:POST 明文正文仍返回 {ok,count,at},GET 原样读回", async () => {
  const res = await push("POST", SAMPLE);
  eq(res.status, 200, "POST 应 200");
  const j = await res.json();
  eq(Object.keys(j).sort(), ["at", "count", "ok"], "响应字段不变");
  eq(j.ok, true, "ok");
  eq(j.count, 3, "count 是行数");
  assert(typeof j.at === "string" && !Number.isNaN(Date.parse(j.at)), "at 是 ISO 时间");

  const text = await (await push("GET")).text();
  eq(text.trim(), SAMPLE.trim(), "GET 读回同样的行");
});

Deno.test("/push:POST base64 正文按多行节点处理,GET 的 uris/base64/json 三种格式兼容", async () => {
  const src = "trojan://p@2.2.2.2:443#A\nss://YWVzLTI1Ni1nY206cHc=@3.3.3.3:8388#B\n";
  const res = await push("POST", btoa(src));
  eq(res.status, 200, "base64 正文应接受");
  // 旧行为:POST 的 count 是**正文行数**,整段 base64 只算一行;
  // 解码成多行节点发生在读取/镜像一侧。不要为“看起来更对”改掉它。
  eq((await res.json()).count, 1, "POST count 仍是正文行数");

  const uris = await (await push("GET")).text();
  eq(uris, src, "默认 uris 输出");

  const b64 = await (await push("GET", undefined, "?format=base64")).text();
  eq(atob(b64), src, "base64 解出来就是 uris");

  const j = await (await push("GET", undefined, "?format=json")).json();
  eq(j.count, 2, "json count");
  eq(j.nodes.map((n: { uri: string }) => n.uri), src.trim().split("\n"), "json nodes 顺序不变");
});

Deno.test("/push:空正文 400、不支持的方法 405、错的 Bearer 401 且不改池", async () => {
  await saveNodes(btoa(SAMPLE));
  const before = await getNodes();

  eq((await push("POST", "")).status, 400, "空正文");
  eq((await push("POST", " \n\t ")).status, 400, "只有空白也算空");
  eq((await push("PUT", SAMPLE)).status, 405, "PUT 不支持");

  const denied = await handlePush(
    new Request("http://nodes.test/push", {
      method: "POST",
      headers: { authorization: "Bearer wrong-key" },
      body: "vless://x@1.2.3.4:443#x",
    }),
  );
  eq(denied.status, 401, "错的 Bearer 应 401");
  eq(await getNodes(), before, "401 不能改池");
});

// ================================================================ /free/pool

function fakePoolDeps(rows: readonly { uri: string }[]): {
  deps: FreePoolDeps;
  calls: Array<{ limit: number; perCred: number; protos: string[]; freshDays: number }>;
} {
  const calls: Array<{ limit: number; perCred: number; protos: string[]; freshDays: number }> = [];
  return {
    calls,
    deps: {
      enabled: true,
      getPool: (opts) => {
        calls.push(opts);
        return Promise.resolve(rows);
      },
    },
  };
}

function pool(
  q = "",
  headers: Record<string, string> = AUTH,
  deps?: FreePoolDeps,
): Promise<Response> {
  const url = `http://nodes.test/free/pool${q}`;
  return handleFreePool(new Request(url, { headers }), new URL(url), deps);
}

Deno.test("/free/pool:缺 Bearer / 钥匙不对是 401,且先于存储检查", async () => {
  const { calls, deps } = fakePoolDeps([{ uri: "vless://x#x" }]);
  const cases: Record<string, string>[] = [{}, { authorization: "Bearer wrong" }];
  for (const headers of cases) {
    const res = await pool("", headers, { ...deps, enabled: false });
    eq(res.status, 401, `应拒绝 ${JSON.stringify(headers)}`);
    const body = await res.text();
    eq(body.includes(TEST_KEY), false, "响应不能回显 PUSH_KEY");
  }
  eq(calls.length, 0, "鉴权失败不能读池");
});

Deno.test("/free/pool:没有存储后端时 503,而不是空列表", async () => {
  const res = await pool("?format=json", AUTH, { enabled: false, getPool: () => Promise.resolve([]) });
  eq(res.status, 503, "freeStore 关闭应 503");
  const j = await res.json();
  assert(typeof j.error === "string" && j.error.includes("DATABASE_URL"), "应说明缺存储");
});

Deno.test("/free/pool:format=json/uris/base64 三种输出都保持旧格式", async () => {
  const rows = [{ uri: "vless://a@a.example.com:443#1" }, { uri: "trojan://b@b.example.com:443#2" }];
  const { deps } = fakePoolDeps(rows);

  const json = await pool("?format=json", AUTH, deps);
  eq(json.status, 200, "json 200");
  eq(await json.json(), { count: 2, nodes: rows }, "json 形状 {count,nodes}");

  const uris = await pool("", AUTH, deps);
  eq(uris.status, 200, "默认 uris 200");
  eq(uris.headers.get("content-type"), "text/plain; charset=utf-8", "纯文本");
  const uriText = await uris.text();
  eq(uriText, "vless://a@a.example.com:443#1\ntrojan://b@b.example.com:443#2\n", "每行一条 + 末尾换行");

  const b64 = await pool("?format=base64", AUTH, deps);
  eq(b64.status, 200, "base64 200");
  eq(atob(await b64.text()), uriText, "base64 解码后与 uris 完全一致");

  const unknown = await pool("?format=xml", AUTH, deps);
  eq(await unknown.text(), uriText, "认不出的 format 仍回退 uris");
});

Deno.test("/free/pool:空池时三种格式都不 500", async () => {
  const { deps } = fakePoolDeps([]);
  eq(await (await pool("?format=json", AUTH, deps)).json(), { count: 0, nodes: [] }, "json 空");
  eq(await (await pool("", AUTH, deps)).text(), "", "uris 空");
  eq(atob(await (await pool("?format=base64", AUTH, deps)).text()), "", "base64 空");
});

Deno.test("/free/pool:limit/perCred/days 都被夹到合法区间,手滑参数不会 500", async () => {
  const cases: Array<[string, { limit: number; perCred: number; protos: string[]; freshDays: number }]> = [
    ["", { limit: 500, perCred: 3, protos: [], freshDays: 7 }],
    ["?limit=-5&perCred=-2&days=-1", { limit: 1, perCred: 1, protos: [], freshDays: 1 }],
    ["?limit=0&perCred=0&days=0", { limit: 500, perCred: 3, protos: [], freshDays: 7 }],
    ["?limit=abc", { limit: 500, perCred: 3, protos: [], freshDays: 7 }],
    ["?limit=999999", { limit: 5000, perCred: 3, protos: [], freshDays: 7 }],
    [
      "?limit=3&perCred=9&days=30&protos=vless,,%20trojan%20",
      { limit: 3, perCred: 9, protos: ["vless", "trojan"], freshDays: 30 },
    ],
  ];
  for (const [query, want] of cases) {
    const { calls, deps } = fakePoolDeps([{ uri: "vless://x#x" }]);
    const res = await pool(`${query}${query ? "&" : "?"}format=json`, AUTH, deps);
    eq(res.status, 200, `${query || "(默认)"} 不应 500`);
    eq(calls[0], want, `${query || "(默认)"} 的查询参数`);
    await res.body?.cancel();
  }
});

// ================================================================ /switch

function sw(method: string, body?: string, headers: Record<string, string> = AUTH): Promise<Response> {
  return handleSwitch(new Request("http://nodes.test/switch", { method, headers, body }));
}

Deno.test("/switch:缺 Bearer / 钥匙不对是 401,不回显密钥", async () => {
  const cases: Record<string, string>[] = [{}, { authorization: "Bearer wrong" }];
  for (const headers of cases) {
    const res = await sw("GET", undefined, headers);
    eq(res.status, 401, `应拒绝 ${JSON.stringify(headers)}`);
    eq((await res.text()).includes(TEST_KEY), false, "不能回显 PUSH_KEY");
  }
});

Deno.test("/switch:GET 返回旧形状,POST 切换后 GET 立刻反映", async () => {
  await setServiceUp(true);
  const get = await sw("GET");
  eq(get.status, 200, "GET 200");
  const before = await get.json();
  eq(before.up, true, "初始为开");
  assert(typeof before.changedAt === "number", "changedAt 仍在");

  const off = await sw("POST", JSON.stringify({ up: false }));
  eq(off.status, 200, "POST 200");
  eq((await off.json()).up, false, "关掉");
  eq((await (await sw("GET")).json()).up, false, "GET 反映关闭");

  const on = await sw("POST", JSON.stringify({ up: true }));
  eq((await on.json()).up, true, "开回来");
  eq((await (await sw("GET")).json()).up, true, "恢复默认");
});

Deno.test("/switch:非法 JSON / 非布尔 up 是 400,其它方法 405", async () => {
  eq((await sw("POST", "{")).status, 400, "非法 JSON");
  eq((await sw("POST", JSON.stringify({}))).status, 400, "缺 up");
  eq((await sw("POST", JSON.stringify({ up: "false" }))).status, 400, "字符串不是布尔");
  eq((await sw("PUT")).status, 405, "PUT 405");
  eq((await sw("DELETE")).status, 405, "DELETE 405");
  await setServiceUp(true);
});

// ================================================================ /l/{username}/{id}[/{tag}]

const VMESS = "vmess://" + btoa(JSON.stringify({
  v: "2",
  ps: "compat-vmess",
  add: "e.example.com",
  port: "443",
  id: "11111111-2222-3333-4444-555555555555",
  aid: "0",
  net: "ws",
  type: "none",
  host: "e.example.com",
  path: "/ws",
  tls: "tls",
}));

const NODE_URIS = [
  "vless://11111111-2222-3333-4444-555555555555@a.example.com:443?security=tls&sni=a.example.com#compat-vless",
  VMESS,
  "trojan://compat-pass@b.example.com:443#compat-trojan",
  "ss://" + btoa("aes-256-gcm:compat-pass") + "@c.example.com:8388#compat-ss",
  "anytls://compat-pass@d.example.com:443#compat-anytls",
];

const SUB_USER = "compat_p014_user";
const SUB_ID = "3141592653";

function subscribe(tag?: string, user = SUB_USER, id = SUB_ID): Promise<Response> {
  const parts = ["l", user, id, ...(tag ? [tag] : [])];
  return handleSubscribe(
    parts,
    new Request(`http://nodes.test/l/${user}/${id}${tag ? `/${tag}` : ""}`, {
      headers: { "user-agent": "compat-test" },
    }),
  );
}

Deno.test("/l:老客户端格式(clash/loon/quanx/singbox/surge)仍返回可解析内容", async () => {
  if (Deno.env.get("DATABASE_URL")) return; // 有池数据时输出会变;这里测 KV 回退路径
  await setServiceUp(true);
  await addDevice(SUB_USER, SUB_ID, "compat", "clash");
  await saveNodes(btoa(NODE_URIS.join("\n") + "\n"));
  try {
    const clash = await subscribe();
    eq(clash.status, 200, "默认链接 200");
    eq(clash.headers.get("content-type"), "text/yaml; charset=utf-8", "clash 内容类型");
    const clashBody = await clash.text();
    assert(clashBody.includes("proxies:"), "clash 应有 proxies 段");
    assert(clashBody.includes("proxy-groups:"), "clash 应有 proxy-groups 段");

    const alias = await subscribe("openclash");
    eq(alias.headers.get("content-type"), clash.headers.get("content-type"), "openclash 是 clash 的别名");
    assert((await alias.text()).includes("proxies:"), "openclash 仍是 YAML");

    const loon = await subscribe("loon");
    eq(loon.status, 200, "loon 200");
    assert((await loon.text()).includes("[Proxy]"), "loon 应有 [Proxy] 段");

    const quanx = await subscribe("quanx");
    eq(quanx.status, 200, "quanx 200");
    const quanxBody = await quanx.text();
    assert(quanxBody.includes("Quantumult X"), "quanx 注释头");
    assert(quanxBody.includes("trojan=b.example.com:443"), "quanx 节点行");

    const singbox = await subscribe("singbox");
    eq(singbox.status, 200, "singbox 200");
    eq(singbox.headers.get("content-type"), "application/json; charset=utf-8", "singbox JSON");
    const sb = JSON.parse(await singbox.text());
    assert(Array.isArray(sb.outbounds) && sb.outbounds.length > 0, "singbox 应有 outbounds");

    const surge = await subscribe("surge");
    eq(surge.status, 200, "surge 200");
    const surgeBody = await surge.text();
    assert(surgeBody.includes("[Proxy]"), "surge 应有 [Proxy] 段");
    assert(surgeBody.includes("trojan"), "surge 保留它支持的协议");
  } finally {
    await deleteDevice(SUB_USER);
  }
});

Deno.test("/l:base64 格式保持标准订阅;v2box 仍排除 anytls", async () => {
  if (Deno.env.get("DATABASE_URL")) return;
  await setServiceUp(true);
  await addDevice(SUB_USER, SUB_ID, "compat", "base64");
  await saveNodes(btoa(NODE_URIS.join("\n") + "\n"));
  try {
    const b64 = await subscribe();
    eq(b64.status, 200, "默认 base64 200");
    const lines = atob(await b64.text()).trim().split("\n");
    eq(lines, NODE_URIS, "标准订阅原样输出全部协议");

    const v2rayn = await subscribe("v2rayn");
    eq(atob(await v2rayn.text()).trim().split("\n"), NODE_URIS, "v2rayN 是 base64 别名,全协议");

    const v2box = await subscribe("v2box");
    const v2boxLines = atob(await v2box.text()).trim().split("\n");
    eq(v2boxLines.some((l) => l.startsWith("anytls://")), false, "V2Box 不支持 anytls,必须摘掉");
    eq(v2boxLines.length, NODE_URIS.length - 1, "只少 anytls 一条");
  } finally {
    await deleteDevice(SUB_USER);
  }
});

Deno.test("/l:设备不存在 / 停用 / id 不对 / 未知 tag 都是 404", async () => {
  await setServiceUp(true);
  await addDevice(SUB_USER, SUB_ID, "compat", "clash");
  try {
    eq((await subscribe(undefined, "no_such_user", SUB_ID)).status, 404, "用户不存在");
    eq((await subscribe(undefined, SUB_USER, "0000000000")).status, 404, "id 不对");
    eq((await subscribe("not-a-format")).status, 404, "未知 tag");

    await setDevice(SUB_USER, { enabled: false });
    eq((await subscribe()).status, 404, "停用设备");
  } finally {
    await deleteDevice(SUB_USER);
  }
});

Deno.test("/l:池合并后仍最多 99 条、付费主力在前,并能渲染成标准订阅", async () => {
  // 重合并逻辑由 routes/subscribe_merge_test.ts 详细覆盖;这里只钉路由出口的上限/顺序。
  const paid = Array.from({ length: 120 }, (_, i) => ({
    uri: `vless://paid${i}@p.example.com:443#paid-${i}`,
    uriHash: `paid-${i}`,
  }));
  const free = Array.from({ length: 30 }, (_, i) => ({
    uri: `trojan://free${i}@f.example.com:443#free-${i}`,
    uriHash: `free-${i}`,
  }));
  const sources = [
    { pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true }, nodes: paid },
    { pool: { id: "free-published", priority: 100, enabled: true, subscribeEnabled: true }, nodes: free },
  ];
  const merged = mergeSubscribeNodeUris(sources, SUBSCRIBE_MERGE_CAP);
  eq(merged.length, 99, "上限 99");
  assert(merged[0].startsWith("vless://paid0"), "付费主力在前");

  const encoded = btoa(merged.join("\n") + "\n");
  const res = renderFormat("base64", encoded);
  eq(res.status, 200, "渲染不应 500");
  const lines = atob(await res.text()).trim().split("\n");
  eq(lines.length, SUBSCRIBE_MERGE_CAP, "渲染后仍是 99 条");
  eq(lines[0], merged[0], "第一条不被改写");
});
