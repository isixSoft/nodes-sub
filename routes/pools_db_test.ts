// routes/pools_db_test.ts — /pools API 的 Neon 集成测试（真实 DB）
//
// 前置：
//   $env:DATABASE_URL="postgres://<test-branch>"
//   $env:PUSH_KEY="test-key"
//   $env:ALLOW_DB_TESTS="1"
//   deno task migrate:pools
//   deno test -A --unstable-kv routes/pools_db_test.ts
//
// 只使用 it- 前缀临时池，finally 仅清理自己的 poolId。

import { neon } from "jsr:@neon/serverless";
import { handlePools } from "./pools.ts";
import { initPools } from "../pools.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

const DATABASE_URL = Deno.env.get("DATABASE_URL") ?? "";
const ALLOW_DB_TESTS = Deno.env.get("ALLOW_DB_TESTS") === "1";
const ENABLED = !!DATABASE_URL && ALLOW_DB_TESTS;
const AUTH = { authorization: `Bearer ${Deno.env.get("PUSH_KEY") || "test-key"}` };
// deno-lint-ignore no-explicit-any
const sql: any = ENABLED ? neon(DATABASE_URL) : null;

function skipReason(): string | null {
  if (!DATABASE_URL) return "跳过：未设置 DATABASE_URL（请使用 Neon 测试分支）";
  if (!ALLOW_DB_TESTS) return "跳过：未设置 ALLOW_DB_TESTS=1（防止误连生产库）";
  return null;
}
function testPoolId(prefix = "it-api"): string {
  return `${prefix}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
}
async function createTempPool(poolId: string) {
  assert(poolId.startsWith("it-"), "测试池必须使用 it- 前缀");
  await sql`
    INSERT INTO pools (id, name, kind, role, priority, enabled, subscribe_enabled, publish_mode, filter_include, filter_exclude)
    VALUES (${poolId}, ${"IT " + poolId}, 'custom', 'internal', 9999, true, false, 'manual', '[]'::jsonb, '[]'::jsonb)
    ON CONFLICT (id) DO NOTHING`;
}
async function cleanupPool(poolId: string) {
  if (!sql || !poolId.startsWith("it-")) return;
  await sql`DELETE FROM pool_nodes WHERE pool_id = ${poolId}`;
  await sql`DELETE FROM pools WHERE id = ${poolId}`;
}
function req(path: string, init: RequestInit = {}) {
  return handlePools(new Request(`http://localhost${path}`, init), new URL(`http://localhost${path}`));
}

Deno.test({
  name: "DB集成 API: publish/list/nodes 按 poolId 隔离",
  ignore: !ENABLED,
  async fn(t) {
  if (!ENABLED) { console.log(skipReason()); return; }
  if (!Deno.env.get("PUSH_KEY")) Deno.env.set("PUSH_KEY", "test-key");
  await initPools();
  const poolA = testPoolId("it-api-a");
  const poolB = testPoolId("it-api-b");
  await createTempPool(poolA);
  await createTempPool(poolB);

  try {
    await t.step("POST publish replace", async () => {
      const res = await req(`/pools/${encodeURIComponent(poolA)}/publish`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({
          mode: "replace",
          batchTag: "batch-it",
          nodes: [
            { uri: "vless://a@example.com:443#n1", name: "n1", protocol: "vless" },
            { uri: "vless://a@example.com:443#n1-dup", name: "n1dup", protocol: "vless" }, // 去重
            { uri: "ss://YWVzLTI1Ni1nY206cEBleGFtcGxlLmNvbTo4MDAw#n2", name: "n2" },
          ],
        }),
      });
      eq(res.status, 200, "publish 应 200");
      const body = await res.json();
      eq(body.ok, true, "ok");
      eq(body.poolId, poolA, "poolId");
      eq(body.mode, "replace", "mode");
      eq(body.received, 3, "received");
      eq(body.published, 2, "published");
      eq(body.deduped, 1, "deduped");
    });

    await t.step("GET pools 包含目标池且无 secrets", async () => {
      const res = await req("/pools", { headers: AUTH });
      eq(res.status, 200, "list 应 200");
      const body = await res.json();
      const found = body.pools.find((p: { id: string }) => p.id === poolA);
      assert(found, "应包含 poolA");
      eq(found.nodeCount, 2, "nodeCount");
      eq(found.subscribeEnabled, false, "subscribeEnabled");
      const text = JSON.stringify(body);
      assert(!text.includes("pushKey") && !text.includes("DATABASE_URL"), "不应泄露 secrets");
    });

    await t.step("GET nodes 返回目标池节点", async () => {
      const res = await req(`/pools/${encodeURIComponent(poolA)}/nodes?format=json`, { headers: AUTH });
      eq(res.status, 200, "nodes 应 200");
      const body = await res.json();
      eq(body.pool.id, poolA, "pool.id");
      eq(body.count, 2, "count");
      eq(body.nodes.length, 2, "nodes length");
      assert(body.nodes.every((n: { uriHash: string }) => typeof n.uriHash === "string" && n.uriHash.length === 64), "uriHash");
    });

    await t.step("隔离：poolB 仍为空", async () => {
      const res = await req(`/pools/${encodeURIComponent(poolB)}/nodes?format=json`, { headers: AUTH });
      eq(res.status, 200, "nodes 应 200");
      const body = await res.json();
      eq(body.count, 0, "B 应为空");
    });

    await t.step("PATCH 过滤规则:只改给出的字段,GET /pools 读回,节点不动(Issue #41)", async () => {
      const res = await req(`/pools/${encodeURIComponent(poolA)}`, {
        method: "PATCH",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ filterExclude: [" example-exclude ", ""] }),
      });
      eq(res.status, 200, "PATCH 应 200");
      const body = await res.json();
      eq(body.pool.filterExclude, ["example-exclude"], "exclude 规范化");
      eq(body.pool.filterInclude, [], "include 保持原值");
      eq(body.pool.nodeCount, 2, "节点不被重写");

      const list = await req("/pools", { headers: AUTH });
      const found = (await list.json()).pools.find((p: { id: string }) => p.id === poolA);
      eq(found.filterExclude, ["example-exclude"], "GET /pools 读回");
      const other = (await (await req("/pools", { headers: AUTH })).json()).pools
        .find((p: { id: string }) => p.id === poolB);
      eq(other.filterExclude, [], "poolB 不受影响");

      const missing = await req(`/pools/${encodeURIComponent(testPoolId("it-missing"))}`, {
        method: "PATCH",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ filterExclude: ["x"] }),
      });
      eq(missing.status, 404, "不存在池 PATCH 404");
      await missing.body?.cancel();
    });

    await t.step("错误路径", async () => {
      const badAuth = await req(`/pools/${poolA}/publish`, { method: "POST", headers: { authorization: "Bearer wrong" }, body: "{}" });
      eq(badAuth.status, 401, "错误 key 401");
      const missing = await req(`/pools/${encodeURIComponent(testPoolId("it-missing"))}/publish`, {
        method: "POST", headers: { ...AUTH, "content-type": "application/json" }, body: JSON.stringify({ mode: "replace", nodes: [] }),
      });
      eq(missing.status, 404, "不存在池 404");
      const badMode = await req(`/pools/${encodeURIComponent(poolA)}/publish`, {
        method: "POST", headers: { ...AUTH, "content-type": "application/json" }, body: JSON.stringify({ mode: "merge", nodes: [] }),
      });
      eq(badMode.status, 400, "bad mode 400");
    });
  } finally {
    await cleanupPool(poolA);
    await cleanupPool(poolB);
  }
  },
});
