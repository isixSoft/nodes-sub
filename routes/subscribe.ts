import { appendLog, getDevice, getNodes, getServiceState, recordHit } from "../kv.ts";
import { maybeFlush } from "../db.ts";
import { NODE_CAP } from "../config.ts";
import { FORMATS, formatOf, renderFormat, uriPrefixOf } from "../formats.ts";
import { capNodeCount, decodeToLines, isMarkerLine, reencode, stripDisabled } from "../protocol-filter.ts";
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
 * - cap: first SUBSCRIBE_MERGE_CAP real URIs after dedupe
 * - 时间戳标记节点("自我节点",@127.0.0.1:1)不算真节点:不参与 URL 过滤、不占上限,
 *   统一放到最后。跟 KV 路径的 capNodeCount / filterAndReencode 同一个规矩。
 *   以前它跟真节点一起数,Mac mini 推 100 条 + 标记、后台存 100 条 + 标记时,
 *   第 99 条之后(含标记)全被砍掉:家人看不到更新时间,后台"更新于 … updated from web"
 *   也就看不到,看起来像是改了没生效(2026-12-11 复现)。
 */
export function mergeSubscribeNodeUris(sources: readonly MergePoolSource[], cap = SUBSCRIBE_MERGE_CAP): string[] {
  const pools = [...sources]
    .filter((s) => s.pool.enabled && s.pool.subscribeEnabled)
    .sort((a, b) => a.pool.priority - b.pool.priority || a.pool.id.localeCompare(b.pool.id));

  const out: string[] = [];
  const markers: string[] = [];
  const seen = new Set<string>();
  for (const source of pools) {
    // 标记节点先摘出来,不让 URL 过滤规则把它当普通节点删掉。
    const real = source.nodes.filter((n) => !isMarkerLine((n.uri ?? "").trim()));
    for (const n of source.nodes) {
      const uri = (n.uri ?? "").trim();
      if (uri && isMarkerLine(uri) && markers.length === 0) markers.push(uri); // 只要第一条(主力池的)
    }
    const nodes = hasActiveUrlFilterRules(source.pool)
      ? filterItemsByUrlRules(real, source.pool, (n) => n.uri ?? "").kept
      : real;
    for (const node of nodes) {
      if (out.length >= cap) break;
      const uri = (node.uri ?? "").trim();
      if (!uri) continue;
      // Dedupe key is uri_hash (primary wins). Missing hash is defensive fallback only.
      const key = node.uriHash || uri;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(uri);
    }
  }
  // 只有标记、没有真节点时返回空,让调用方照旧回退 KV(Issue #31 的语义不变)。
  return out.length === 0 ? [] : [...out, ...markers];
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
    console.warn("[subscribe] pool merge failed, fallback to KV:", e instanceof Error ? e.message : String(e));
    return null;
  }
}

export async function resolveSubscribeNodes(deps: SubscribeNodeDeps = defaultSubscribeNodeDeps): Promise<string> {
  const merged = await mergeSubscribeNodesFromPools(deps.loadPoolSources);
  if (merged !== null) return encodeNodeLines(merged);
  return await deps.readKvNodes();
}

/**
 * 应急链接(/l/{user}/{id}/{tag}/1,或不带标签的 /l/{user}/{id}/1):永远只给两条——
 * 当前订阅列表里排第一的、这个格式能用的真节点,加上时间戳标记节点。
 *
 * "最好"就是列表第一条:Mac mini 每轮推送把它排出来的最优节点放在第一位
 * (select_and_push.py:能解锁 Claude 的优先,再按实测速度/延迟);后台手动加的节点
 * 会插到最前面,所以加完之后第一条就是手动加的那条。
 * 节点来源跟普通链接完全一样(池合并,池不可用回退 KV),只是多一步挑选。
 */
export function pickEmergencyNodes(nodes: string, tag: string): string {
  const lines = decodeToLines(nodes).filter((l) => !l.startsWith("#OFF# "));
  const marker = lines.find(isMarkerLine);
  const prefixes = formatOf(tag).protocols.map(uriPrefixOf);
  const best = lines.find((l) => !isMarkerLine(l) && prefixes.some((p) => l.startsWith(p)));
  return reencode([best, marker].filter((l): l is string => !!l));
}

/** /1 之外的第 5 段一律 404,不给探测留口子。 */
export const EMERGENCY_SUFFIX = "1";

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

  // parts = ["l", user, id] | [..., tag] | [..., tag, "1"] | [..., "1"](默认格式的应急链接)
  let rest = parts.slice(3).map((p) => decodeURIComponent(p).toLowerCase());
  let emergency = false;
  if (rest.length > 0 && rest[rest.length - 1] === EMERGENCY_SUFFIX) {
    emergency = true;
    rest = rest.slice(0, -1);
  }
  if (rest.length > 1) return new Response("Not Found", { status: 404 });
  const tag = rest[0] ?? "";
  if (tag && !FORMATS[tag]) {
    return new Response("Unknown client tag", { status: 404 });
  }

  recordHit(username).catch(() => {});
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "?";
  const ua = req.headers.get("user-agent") ?? "?";
  // Log after tag validation so invalid tag 404s are not recorded.
  const hwid = (req.headers.get("x-hwid") ?? "").trim().slice(0, 64);
  const logTag = emergency ? (tag ? `${tag}/1` : "1") : tag;
  appendLog(username, ip, ua, logTag, hwid).then(() => maybeFlush()).catch(() => {});

  // P-007: pool-based merge when available; fallback to legacy KV nodes for compatibility.
  const nodes = await resolveSubscribeNodes();
  const fmt = tag || dev.format || "";

  return renderFormat(fmt, emergency ? pickEmergencyNodes(nodes, fmt) : nodes);
}