// routes/free_checks_test.ts — /free/pool?format=json 与 /free/status 的实测字段(注入假依赖,不连 Neon)。
// 跑: PUSH_KEY=t deno test -A --unstable-kv routes/free_checks_test.ts
import { type FreePoolDeps, type FreeStatusDeps, handleFreePool, handleFreeStatus } from "./free.ts";
import { assessHarvest } from "../free/health.ts";
import type { PoolRow } from "../free/store.ts";
import type { CheckRow } from "../free/checks.ts";

Deno.env.set("PUSH_KEY", "test-key");
const AUTH = { authorization: "Bearer test-key" };

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

const A = "a".repeat(64);
const B = "b".repeat(64);
const node = (uriHash: string, name: string): PoolRow => ({
  uriHash,
  uri: `vless://00000000-0000-0000-0000-000000000000@example.invalid:443#${name}`,
  proto: "vless",
  name,
  server: "example.invalid",
  port: 443,
  endpointId: `ep-${name}`,
  credId: `cred-${name}`,
  sourceId: "fake-src",
  firstSeen: "2026-12-01T00:00:00.000Z",
  lastSeen: "2026-12-09T00:00:00.000Z",
  seenCount: 4,
});

function poolDeps(rows: PoolRow[], checks: CheckRow[]) {
  const asked: string[][] = [];
  const deps: FreePoolDeps = {
    enabled: true,
    getPool: () => Promise.resolve(rows),
    checkRowsFor: (h) => {
      asked.push([...h]);
      return Promise.resolve(checks);
    },
  };
  return { deps, asked };
}
const poolReq = (q: string) => {
  const u = `http://x/free/pool${q}`;
  return [new Request(u, { headers: AUTH }), new URL(u)] as const;
};

Deno.test("/free/pool?format=json:每个节点多 4 个实测字段,原字段不变,没测过为 null/0", async () => {
  const rows = [node(A, "a"), node(B, "b")];
  const { deps, asked } = poolDeps(rows, [
    { uriHash: A, round: 2, ok: true, latencyMs: 240 },
    { uriHash: A, round: 1, ok: false, latencyMs: null },
  ]);
  const res = await handleFreePool(...poolReq("?format=json"), deps);
  eq(res.status, 200, "status");
  const body = await res.json();
  eq(asked, [[A, B]], "按池子里的 uriHash 去取实测行");
  eq(body.count, 2, "count");
  eq(body.nodes[0], { ...rows[0], lastOk: true, lastLatencyMs: 240, okRounds: 1, checkedRounds: 2 }, "A");
  eq(body.nodes[1], { ...rows[1], lastOk: null, lastLatencyMs: null, okRounds: 0, checkedRounds: 0 }, "B");
});

Deno.test("/free/pool 默认 uris 格式不变,也不去查实测行", async () => {
  const rows = [node(A, "a")];
  const { deps, asked } = poolDeps(rows, []);
  const res = await handleFreePool(...poolReq(""), deps);
  eq(await res.text(), rows[0].uri + "\n", "text");
  eq(asked.length, 0, "不查 free_check");
});

Deno.test("/free/pool:注入 enabled=false → 503;没带 key → 401", async () => {
  const { deps } = poolDeps([], []);
  eq((await handleFreePool(...poolReq("?format=json"), { ...deps, enabled: false })).status, 503, "503");
  const u = "http://x/free/pool?format=json";
  eq((await handleFreePool(new Request(u), new URL(u), deps)).status, 401, "401");
});

const NOW = new Date("2026-12-09T12:00:00Z");
function statusDeps(summary: Awaited<ReturnType<FreeStatusDeps["checkSummary"]>>): FreeStatusDeps {
  return {
    enabled: true,
    poolStats: () => Promise.resolve({ total: 2, creds: 2, byProto: [{ proto: "vless", n: 2 }], bySource: [], recent: [] }),
    harvestHealth: () =>
      Promise.resolve(assessHarvest([{ ts: "2026-12-09T11:00:00Z", source: "s", ok: true, parsed: 2, kept: 2, err: "" }], ["s"], NOW)),
    checkSummary: () => Promise.resolve(summary),
  };
}

Deno.test("/free/status:多出 checks,harvest/pool/at 仍在,不含 ://", async () => {
  const res = await handleFreeStatus(
    new Request("http://x/free/status", { headers: AUTH }),
    statusDeps({
      latestRound: 3,
      rounds: [
        { round: 3, ts: "12-09 11:20", total: 8, ok: 2, medianMs: 310 },
        { round: 2, ts: "12-09 05:20", total: 0, ok: 0, medianMs: null },
      ],
    }),
  );
  eq(res.status, 200, "status");
  const text = await res.text();
  eq(text.includes("://"), false, "不含 ://");
  const body = JSON.parse(text);
  eq(Object.keys(body), ["harvest", "pool", "checks", "at"], "顶层字段");
  eq(body.pool.total, 2, "pool.total");
  eq(body.checks, {
    keepRounds: 7,
    latestRound: 3,
    rounds: [
      { round: 3, ts: "12-09 11:20", total: 8, ok: 2, passRate: 0.25, medianMs: 310 },
      { round: 2, ts: "12-09 05:20", total: 0, ok: 0, passRate: null, medianMs: null },
    ],
  }, "checks");
});

Deno.test("/free/status:一轮实测都没有 → checks 为空结构", async () => {
  const res = await handleFreeStatus(new Request("http://x/free/status", { headers: AUTH }), statusDeps({ rounds: [], latestRound: 0 }));
  eq((await res.json()).checks, { keepRounds: 7, latestRound: 0, rounds: [] }, "checks");
});
