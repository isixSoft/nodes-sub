// free/checks_test.ts — 实测结果聚合(纯函数)。跑: deno test free/checks_test.ts
import { aggregateChecks, attachChecks, type CheckRow, checksStatus, NEVER_CHECKED } from "./checks.ts";

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const row = (uriHash: string, round: number, ok: boolean, latencyMs: number | null = null): CheckRow => ({
  uriHash, round, ok, latencyMs,
});

Deno.test("aggregateChecks:last 取节点自己轮号最大的一轮,顺序无关", () => {
  const m = aggregateChecks([
    row(A, 3, true, 240),
    row(A, 1, false),
    row(A, 2, true, 500),
    row(B, 2, false),
    row(B, 1, true, 100),
  ]);
  eq(m.get(A), { lastOk: true, lastLatencyMs: 240, okRounds: 2, checkedRounds: 3 }, "A");
  eq(m.get(B), { lastOk: false, lastLatencyMs: null, okRounds: 1, checkedRounds: 2 }, "B:最近一轮没过 → 延迟 null");
  eq(m.has(C), false, "没出现的节点不在 map 里");
});

Deno.test("aggregateChecks:通过但没报延迟 → lastLatencyMs null;同轮重复只算一次", () => {
  const m = aggregateChecks([row(A, 5, true, null), row(A, 5, true, 99)]);
  eq(m.get(A), { lastOk: true, lastLatencyMs: null, okRounds: 1, checkedRounds: 1 }, "A");
});

Deno.test("aggregateChecks:失败行带了延迟也不露出", () => {
  const m = aggregateChecks([row(A, 1, false, 300)]);
  eq(m.get(A)?.lastLatencyMs, null, "lastLatencyMs");
});

Deno.test("attachChecks:原字段不变,没测过的是 null/0", () => {
  const nodes = [{ uriHash: A, uri: "vless://fake@example.invalid:443", seenCount: 3 }, { uriHash: C, uri: "x", seenCount: 1 }];
  const out = attachChecks(nodes, aggregateChecks([row(A, 1, true, 50)]));
  eq(out[0], { ...nodes[0], lastOk: true, lastLatencyMs: 50, okRounds: 1, checkedRounds: 1 }, "A");
  eq(out[1], { ...nodes[1], ...NEVER_CHECKED }, "C");
  eq(out[1].lastOk, null, "C.lastOk");
  eq(out[1].checkedRounds, 0, "C.checkedRounds");
});

Deno.test("checksStatus:passRate 3 位小数,新的在前,最多 keepRounds 轮", () => {
  const s = checksStatus({
    latestRound: 9,
    rounds: [
      { round: 8, ts: "12-09 05:00", total: 3, ok: 1, medianMs: 200 },
      { round: 9, ts: "12-09 11:00", total: 0, ok: 0, medianMs: null },
      { round: 7, ts: "12-08 23:00", total: 4, ok: 4, medianMs: 120 },
    ],
  }, 2);
  eq(s, {
    keepRounds: 2,
    latestRound: 9,
    rounds: [
      { round: 9, ts: "12-09 11:00", total: 0, ok: 0, passRate: null, medianMs: null },
      { round: 8, ts: "12-09 05:00", total: 3, ok: 1, passRate: 0.333, medianMs: 200 },
    ],
  }, "status");
});

Deno.test("checksStatus:没库 / 没有任何轮 → 空结构", () => {
  eq(checksStatus(null, 7), { keepRounds: 7, latestRound: 0, rounds: [] }, "null");
  eq(checksStatus({ rounds: [], latestRound: 0 }, 7), { keepRounds: 7, latestRound: 0, rounds: [] }, "empty");
});
