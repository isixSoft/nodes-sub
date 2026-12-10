// routes/pools.ts — 多池管理接口(P-004 / P-005 / Issue #41)。
//
//   GET   /pools                     池列表 + 节点数/状态(不含任何密钥)
//   GET   /pools/{poolId}/nodes      单个池的节点(管理/读取视图,默认 JSON)
//   POST  /pools/{poolId}/publish    发布节点到单个池(replace / append)
//   PATCH /pools/{poolId}            只改该池的 filterInclude / filterExclude(规格 POOL_MVP_SPEC 4.2)
//
// 鉴权同 /push /switch /free/*:Authorization: Bearer <PUSH_KEY>。
//
// 这里**不再只读**:publish 写 pool_nodes,PATCH 写 pools 的两列过滤规则。
// 但本文件里**没有任何 SQL**:读写全部走 pool_store.ts 的 PoolStore,SQL 只在那一个
// 文件里,避免出现第二份 "WHERE pool_id = ..." 的写法。不改 /push /l/... /free/* 的现有行为。
//
// 路由通过 createPoolsHandler 注入 PoolStore,测试用内存后端(pool_store_memory.ts)。

import { getAppSettings } from "../settings.ts";
import {
  defaultPoolStore,
  type PoolNode,
  type PoolRecord,
  type PoolStore,
  PoolStoreError,
  poolStoreEnabled,
} from "../pool_store.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** 池摘要。刻意白名单字段:不把将来可能新增的敏感列顺手带出去。 */
export function toPoolView(p: PoolRecord) {
  return {
    id: p.id,
    name: p.name,
    kind: p.kind,
    role: p.role,
    priority: p.priority,
    enabled: p.enabled,
    subscribeEnabled: p.subscribeEnabled,
    publishMode: p.publishMode,
    // URL 过滤规则不是密钥,Spigot 的过滤编辑器(P-012)需要读回来。
    filterInclude: p.filterInclude,
    filterExclude: p.filterExclude,
    nodeCount: p.nodeCount,
    updatedAt: p.updatedAt,
  };
}

/** 管理视图里的节点。uri 本身含凭据,但接口有 PUSH_KEY 鉴权,与 /free/pool 同级。 */
export function toNodeView(n: PoolNode) {
  return {
    uriHash: n.uriHash,
    uri: n.uri,
    name: n.name,
    protocol: n.protocol,
    enabled: n.enabled,
    source: n.source,
    batchTag: n.batchTag,
    meta: n.meta,
    sortOrder: n.sortOrder,
    updatedAt: n.updatedAt,
  };
}

async function isPushKeyAuthed(req: Request): Promise<boolean> {
  const s = await getAppSettings();
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  return !!s.pushKey && token === s.pushKey;
}

type PublishMode = "replace" | "append";

function parsePublishBody(body: unknown): { mode: PublishMode; batchTag: string; nodes: unknown[] } | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "请求体必须是 JSON 对象" };
  }
  const b = body as Record<string, unknown>;
  const rawMode = b.mode;
  const mode: PublishMode = rawMode == null || rawMode === "" ? "replace"
    : (rawMode === "replace" || rawMode === "append" ? rawMode : ("" as PublishMode));
  if (!mode) return { error: "mode 只支持 replace 或 append" };
  if (!Array.isArray(b.nodes)) return { error: "nodes 必须是数组" };
  const batchTag = typeof b.batchTag === "string" ? b.batchTag.trim().slice(0, 200) : "";
  return { mode, batchTag, nodes: b.nodes };
}

function poolStoreErrorToResponse(e: unknown): Response | null {
  if (!(e instanceof PoolStoreError)) return null;
  if (e.code === "invalid_pool_id") return json({ error: e.message }, 400);
  if (e.code === "invalid_nodes") return json({ error: e.message }, 400);
  if (e.code === "invalid_filter") return json({ error: e.message }, 400);
  if (e.code === "pool_not_found") return json({ error: e.message }, 404);
  if (e.code === "no_database") return json({ error: "未配置 DATABASE_URL,pools 没有存储后端" }, 503);
  return json({ error: e.message }, 500);
}

export interface PoolsHandlerDeps {
  store: PoolStore;
  /** 是否有存储后端(DATABASE_URL);false 时所有数据接口返回 503。 */
  enabled: boolean;
}

const NO_DB_ERROR = "未配置 DATABASE_URL,pools 没有存储后端";

export function createPoolsHandler(deps: PoolsHandlerDeps) {
  return (req: Request, url: URL) => handlePoolsWith(deps, req, url);
}

export const handlePools = createPoolsHandler({ store: defaultPoolStore, enabled: poolStoreEnabled });

async function handlePoolsWith(deps: PoolsHandlerDeps, req: Request, url: URL): Promise<Response> {
  const { store } = deps;
  // 统一鉴权：未授权不泄露池存在性/存储状态
  if (!await isPushKeyAuthed(req)) return new Response("Unauthorized", { status: 401 });

  const parts = url.pathname.split("/").filter(Boolean); // ["pools", ...]

  // ---- GET /pools ----
  if (parts.length === 1) {
    if (req.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
    if (!deps.enabled) return json({ error: NO_DB_ERROR }, 503);
    try {
      const pools = await store.listPools();
      return json({ pools: pools.map(toPoolView) });
    } catch (e) {
      console.error("[pools] 读取池列表失败:", e instanceof Error ? e.message : String(e));
      return json({ error: "读取池列表失败" }, 500);
    }
  }

  // ---- GET /pools/{poolId}/nodes?format=json ----
  if (parts.length === 3 && parts[2] === "nodes") {
    if (req.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
    const format = (url.searchParams.get("format") ?? "json").trim().toLowerCase();
    if (format !== "json") {
      return json({ error: "v0 只支持 format=json" }, 400);
    }
    if (!deps.enabled) return json({ error: NO_DB_ERROR }, 503);

    let poolId: string;
    try {
      poolId = decodeURIComponent(parts[1]);
    } catch {
      return json({ error: "poolId 不是合法的 URL 编码" }, 400);
    }

    try {
      const pool = await store.getPool(poolId);
      if (!pool) return json({ error: `池不存在: ${poolId}` }, 404);
      const nodes = await store.listPoolNodes(pool.id, { enabledOnly: false });
      return json({
        pool: toPoolView(pool),
        count: nodes.length,
        nodes: nodes.map(toNodeView),
      });
    } catch (e) {
      const mapped = poolStoreErrorToResponse(e);
      if (mapped) return mapped;
      console.error("[pools] 读取池节点失败:", e instanceof Error ? e.message : String(e));
      return json({ error: "读取池节点失败" }, 500);
    }
  }

  // ---- POST /pools/{poolId}/publish ----
  if (parts.length === 3 && parts[2] === "publish") {
    if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    if (!deps.enabled) return json({ error: NO_DB_ERROR }, 503);

    let poolId: string;
    try {
      poolId = decodeURIComponent(parts[1]);
    } catch {
      return json({ error: "poolId 不是合法的 URL 编码" }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return json({ error: "请求体必须是合法 JSON" }, 400);
    }
    const parsed = parsePublishBody(rawBody);
    if ("error" in parsed) return json({ error: parsed.error }, 400);

    try {
      const result = parsed.mode === "replace"
        ? await store.replacePoolNodes(poolId, parsed.nodes as never[], {
          source: "spigot",
          batchTag: parsed.batchTag,
          applyUrlFilter: true,
        })
        : await store.appendPoolNodes(poolId, parsed.nodes as never[], {
          source: "spigot",
          batchTag: parsed.batchTag,
          applyUrlFilter: true,
        });
      return json({
        ok: true,
        poolId: result.poolId,
        mode: result.mode,
        received: result.received,
        published: result.published,
        skipped: result.skipped,
        deduped: result.deduped,
        filtered: result.filtered,
        updatedAt: result.updatedAt,
      });
    } catch (e) {
      const mapped = poolStoreErrorToResponse(e);
      if (mapped) return mapped;
      console.error("[pools] 发布池节点失败:", e instanceof Error ? e.message : String(e));
      return json({ error: "发布池节点失败" }, 500);
    }
  }

  // ---- PATCH /pools/{poolId}(Issue #41,规格 POOL_MVP_SPEC 4.2) ----
  if (parts.length === 2) {
    if (req.method !== "PATCH") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "PATCH" } });
    }
    if (!deps.enabled) return json({ error: NO_DB_ERROR }, 503);

    let poolId: string;
    try {
      poolId = decodeURIComponent(parts[1]);
    } catch {
      return json({ error: "poolId 不是合法的 URL 编码" }, 400);
    }

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return json({ error: "请求体必须是合法 JSON" }, 400);
    }

    try {
      // 请求体的严格校验在 store 里(invalid_filter => 400),所有调用方同一套规则。
      const pool = await store.updatePoolFilterRules(poolId, rawBody);
      return json({ ok: true, pool: toPoolView(pool) });
    } catch (e) {
      const mapped = poolStoreErrorToResponse(e);
      if (mapped) return mapped;
      console.error("[pools] 修改池过滤规则失败:", e instanceof Error ? e.message : String(e));
      return json({ error: "修改池过滤规则失败" }, 500);
    }
  }

  return json({ error: "Not Found" }, 404);
}
