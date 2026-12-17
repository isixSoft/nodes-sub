// free/store_checks_db_test.ts — checkRowsFor 的 SQL(真实 Neon,owner 跑)。
//
// 前置(PowerShell,只用 Neon **测试分支**):
//   $env:DATABASE_URL="postgres://<test-branch>"
//   $env:PUSH_KEY="test-key"
//   $env:ALLOW_DB_TESTS="1"
//   deno test -A --unstable-kv free/store_checks_db_test.ts
//
// 只写一个随机 uri_hash 的假节点(server = example.invalid)和它的 free_check 行,finally 删掉节点
// (free_check 外键 ON DELETE CASCADE 跟着删)。

import { neon } from "jsr:@neon/serverless";
import { checkRowsFor, hashUri } from "./store.ts";
import { aggregateChecks } from "./checks.ts";

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

const DATABASE_URL = Deno.env.get("DATABASE_URL") ?? "";
const ENABLED = !!DATABASE_URL && Deno.env.get("ALLOW_DB_TESTS") === "1";
// deno-lint-ignore no-explicit-any
const sql: any = ENABLED ? neon(DATABASE_URL) : null;

Deno.test({
  name: "DB集成 free_check:checkRowsFor 取回某节点的全部保留轮次,聚合结果正确",
  ignore: !ENABLED,
  async fn() {
    const uri = `vless://00000000-0000-0000-0000-000000000000@example.invalid:443#it-${crypto.randomUUID()}`;
    const h = await hashUri(uri);
    await checkRowsFor([h]); // 触发 ensureTables
    try {
      await sql`INSERT INTO free_node (uri_hash, uri, proto, server, port, endpoint_id, cred_id, source_id)
                VALUES (${h}, ${uri}, 'vless', 'example.invalid', 443, 'it-ep', 'it-cred', 'it-src')`;
      // 轮号用很大的负数段,避开真实轮号,也不会被 saveChecks 的 max(round)+1 选中
      await sql`INSERT INTO free_check (uri_hash, round, ok, latency_ms) VALUES
                (${h}, -1000003, true, 240), (${h}, -1000005, false, NULL), (${h}, -1000004, true, NULL)`;
      const rows = await checkRowsFor([h, "f".repeat(64)]);
      eq(rows.length, 3, "行数");
      eq(aggregateChecks(rows).get(h), { lastOk: true, lastLatencyMs: 240, okRounds: 2, checkedRounds: 3 }, "聚合");
    } finally {
      await sql`DELETE FROM free_node WHERE uri_hash = ${h}`;
    }
  },
});
