// free/checks.ts — 把 free_check(客户端实测结果)聚合成对外字段。纯函数,不连库。
// 字段定义见 docs/FREE_STATUS.md「客户端实测结果露出(Issue #61)」。

/** free_check 的一行(只取聚合要用的列)。 */
export interface CheckRow {
  uriHash: string;
  round: number;
  ok: boolean;
  latencyMs: number | null;
}

/** 每个节点露出的实测字段。 */
export interface NodeChecks {
  lastOk: boolean | null;
  lastLatencyMs: number | null;
  okRounds: number;
  checkedRounds: number;
}

export const NEVER_CHECKED: Readonly<NodeChecks> = Object.freeze({
  lastOk: null,
  lastLatencyMs: null,
  okRounds: 0,
  checkedRounds: 0,
});

/**
 * 按 uriHash 聚合。rows 顺序无所谓;同一节点同一轮出现多次(主键保证不会,但防一手)只算一次。
 * lastOk / lastLatencyMs 取该节点自己轮号最大的那一轮。
 */
export function aggregateChecks(rows: readonly CheckRow[]): Map<string, NodeChecks> {
  const byNode = new Map<string, Map<number, CheckRow>>();
  for (const r of rows) {
    let m = byNode.get(r.uriHash);
    if (!m) byNode.set(r.uriHash, m = new Map());
    if (!m.has(r.round)) m.set(r.round, r);
  }
  const out = new Map<string, NodeChecks>();
  for (const [h, m] of byNode) {
    let last: CheckRow | null = null;
    let okRounds = 0;
    for (const r of m.values()) {
      if (r.ok) okRounds++;
      if (!last || r.round > last.round) last = r;
    }
    out.set(h, {
      lastOk: last!.ok,
      lastLatencyMs: last!.ok && last!.latencyMs != null ? last!.latencyMs : null,
      okRounds,
      checkedRounds: m.size,
    });
  }
  return out;
}

/** 给每个节点挂上实测字段;没测过的用 NEVER_CHECKED。原字段原样保留。 */
export function attachChecks<T extends { uriHash: string }>(
  nodes: readonly T[],
  checks: ReadonlyMap<string, NodeChecks>,
): Array<T & NodeChecks> {
  return nodes.map((n) => ({ ...n, ...(checks.get(n.uriHash) ?? NEVER_CHECKED) }));
}

/** checkSummary() 的一轮(与 store.ts 的 CheckSummary["rounds"][number] 同形)。 */
export interface SummaryRound {
  round: number;
  ts: string;
  total: number;
  ok: number;
  medianMs: number | null;
}

export interface ChecksStatus {
  keepRounds: number;
  latestRound: number;
  rounds: Array<SummaryRound & { passRate: number | null }>;
}

/** /free/status 的 checks 字段。summary 为 null(没库)时给空结构。 */
export function checksStatus(
  summary: { rounds: readonly SummaryRound[]; latestRound: number } | null,
  keepRounds: number,
): ChecksStatus {
  const rounds = [...(summary?.rounds ?? [])]
    .sort((a, b) => b.round - a.round)
    .slice(0, keepRounds)
    .map((r) => ({
      round: r.round,
      ts: r.ts,
      total: r.total,
      ok: r.ok,
      passRate: r.total > 0 ? Math.round((r.ok / r.total) * 1000) / 1000 : null,
      medianMs: r.medianMs ?? null,
    }));
  return { keepRounds, latestRound: rounds[0]?.round ?? 0, rounds };
}
