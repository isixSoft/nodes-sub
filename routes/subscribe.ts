import { appendLog, getDevice, getNodes, getServiceState, recordHit } from "../kv.ts";
import { maybeFlush } from "../db.ts";
import { NODE_CAP } from "../config.ts";
import { FORMATS, renderFormat } from "../formats.ts";
import { capNodeCount, stripDisabled } from "../protocol-filter.ts";
import { filterItemsByUrlRules, hasActiveUrlFilterRules } from "../pool_filter.ts";
import { listPoolNodes, listPools, type PoolNode, type PoolRecord, poolStoreEnabled } from "../pool_store.ts";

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
  nodes: readonly Pick<PoolNode, "uri" | "uriHash">[];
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

/** Injection seam for tests: where pool sources and legacy KV nodes come from. */
export interface SubscribeNodeDeps {
  loadPoolSources: () => Promise<MergePoolSource[] | null>;
  readKvNodes: () => Promise<string>;
}

const defaultSubscribeNodeDeps: SubscribeNodeDeps = {
  loadPoolSources: loadSubscribePoolSources,
  readKvNodes: readFallbackKvNodes,
};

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
  const merged = await mergeSubscribeNodesFromPools(deps.loadPoolSources);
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