// routes/pools_test.ts — P-004 的只读 API 行为(不连 Neon)。
// 跑: deno test -A routes/pools_test.ts
//
// 覆盖:鉴权 401、方法 405、路径 404、format 限制 400、未配置 DB 时 503,
// 以及响应字段白名单(不带密钥)。真实数据路径由 pool_store_test.ts 覆盖。

import { handlePools, toNodeView, toPoolView } from "./pools.ts";
import type { PoolNode, PoolRecord } from "../pool_store.ts";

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
  const res = await request("/pools/paid-primary", { headers: AUTH });
  eq(res.status, 404, "缺 /nodes 应 404");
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
