import { appendLog, getDevice, getNodes, getNodesUpdated, getServiceState, recordHit } from "../kv.ts";
import { maybeFlush } from "../db.ts";
import { NODE_CAP } from "../config.ts";
import { FORMATS, renderFormat } from "../formats.ts";
import { capNodeCount, stripDisabled } from "../protocol-filter.ts";
import { filterItemsByUrlRules, hasActiveUrlFilterRules } from "../pool_filter.ts";
import { hashUri, listPoolNodes, listPools, type PoolNode, type PoolRecord, poolStoreEnabled } from "../pool_store.ts";
import { legacyLinesToPoolInputs, legacyRawToLines, PAID_PRIMARY_POOL_ID } from "../push_pool.ts";

// P-007: merged subscription hard cap (spec 6.3). Smaller than NODE_CAP(100) by design.
export const SUBSCRIBE_MERGE_CAP = 99;

function encodeNodeLines(lines: string[]): string {
  if (lines.length === 0) return "";
  // Node URIs are ASCII/percent-encoded; btoa is safe and matches existing KV/push format.
  return btoa(lines.join("\n") + "\n");
}

async function readFallbackKvNodes(): Promise<string> {
  // Compatibility fallback: no pools/DB configured, or pool read unavailable.
  return capNodeCount(stripDisabled(await getNodes()), NODE_CAP);
}

export interface MergePoolSource {
  pool: Pick<PoolRecord, "id" | "priority" | "enabled" | "subscribeEnabled"> & {
    filterInclude?: readonly string[] | null;
    filterExclude?: readonly string[] | null;
  };
  nodes: readonly (Pick<PoolNode, "uri" | "uriHash"> & { updatedAt?: string })[];
}

/**
 * Pure merge used by /l subscription (spec 6).
 * - source pools must already be scoped by caller; this still enforces enabled+subscribeEnabled
 * - P-008: pools with active URL rules filter their nodes before merge/dedupe/cap
 *   (default off: no rules => exact previous behavior)
 * - sort: priority ASC, id ASC
 * - dedupe: uri_hash, primary/pool-order wins; dedupe within same pool too
 * - cap: first SUBSCRIBE_MERGE_CAP URIs after dedupe
 */
export function mergeSubscribeNodeUris(sources: readonly MergePoolSource[], cap = SUBSCRIBE_MERGE_CAP): string[] {
  const pools = [...sources]
    .filter((s) => s.pool.enabled && s.pool.subscribeEnabled)
    .sort((a, b) => a.pool.priority - b.pool.priority || a.pool.id.localeCompare(b.pool.id));

  const out: string[] = [];
  const seen = new Set<string>();
  for (const source of pools) {
    const nodes = hasActiveUrlFilterRules(source.pool)
      ? filterItemsByUrlRules(source.nodes, source.pool, (n) => n.uri ?? "").kept
      : source.nodes;
    for (const node of nodes) {
      const uri = (node.uri ?? "").trim();
      if (!uri) continue;
      // Dedupe key is uri_hash (primary wins). Missing hash is defensive fallback only.
      const key = node.uriHash || uri;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(uri);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

/**
 * Load subscribe-enabled pools (and their enabled nodes) from the pool store.
 * Returns null when pool merge is not active (no DATABASE_URL, or no eligible pools).
 */
async function loadSubscribePoolSources(): Promise<MergePoolSource[] | null> {
  if (!poolStoreEnabled) return null;
  const pools = (await listPools())
    .filter((p) => p.enabled && p.subscribeEnabled)
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  if (pools.length === 0) return null;

  const sources: MergePoolSource[] = [];
  for (const pool of pools) {
    const nodes = await listPoolNodes(pool.id, { enabledOnly: true });
    sources.push({ pool, nodes });
  }
  return sources;
}

/** KV 里的当前节点正文(base64 或明文,含 #OFF# 行)和它的保存时间(毫秒)。 */
export interface KvNodesSnapshot {
  content: string;
  updatedAt: number;
}

async function readKvNodesSnapshot(): Promise<KvNodesSnapshot> {
  return { content: await getNodes(), updatedAt: await getNodesUpdated() };
}

/** Injection seam for tests: where pool sources and legacy KV nodes come from. */
export interface SubscribeNodeDeps {
  loadPoolSources: () => Promise<MergePoolSource[] | null>;
  readKvNodes: () => Promise<string>;
  /** Issue #53:不给就不做 paid-primary 新鲜度检查(老测试保持原语义)。 */
  readKvSnapshot?: () => Promise<KvNodesSnapshot>;
}

const defaultSubscribeNodeDeps: SubscribeNodeDeps = {
  loadPoolSources: loadSubscribePoolSources,
  readKvNodes: readFallbackKvNodes,
  readKvSnapshot: readKvNodesSnapshot,
};

/**
 * paid-primary 最新节点时间比 KV 早超过这个值才算「落后」。
 * KV 时间来自 Deno 的 Date.now(),池时间来自 Neon 的 now(),两边时钟不同源,留一点余量。
 * 正常推送是先写 KV、再写池,池的时间总是更晚。
 */
export const PAID_STALE_TOLERANCE_MS = 5000;

function latestNodeTime(nodes: MergePoolSource["nodes"]): number {
  let max = 0;
  for (const n of nodes) {
    const t = n.updatedAt ? Date.parse(n.updatedAt) : NaN;
    if (Number.isFinite(t) && t > max) max = t;
  }
  return max;
}

/**
 * Issue #53:付费节点以 KV 为准,池只是它的镜像。
 * paid-primary 比 KV 旧(/push 镜像失败、池是空的、池被种了但没写进节点)时,
 * 用 KV 里未停用的节点代替 paid-primary 这一份,其它池照常合并。
 * 规则与 GET /push 的回退(push_pool.ts readLegacyPushSnapshotFromPool)一致。
 * KV 为空时不替换:不能用「没有」去覆盖池里已有的节点。
 */
export async function refreshStalePaidPrimary(
  sources: readonly MergePoolSource[],
  kv: KvNodesSnapshot,
): Promise<MergePoolSource[]> {
  const idx = sources.findIndex((s) => s.pool.id === PAID_PRIMARY_POOL_ID);
  if (idx < 0) return [...sources];
  const paid = sources[idx];
  if (latestNodeTime(paid.nodes) + PAID_STALE_TOLERANCE_MS >= kv.updatedAt) return [...sources];

  const inputs = legacyLinesToPoolInputs(legacyRawToLines(kv.content)).filter((n) => n.enabled !== false);
  if (inputs.length === 0) return [...sources];

  const nodes: MergePoolSource["nodes"][number][] = [];
  for (const n of inputs) {
    const uri = n.uri.trim();
    if (!uri) continue;
    nodes.push({ uri, uriHash: await hashUri(uri) });
  }
  // 只记原因和数量,不记节点内容
  console.warn(
    `[subscribe] paid-primary stale (pool ${paid.nodes.length} nodes, KV newer), using ${nodes.length} KV nodes`,
  );
  const out = [...sources];
  out[idx] = { pool: paid.pool, nodes };
  return out;
}

/**
 * Merge subscribe-enabled pools for /l subscription output.
 * Returns merged URI lines capped to SUBSCRIBE_MERGE_CAP.
 * Returns null when pool merge is not active/available, or merged to 0 lines
 * (empty pools / all nodes URL-filtered, Issue #31), so caller can fall back to KV.
 */
export async function mergeSubscribeNodesFromPools(
  loadPoolSources: SubscribeNodeDeps["loadPoolSources"] = loadSubscribePoolSources,
): Promise<string[] | null> {
  try {
    const sources = await loadPoolSources();
    if (sources === null) return null;
    const merged = mergeSubscribeNodeUris(sources, SUBSCRIBE_MERGE_CAP);
    if (merged.length === 0) {
      // Issue #31: 0 merged lines => fall back to KV. Log the reason only (never URIs/secrets).
      const hadNodes = sources.some((s) =>
        s.pool.enabled && s.pool.subscribeEnabled && s.nodes.some((n) => (n.uri ?? "").trim() !== "")
      );
      const reason = hadNodes ? "all-filtered" : "empty";
      console.warn(`[subscribe] pool merge empty (${reason}), fallback to KV`);
      return null;
    }
    return merged;
  } catch (e) {
    // Issue #57: fixed text + exception type only. Never log e.message/stack: DB errors may echo
    // row contents (node URIs / secrets) into Deno Deploy logs.
    const kind = e instanceof Error ? e.name : "non-Error";
    console.warn(`[subscribe] pool merge failed (${kind}), fallback to KV`);
    return null;
  }
}

export async function resolveSubscribeNodes(deps: SubscribeNodeDeps = defaultSubscribeNodeDeps): Promise<string> {
  const readKvSnapshot = deps.readKvSnapshot;
  const loadPoolSources = readKvSnapshot
    ? async () => {
      const sources = await deps.loadPoolSources();
      return sources === null ? null : await refreshStalePaidPrimary(sources, await readKvSnapshot());
    }
    : deps.loadPoolSources;
  const merged = await mergeSubscribeNodesFromPools(loadPoolSources);
  if (merged !== null) return encodeNodeLines(merged);
  return await deps.readKvNodes();
}

export async function handleSubscribe(parts: string[], req: Request): Promise<Response> {
  // Service switch: return the same 404 shape before device checks (no leak).
  if (!(await getServiceState()).up) {
    return new Response("Not Found", { status: 404 });
  }

  // parts = ["l", username, id, clientTag?]
  const username = decodeURIComponent(parts[1]);
  const dev = await getDevice(username);
  if (!dev || !dev.enabled || dev.id !== parts[2]) {
    return new Response("Not Found", { status: 404 });
  }

  const tag = parts[3] ? decodeURIComponent(parts[3]).toLowerCase() : "";
  if (tag && !FORMATS[tag]) {
    return new Response("Unknown client tag", { status: 404 });
  }

  recordHit(username).catch(() => {});
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "?";
  const ua = req.headers.get("user-agent") ?? "?";
  // Log after tag validation so invalid tag 404s are not recorded.
  const hwid = (req.headers.get("x-hwid") ?? "").trim().slice(0, 64);
  appendLog(username, ip, ua, tag, hwid).then(() => maybeFlush()).catch(() => {});

  // P-007: pool-based merge when available; fallback to legacy KV nodes for compatibility.
  const nodes = await resolveSubscribeNodes();

  return renderFormat(tag || dev.format, nodes);
}