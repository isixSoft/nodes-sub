// pool_store_db_test.ts — Neon 集成测试（真实 DB）
//
// 运行前置（必须使用测试库，不要用生产库）:
//   $env:DATABASE_URL="postgres://<test-branch>"
//   $env:PUSH_KEY="test-key"
//   $env:ALLOW_DB_TESTS="1"
//   deno task migrate:pools
//   deno test -A --unstable-kv pool_store_db_test.ts
//
// 安全约束:
// - 无 DATABASE_URL 或无 ALLOW_DB_TESTS=1 时自动跳过
// - 只使用 it- 前缀的临时 poolId；不写 paid-primary/free-published/free-candidate
// - finally 只清理自己的 poolId

import { neon } from "jsr:@neon/serverless";
import { initPools } from "./pools.ts";
import {
  appendPoolNodes,
  listPoolNodes,
  replacePoolNodes,
  PoolStoreError,
} from "./pool_store.ts";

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
// deno-lint-ignore no-explicit-any
const sql: any = ENABLED ? neon(DATABASE_URL) : null;

function skipReason(): string | null {
  if (!DATABASE_URL) return "跳过：未设置 DATABASE_URL（请使用 Neon 测试分支）";
  if (!ALLOW_DB_TESTS) return "跳过：未设置 ALLOW_DB_TESTS=1（防止误连生产库）";
  return null;
}

function testPoolId(prefix = "it-store"): string {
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

Deno.test({
  name: "DB集成: replace/append 按 poolId 隔离且去重",
  ignore: !ENABLED,
  async fn(t) {
  if (!ENABLED) { console.log(skipReason()); return; }

  const init = await initPools();
  assert(init.ok, `initPools 失败: ${init.msg}`);

  const poolA = testPoolId("it-store-a");
  const poolB = testPoolId("it-store-b");
  await createTempPool(poolA);
  await createTempPool(poolB);

  try {
    await t.step("replace 只写目标池", async () => {
      const r = await replacePoolNodes(poolA, [
        { uri: "vless://uuid@example.com:443?type=tcp#A1", name: "a1" },
        { uri: "ss://YWVzLTI1Ni1nY206cGFzc0BleGFtcGxlLmNvbTo4Mzg4#A2", name: "a2" },
      ], { source: "itest", batchTag: "batch-a" });
      eq(r.poolId, poolA, "poolId");
      eq(r.mode, "replace", "mode");
      eq(r.received, 2, "received");
      eq(r.published, 2, "published");
      const nodesA = await listPoolNodes(poolA, { enabledOnly: false });
      const nodesB = await listPoolNodes(poolB, { enabledOnly: false });
      eq(nodesA.length, 2, "A 应有2条");
      eq(nodesB.length, 0, "B 不应被影响");
      eq(nodesA[0].batchTag, "batch-a", "batchTag");
    });

    await t.step("append 去重且不影响其他池", async () => {
      const r = await appendPoolNodes(poolA, [
        { uri: "vless://uuid@example.com:443?type=tcp#A1-dup", name: "dup" }, // 同URI(去fragment)命中已存在行 => upsert（不计入 deduped，计入 published）
        { uri: "trojan://pass@example.com:443#A3", name: "a3" },
        { uri: "trojan://pass@example.com:443#A3-dup", name: "a3dup" }, // 请求内重复 => deduped
      ], { source: "itest", batchTag: "batch-a2" });
      eq(r.received, 3, "received");
      eq(r.deduped, 1, "请求内重复应计入 deduped");
      eq(r.published, 2, "去重后应发布2行（1个upsert + 1个新增）");
      const nodesA = await listPoolNodes(poolA, { enabledOnly: false });
      eq(nodesA.length, 3, "A1(upsert)+A2(保留)+A3(新增)=3条");
      const names = nodesA.map((n) => n.name).sort();
      assert(names.includes("a2"), "原有 a2 应保留");
      assert(names.includes("a3"), "应包含新增 a3");
      assert(names.includes("dup"), "A1 命中后应按 upsert 更新");
      const nodesB = await listPoolNodes(poolB, { enabledOnly: false });
      eq(nodesB.length, 0, "B 仍不受影响");
    });

    await t.step("不同池可写同一 URI（隔离）", async () => {
      const same = { uri: "vless://same@example.com:443#same", name: "same" };
      await replacePoolNodes(poolA, [same], { source: "itest" });
      await replacePoolNodes(poolB, [same], { source: "itest" });
      const a = await listPoolNodes(poolA, { enabledOnly: false });
      const b = await listPoolNodes(poolB, { enabledOnly: false });
      eq(a.length, 1, "A 有1条");
      eq(b.length, 1, "B 有1条");
      eq(a[0].uriHash, b[0].uriHash, "同URI hash相同");
      eq(a[0].poolId, poolA, "A poolId");
      eq(b[0].poolId, poolB, "B poolId");
    });

    await t.step("replace 清空仅目标池", async () => {
      await replacePoolNodes(poolA, [], { source: "itest" });
      eq((await listPoolNodes(poolA, { enabledOnly: false })).length, 0, "A 被清空");
      eq((await listPoolNodes(poolB, { enabledOnly: false })).length, 1, "B 保留");
    });
  } finally {
    await cleanupPool(poolA);
    await cleanupPool(poolB);
  }
  },
});

Deno.test({
  name: "DB集成: 未知池写入返回 pool_not_found（不误建池）",
  ignore: !ENABLED,
  async fn() {
  if (!ENABLED) { console.log(skipReason()); return; }
  await initPools();
  const missing = testPoolId("it-missing");
  try {
    await replacePoolNodes(missing, [{ uri: "vless://x@example.com:443#x" }]);
    throw new Error("应抛错");
  } catch (e) {
    assert(e instanceof PoolStoreError, "应为 PoolStoreError");
    eq((e as PoolStoreError).code, "pool_not_found", "错误码");
  } finally {
    await cleanupPool(missing); // 防御性清理（理论上不应创建）
  }
  },
});
