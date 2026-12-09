// routes/pools_test.ts — P-004 的只读 API 行为(不连 Neon)。
// 跑: deno test -A routes/pools_test.ts
//
// 覆盖:鉴权 401、方法 405、路径 404、format 限制 400、未配置 DB 时 503,
// 以及响应字段白名单(不带密钥)。真实数据路径由 pool_store_test.ts 覆盖。
// PATCH /pools/{poolId}(Issue #41)用内存后端(pool_store_memory.ts)注入,不连 Neon。

import { createPoolsHandler, handlePools, toNodeView, toPoolView } from "./pools.ts";
import { createPoolStore, type PoolNode, type PoolRecord } from "../pool_store.ts";
import { MemoryBackend } from "../pool_store_memory.ts";
import { MAX_FILTER_RULE_LENGTH, MAX_FILTER_RULES } from "../pool_filter.ts";

// 与 /push /switch /free/* 一样,鉴权从 app_settings/env 取 PUSH_KEY。
Deno.env.set("PUSH_KEY", "test-key");

const AUTH = { authorization: "Bearer test-key" };

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

function request(path: string, init: RequestInit = {}): Promise<Response> {
  return handlePools(new Request(`http://localhost${path}`, init), new URL(`http://localhost${path}`));
}

const pool: PoolRecord = {
  id: "paid-primary",
  name: "Paid Primary",
  kind: "paid",
  role: "primary",
  priority: 10,
  enabled: true,
  subscribeEnabled: true,
  publishMode: "manual",
  filterInclude: ["*example.com*"],
  filterExclude: ["ss://*"],
  nodeCount: 2,
  updatedAt: "2026-12-07T00:00:00.000Z",
};

const node: PoolNode = {
  poolId: "paid-primary",
  uriHash: "a".repeat(64),
  uri: "vless://uuid@example.com:443#node-a",
  name: "node-a",
  protocol: "vless",
  enabled: true,
  source: "spigot",
  batchTag: "batch-1",
  meta: { region: "us" },
  sortOrder: 0,
  updatedAt: "2026-12-07T00:00:00.000Z",
};

Deno.test("鉴权:缺少/错误 Bearer 都是 401,且不回显密钥", async () => {
  const cases: Record<string, string>[] = [
    {},
    { authorization: "Bearer wrong" },
    { authorization: "Basic test-key" },
  ];
  for (const headers of cases) {
    const res = await request("/pools", { headers });
    eq(res.status, 401, `应拒绝 ${JSON.stringify(headers)}`);
    const body = await res.text();
    eq(body.includes("test-key"), false, "响应不能回显 PUSH_KEY");
  }
  const publish = await request("/pools/paid-primary/publish", {
    method: "POST",
    headers: { authorization: "Bearer wrong", "content-type": "application/json" },
    body: JSON.stringify({ mode: "replace", nodes: [] }),
  });
  eq(publish.status, 401, "publish 也必须鉴权");
});

Deno.test("方法:列表/节点只允许 GET,POST 返回 405", async () => {
  const res = await request("/pools", { method: "POST", headers: AUTH });
  eq(res.status, 405, "列表不接受 POST");
  const nodes = await request("/pools/paid-primary/nodes", { method: "POST", headers: AUTH });
  eq(nodes.status, 405, "节点列表不接受 POST");
});

Deno.test("方法:publish 只允许 POST,GET 返回 405", async () => {
  const res = await request("/pools/paid-primary/publish", { method: "GET", headers: AUTH });
  eq(res.status, 405, "publish 不接受 GET");
});

Deno.test("publish 参数校验:非法 JSON / mode / nodes 返回 400（有存储时）", async () => {
  if (!Deno.env.get("DATABASE_URL")) return; // 无存储时会先返回 503（见无存储测试）
  const badJson = await request("/pools/paid-primary/publish", { method: "POST", headers: { ...AUTH, "content-type": "application/json" }, body: "{" });
  eq(badJson.status, 400, "非法 JSON 应 400");

  const badMode = await request("/pools/paid-primary/publish", {
    method: "POST", headers: { ...AUTH, "content-type": "application/json" },
    body: JSON.stringify({ mode: "merge", nodes: [] }),
  });
  eq(badMode.status, 400, "非法 mode 应 400");

  const badNodes = await request("/pools/paid-primary/publish", {
    method: "POST", headers: { ...AUTH, "content-type": "application/json" },
    body: JSON.stringify({ mode: "replace", nodes: {} }),
  });
  eq(badNodes.status, 400, "nodes 非数组应 400");
});

Deno.test("路径:未知 /pools 子路径返回 404", async () => {
  // /pools/{poolId} 自 Issue #41 起是 PATCH 接口,GET 改为 405(见下面 PATCH 测试),不再是 404。
  const extra = await request("/pools/paid-primary/nodes/extra", { headers: AUTH });
  eq(extra.status, 404, "多余层级应 404");
});

Deno.test("format:v0 只接受 json,其它格式 400", async () => {
  // format 校验在存储检查之前,所以不配 DATABASE_URL 也能测。
  const res = await request("/pools/paid-primary/nodes?format=uris", { headers: AUTH });
  eq(res.status, 400, "非 json 格式应 400");
  const body = await res.json();
  eq(body.error.includes("format=json"), true, "错误信息应说明支持的是 json");
});

Deno.test("未配置 DATABASE_URL:列表/节点/publish 都明确 503,而不是假装成功", async () => {
  if (Deno.env.get("DATABASE_URL")) return; // 这条测试面向未配置;有库时另外做真实路径测试。
  const list = await request("/pools", { headers: AUTH });
  eq(list.status, 503, "无存储时应 503");
  const nodes = await request("/pools/paid-primary/nodes?format=json", { headers: AUTH });
  eq(nodes.status, 503, "无存储时应 503");
  const publish = await request("/pools/paid-primary/publish", {
    method: "POST",
    headers: { ...AUTH, "content-type": "application/json" },
    body: JSON.stringify({ mode: "replace", nodes: [] }),
  });
    eq(publish.status, 503, "无存储时 publish 应 503");
});

Deno.test("字段白名单:池/节点视图包含管理所需字段且不夹带 secrets", () => {
  const p = toPoolView(pool);
  eq(p.id, "paid-primary", "池 id");
  eq(p.nodeCount, 2, "节点数透传");
  eq(p.subscribeEnabled, true, "订阅开关");
  eq(p.filterInclude, ["*example.com*"], "过滤规则可读");
  eq(Object.keys(p).includes("pushKey"), false, "不能有 pushKey 字段");

  const n = toNodeView(node);
  eq(n.uriHash, node.uriHash, "uriHash 透传");
  eq(n.enabled, true, "停用状态可见");
  eq(n.batchTag, "batch-1", "批次标签可见");
  eq(n.meta, { region: "us" }, "meta 透传");
});

// ========== Issue #41: PATCH /pools/{poolId}(规格 POOL_MVP_SPEC 4.2) ==========

function memoryHandler(enabled = true) {
  const backend = new MemoryBackend(["paid-primary", "free-published"]);
  const store = createPoolStore(backend);
  const handle = createPoolsHandler({ store, enabled });
  const call = (path: string, init: RequestInit = {}) =>
    handle(new Request(`http://localhost${path}`, init), new URL(`http://localhost${path}`));
  const patch = (path: string, body: unknown, headers: Record<string, string> = AUTH) =>
    call(path, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { backend, call, patch };
}

Deno.test("PATCH 鉴权:缺少/错误 Bearer 是 401,且不写库", async () => {
  const { backend, patch } = memoryHandler();
  for (const headers of [{}, { authorization: "Bearer wrong" }] as Record<string, string>[]) {
    const res = await patch("/pools/paid-primary", { filterExclude: ["x"] }, headers);
    eq(res.status, 401, `应拒绝 ${JSON.stringify(headers)}`);
    await res.body?.cancel();
  }
  eq(backend.writes, [], "401 不能写库");
});

Deno.test("PATCH 方法:/pools/{poolId} 只允许 PATCH,其它 405 且带 Allow", async () => {
  const { call } = memoryHandler();
  for (const method of ["GET", "POST", "PUT", "DELETE"]) {
    const res = await call("/pools/paid-primary", { method, headers: AUTH });
    eq(res.status, 405, `${method} 应 405`);
    eq(res.headers.get("allow"), "PATCH", "Allow 头");
    await res.body?.cancel();
  }
  // 全局 handlePools(无 DB)上 GET 也是 405,而不是 503/404。
  const res = await request("/pools/paid-primary", { headers: AUTH });
  eq(res.status, 405, "GET /pools/{poolId} 应 405");
  await res.body?.cancel();
});

Deno.test("PATCH 400:非法 JSON / 非对象 / 空 / 多余字段 / 非数组 / 非字符串 / 超限,且不写库", async () => {
  const { backend, patch } = memoryHandler();
  const long = "a".repeat(MAX_FILTER_RULE_LENGTH + 1);
  const tooMany = Array.from({ length: MAX_FILTER_RULES + 1 }, (_, i) => `rule-${i}`);
  const cases: [string, unknown][] = [
    ["非法 JSON", "{"],
    ["数组请求体", []],
    ["null 请求体", null],
    ["两个字段都没给", {}],
    ["多余字段", { filterExclude: [], name: "x" }],
    ["改别的字段", { priority: 1 }],
    ["filterInclude 是字符串", { filterInclude: "abc" }],
    ["filterExclude 是 null", { filterExclude: null }],
    ["filterExclude 是对象", { filterExclude: { a: 1 } }],
    ["元素是数字", { filterInclude: ["ok", 1] }],
    ["元素是 null", { filterExclude: [null] }],
    ["单条超长", { filterInclude: [long] }],
    ["条数超限", { filterExclude: tooMany }],
  ];
  for (const [label, body] of cases) {
    const res = await patch("/pools/paid-primary", body);
    eq(res.status, 400, `${label} 应 400`);
    const j = await res.json();
    eq(typeof j.error, "string", `${label} 应有 error 说明`);
  }
  eq(backend.writes, [], "400 不能写库");
  eq(backend.pools.get("paid-primary")?.filterExclude, [], "规则未变");
});

Deno.test("PATCH 上限边界:恰好 100 条、单条恰好 200 字符可以写入;空白条目不计数", async () => {
  const { patch } = memoryHandler();
  const exact = Array.from({ length: MAX_FILTER_RULES }, (_, i) => `r${i}`);
  const res = await patch("/pools/paid-primary", {
    filterInclude: [...exact, "   ", ""],
    filterExclude: ["  " + "b".repeat(MAX_FILTER_RULE_LENGTH) + "  "],
  });
  eq(res.status, 200, "边界值应 200");
  const j = await res.json();
  eq(j.pool.filterInclude.length, MAX_FILTER_RULES, "空白条目被丢掉,不占名额");
  eq(j.pool.filterExclude, ["b".repeat(MAX_FILTER_RULE_LENGTH)], "trim 后长度按 200 算");
});

Deno.test("PATCH 404:池不存在;400:poolId 非法 URL 编码", async () => {
  const { backend, patch } = memoryHandler();
  const missing = await patch("/pools/no-such-pool", { filterExclude: ["x"] });
  eq(missing.status, 404, "不存在的池应 404");
  await missing.body?.cancel();
  eq(backend.pools.has("no-such-pool"), false, "不能顺手建池");

  const bad = await patch("/pools/%E0%A4%A", { filterExclude: ["x"] });
  eq(bad.status, 400, "非法编码应 400");
  await bad.body?.cancel();
});

Deno.test("PATCH 503:没有存储后端(注入 + 全局 handlePools)", async () => {
  const { patch } = memoryHandler(false);
  const res = await patch("/pools/paid-primary", { filterExclude: ["x"] });
  eq(res.status, 503, "注入 enabled=false 应 503");
  await res.body?.cancel();

  if (!Deno.env.get("DATABASE_URL")) {
    const g = await request("/pools/paid-primary", {
      method: "PATCH",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ filterExclude: ["x"] }),
    });
    eq(g.status, 503, "全局 handlePools 无 DB 应 503");
    await g.body?.cancel();
  }
});

Deno.test("PATCH 成功:返回池摘要,GET /pools 读回新规则;只改给出的字段,不动节点和别的池", async () => {
  const { backend, call, patch } = memoryHandler();
  backend.pools.set("paid-primary", {
    ...backend.pools.get("paid-primary")!,
    filterInclude: ["keep-me"],
    filterExclude: ["old"],
  });
  backend.nodes.set("paid-primary", new Map([["h1", { ...node, uriHash: "h1" }]]));

  const res = await patch("/pools/paid-primary", { filterExclude: ["  example-exclude  ", "", "ss://*"] });
  eq(res.status, 200, "PATCH 应 200");
  const j = await res.json();
  eq(j.ok, true, "ok");
  eq(Object.keys(j.pool), Object.keys(toPoolView(pool)), "返回字段同 toPoolView");
  eq(j.pool.id, "paid-primary", "pool.id");
  eq(j.pool.filterExclude, ["example-exclude", "ss://*"], "exclude 规范化后整体替换");
  eq(j.pool.filterInclude, ["keep-me"], "没给的 include 保持原值");

  const list = await call("/pools", { headers: AUTH });
  eq(list.status, 200, "GET /pools 应 200");
  const lj = await list.json();
  const got = lj.pools.find((p: { id: string }) => p.id === "paid-primary");
  eq(got.filterExclude, ["example-exclude", "ss://*"], "GET /pools 读回新 exclude");
  eq(got.filterInclude, ["keep-me"], "GET /pools 读回原 include");
  const other = lj.pools.find((p: { id: string }) => p.id === "free-published");
  eq([other.filterInclude, other.filterExclude], [[], []], "别的池不受影响");

  eq(backend.nodes.get("paid-primary")?.size, 1, "已有节点不被重写/删除");
  eq(backend.writes, ["filters:paid-primary"], "只写了目标池的过滤规则");

  // 传 [] 清空 = 关闭该侧过滤
  const clear = await patch("/pools/paid-primary", { filterInclude: [], filterExclude: [] });
  eq(clear.status, 200, "清空应 200");
  const cj = await clear.json();
  eq([cj.pool.filterInclude, cj.pool.filterExclude], [[], []], "两侧都清空");
});
