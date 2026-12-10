// pool_store_memory.ts — 仅测试用的内存版 PoolStoreBackend。
//
// pool_store_test.ts 和 routes/pools_test.ts 共用,不被任何运行时代码导入。
// 每个池一个独立的 Map,模拟 pool_nodes 的复合主键 (pool_id, uri_hash);
// 行为要与 pool_store.ts 里的 Neon 实现保持一致(SQL 只在 pool_store.ts)。

import type {
  PoolNode,
  PoolRecord,
  PoolStoreBackend,
  PreparedPoolNode,
  ResolvedPoolNodeListOptions,
} from "./pool_store.ts";
import type { PoolFilterPatch } from "./pool_filter.ts";

export function seedPool(id: string, priority: number): PoolRecord {
  return {
    id,
    name: id,
    kind: id.startsWith("free") ? "free" : "paid",
    role: id.includes("candidate") ? "candidate" : "primary",
    priority,
    enabled: true,
    subscribeEnabled: true,
    publishMode: "manual",
    filterInclude: [],
    filterExclude: [],
    nodeCount: 0,
    updatedAt: "2026-12-07T00:00:00.000Z",
  };
}

/** 内存后端:每个池一个独立的 Map,模拟 pool_nodes 的复合主键 (pool_id, uri_hash)。 */
export class MemoryBackend implements PoolStoreBackend {
  readonly enabled = true;
  readonly pools = new Map<string, PoolRecord>();
  readonly nodes = new Map<string, Map<string, PoolNode>>();
  readonly writes: string[] = [];

  constructor(ids: string[]) {
    for (const id of ids) this.pools.set(id, seedPool(id, 10));
  }

  listPools(): Promise<PoolRecord[]> {
    return Promise.resolve(
      [...this.pools.values()].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id)),
    );
  }

  getPool(poolId: string): Promise<PoolRecord | null> {
    return Promise.resolve(this.pools.get(poolId) ?? null);
  }

  listPoolNodes(poolId: string, opts: ResolvedPoolNodeListOptions): Promise<PoolNode[]> {
    const all = [...(this.nodes.get(poolId)?.values() ?? [])]
      .filter((n) => !opts.enabledOnly || n.enabled)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.uriHash.localeCompare(b.uriHash));
    const start = opts.offset;
    const end = opts.limit == null ? undefined : start + opts.limit;
    return Promise.resolve(all.slice(start, end).map((n) => ({ ...n, meta: { ...n.meta } })));
  }

  countPoolNodes(poolId: string, opts: { enabledOnly: boolean }): Promise<number> {
    return Promise.resolve(
      [...(this.nodes.get(poolId)?.values() ?? [])].filter((n) => !opts.enabledOnly || n.enabled)
        .length,
    );
  }

  maxPoolNodeSortOrder(poolId: string): Promise<number> {
    const all = [...(this.nodes.get(poolId)?.values() ?? [])];
    return Promise.resolve(all.length ? Math.max(...all.map((n) => n.sortOrder)) : -1);
  }

  replacePoolNodes(poolId: string, rows: readonly PreparedPoolNode[]): Promise<void> {
    this.writes.push(`replace:${poolId}`);
    const next = new Map<string, PoolNode>();
    for (const r of rows) {
      next.set(r.uriHash, {
        ...r,
        updatedAt: "2026-12-07T00:00:00.000Z",
      });
    }
    this.nodes.set(poolId, next);
    return Promise.resolve();
  }

  appendPoolNodes(poolId: string, rows: readonly PreparedPoolNode[]): Promise<void> {
    this.writes.push(`append:${poolId}`);
    const cur = this.nodes.get(poolId) ?? new Map<string, PoolNode>();
    for (const r of rows) {
      const old = cur.get(r.uriHash);
      cur.set(r.uriHash, {
        ...r,
        // append 更新已有行时保留原顺序,与 SQL 的 ON CONFLICT 行为一致。
        sortOrder: old ? old.sortOrder : r.sortOrder,
        updatedAt: "2026-12-07T00:00:00.000Z",
      });
    }
    this.nodes.set(poolId, cur);
    return Promise.resolve();
  }

  updatePoolFilters(poolId: string, patch: PoolFilterPatch): Promise<boolean> {
    this.writes.push(`filters:${poolId}`);
    const cur = this.pools.get(poolId);
    if (!cur) return Promise.resolve(false);
    this.pools.set(poolId, {
      ...cur,
      filterInclude: patch.filterInclude ? [...patch.filterInclude] : cur.filterInclude,
      filterExclude: patch.filterExclude ? [...patch.filterExclude] : cur.filterExclude,
      updatedAt: "2026-12-09T00:00:00.000Z",
    });
    return Promise.resolve(true);
  }
}
