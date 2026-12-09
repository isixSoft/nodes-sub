// pool_store.ts — pools / pool_nodes 的**池级**读写服务层(P-002)。
//
// 范围:
//   - 只按 poolId 读/写 pool_nodes,**任何操作都不会碰别的池**;
//   - 复用 pools.ts 的 ensurePoolSchema()(建表逻辑只有一份);
//   - 不接运行时路由:现有 /config /push /l/... /free/* /switch 行为不变;
//   - 池行本身只有一个写路径:updatePoolFilterRules(Issue #41,只改两列过滤规则)。
//
// 关键约定:
//   - 所有函数都先过 requirePoolId():缺 poolId / 空串 / 纯空白一律拒绝;
//   - replace 先校验池存在,再在**一个事务**里 DELETE WHERE pool_id = $1 + 批量插入;
//   - append 是 upsert,冲突键是 (pool_id, uri_hash),只更新目标池;
//   - 去重键 = SHA-256(normalizeUri(uri)),normalizeUri 只做 trim 和去掉 #fragment。
//     fragment 在代理 URI 里只是显示名,不该让同一个节点重复入池;
//     scheme/host/path/query 保持原样(不整体小写,避免破坏 vmess 的 base64)。
//
// 未配置 DATABASE_URL 时:读返回空(与 db.ts / free/store.ts 的降级一致),
// 写抛 no_database —— 静默丢弃发布数据比报错更危险。

import { neon } from "jsr:@neon/serverless";
import {
  ensurePoolSchema,
  type PoolKind,
  type PoolPublishMode,
  type PoolRole,
  poolsEnabled,
} from "./pools.ts";
import {
  hasActiveUrlFilterRules,
  type PoolFilterPatch,
  shouldKeepUriByUrlFilter,
  type UrlFilterRules,
  validatePoolFilterPatch,
} from "./pool_filter.ts";

const DATABASE_URL = Deno.env.get("DATABASE_URL") ?? "";
export const poolStoreEnabled = poolsEnabled;
// deno-lint-ignore no-explicit-any
const sql: any = poolStoreEnabled ? neon(DATABASE_URL) : null;

// ========== 类型 ==========

export interface PoolRecord {
  id: string;
  name: string;
  kind: PoolKind;
  role: PoolRole;
  priority: number;
  enabled: boolean;
  subscribeEnabled: boolean;
  publishMode: PoolPublishMode;
  filterInclude: string[];
  filterExclude: string[];
  /** 该池 pool_nodes 总行数(含停用)。P-004 的 GET /pools 会用到。 */
  nodeCount: number;
  updatedAt: string;
}

export interface PoolNode {
  poolId: string;
  uriHash: string;
  uri: string;
  name: string;
  protocol: string;
  enabled: boolean;
  source: string;
  batchTag: string;
  meta: Record<string, unknown>;
  sortOrder: number;
  updatedAt: string;
}

/** 发布/追加时客户端提交的节点形状。poolId 不在节点里,目标池只由参数决定。 */
export interface PoolNodeInput {
  uri: string;
  name?: string;
  protocol?: string;
  enabled?: boolean;
  /** 兼容旧的禁用写法;enabled 优先。 */
  disabled?: boolean;
  source?: string;
  batchTag?: string;
  meta?: Record<string, unknown>;
}

export interface PoolNodeListOptions {
  /** 默认 false:管理/读取视图返回全部节点,订阅侧自己传 true。 */
  enabledOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface PoolWriteOptions {
  source?: string;
  batchTag?: string;
  /**
   * P-008: 发布路径的防御性 URL 过滤。默认 false —— /push 镜像等既有调用
   * 保持原行为;只有显式打开发布接口时才按池规则过滤。
   */
  applyUrlFilter?: boolean;
}

export interface PoolWriteResult {
  poolId: string;
  mode: "replace" | "append";
  received: number;
  /** 去重、过滤非法行之后真正写入的行数。 */
  published: number;
  /** 缺 uri / 空白 uri 的行数。 */
  skipped: number;
  /** 同一次请求里重复(uri_hash 相同)的行数。 */
  deduped: number;
  /** 被池 URL 过滤规则剔除的行数;未启用过滤时为 0。 */
  filtered: number;
  updatedAt: string;
}

export interface PreparedPoolNode {
  poolId: string;
  uriHash: string;
  uri: string;
  name: string;
  protocol: string;
  enabled: boolean;
  source: string;
  batchTag: string;
  meta: Record<string, unknown>;
  sortOrder: number;
}

export type PoolStoreErrorCode =
  | "invalid_pool_id"
  | "invalid_nodes"
  | "invalid_filter"
  | "no_database"
  | "pool_not_found";

export class PoolStoreError extends Error {
  constructor(readonly code: PoolStoreErrorCode, message: string) {
    super(message);
    this.name = "PoolStoreError";
  }
}

// ========== 纯函数:校验 / 归一化 / 去重 ==========

/**
 * 所有池级读写的入口。只做两件事:必须是 string、trim 后非空。
 * 不做字符集限制 —— 池 id 是数据,不是这里该硬编码的枚举。
 */
export function requirePoolId(poolId: unknown): string {
  if (typeof poolId !== "string") {
    throw new PoolStoreError("invalid_pool_id", "缺少 poolId(poolId 必须是非空字符串)");
  }
  const id = poolId.trim();
  if (!id) {
    throw new PoolStoreError("invalid_pool_id", "poolId 不能为空");
  }
  if (id.length > 128) {
    throw new PoolStoreError("invalid_pool_id", "poolId 过长(最多 128 字符)");
  }
  return id;
}

/**
 * 去重用的归一化:去掉首尾空白和 #fragment。
 * 其余部分原样保留,不做大小写折叠或 URL 重排。
 */
export function normalizeUri(uri: string): string {
  const trimmed = (uri ?? "").trim();
  const hashAt = trimmed.indexOf("#");
  return (hashAt >= 0 ? trimmed.slice(0, hashAt) : trimmed).trim();
}

/** 与 free/store.ts 同算法的 SHA-256 十六进制;输入先 normalizeUri。 */
export async function hashUri(uri: string): Promise<string> {
  const key = normalizeUri(uri);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function inferProtocol(uri: string): string {
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec((uri ?? "").trim());
  return m ? m[1].toLowerCase() : "";
}

function toMetaRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function toText(v: unknown, max = 500): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

/**
 * 把请求里的节点变成可写入的行:校验、推断协议、请求内去重(第一条赢)、
 * 分配 sortOrder。所有行的 poolId 都强制等于参数 poolId。
 *
 * 注意:存储的 uri 保留原始 #fragment(客户端展示要用),只有去重键忽略 fragment。
 */
export async function preparePoolNodes(
  poolId: string,
  nodes: readonly PoolNodeInput[],
  opts: { source?: string; batchTag?: string; sortOrderStart?: number } = {},
): Promise<{ rows: PreparedPoolNode[]; received: number; skipped: number; deduped: number }> {
  const pid = requirePoolId(poolId);
  if (!Array.isArray(nodes)) {
    throw new PoolStoreError("invalid_nodes", "nodes 必须是数组");
  }

  const sourceDefault = toText(opts.source, 200) || "manual";
  const batchDefault = toText(opts.batchTag, 200);
  const start = Number.isFinite(opts.sortOrderStart) ? Math.trunc(opts.sortOrderStart as number) : 0;

  const rows: PreparedPoolNode[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let deduped = 0;

  for (const node of nodes) {
    if (!node || typeof node.uri !== "string") {
      skipped++;
      continue;
    }
    const uri = node.uri.trim();
    if (!normalizeUri(uri)) {
      skipped++;
      continue;
    }

    const uriHash = await hashUri(uri);
    if (seen.has(uriHash)) {
      deduped++;
      continue;
    }
    seen.add(uriHash);

    const protocol = toText(node.protocol, 64).toLowerCase() || inferProtocol(uri);
    const enabled = typeof node.enabled === "boolean" ? node.enabled : node.disabled !== true;

    rows.push({
      poolId: pid, // 目标池只由函数参数决定,忽略节点里任何 poolId 字段
      uriHash,
      uri,
      name: toText(node.name),
      protocol,
      enabled,
      source: toText(node.source, 200) || sourceDefault,
      batchTag: toText(node.batchTag, 200) || batchDefault,
      meta: toMetaRecord(node.meta),
      sortOrder: start + rows.length,
    });
  }

  return { rows, received: nodes.length, skipped, deduped };
}

export interface PoolNodeInputFilterResult {
  nodes: PoolNodeInput[];
  /** 被过滤规则剔除的行数。 */
  filtered: number;
  /** 规则是否真正生效(false => 原样返回,兼容默认关闭)。 */
  active: boolean;
}

/**
 * P-008: 在写库前对发布行应用池的 URL 过滤规则(spec 5.3)。
 *
 * 默认关闭:规则未配置时原样返回,计数与行为完全不变。
 * 只过滤"有有效 uri"的行;缺 uri / 空白 uri 的行留给 preparePoolNodes
 * 计 skipped,避免把非法行误算成 filtered。
 */
export function applyUrlFilterToPoolNodeInputs(
  nodes: readonly PoolNodeInput[],
  rules?: UrlFilterRules | null,
): PoolNodeInputFilterResult {
  if (!hasActiveUrlFilterRules(rules)) {
    return { nodes: [...nodes], filtered: 0, active: false };
  }

  const kept: PoolNodeInput[] = [];
  let filtered = 0;
  for (const node of nodes) {
    const uri = node && typeof node.uri === "string" ? node.uri : "";
    if (normalizeUri(uri) && !shouldKeepUriByUrlFilter(uri, rules)) {
      filtered++;
      continue;
    }
    kept.push(node);
  }
  return { nodes: kept, filtered, active: true };
}

// ========== 低层后端(可注入,便于隔离测试) ==========

export interface ResolvedPoolNodeListOptions {
  enabledOnly: boolean;
  limit: number | null;
  offset: number;
}

/**
 * 所有方法都必须只用传入的 poolId 限定范围。
 * 生产实现是 NeonPoolBackend;测试用内存实现验证"替换 A 不动 B"。
 */
export interface PoolStoreBackend {
  readonly enabled: boolean;
  listPools(): Promise<PoolRecord[]>;
  getPool(poolId: string): Promise<PoolRecord | null>;
  listPoolNodes(poolId: string, opts: ResolvedPoolNodeListOptions): Promise<PoolNode[]>;
  countPoolNodes(poolId: string, opts: { enabledOnly: boolean }): Promise<number>;
  maxPoolNodeSortOrder(poolId: string): Promise<number>;
  replacePoolNodes(poolId: string, rows: readonly PreparedPoolNode[]): Promise<void>;
  appendPoolNodes(poolId: string, rows: readonly PreparedPoolNode[]): Promise<void>;
  /**
   * 只改 pools 行的 filter_include / filter_exclude(patch 里没出现的字段保持原值)
   * 和 updated_at;不碰 pool_nodes。返回是否真的更新到了一行(池不存在 => false)。
   */
  updatePoolFilters(poolId: string, patch: PoolFilterPatch): Promise<boolean>;
}

function resolveListOptions(opts: PoolNodeListOptions = {}): ResolvedPoolNodeListOptions {
  const limit = opts.limit == null ? null : Math.max(0, Math.trunc(opts.limit));
  const offset = opts.offset == null ? 0 : Math.max(0, Math.trunc(opts.offset));
  return { enabledOnly: opts.enabledOnly === true, limit, offset };
}

// ========== Neon 后端 ==========

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" && v) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? v : d.toISOString();
  }
  return "";
}

function toStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x));
  if (typeof v === "string" && v) {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function toPoolRecord(r: Record<string, unknown>): PoolRecord {
  return {
    id: String(r.id),
    name: String(r.name ?? ""),
    kind: String(r.kind) as PoolKind,
    role: String(r.role) as PoolRole,
    priority: Number(r.priority ?? 0),
    enabled: r.enabled !== false,
    subscribeEnabled: r.subscribe_enabled === true,
    publishMode: String(r.publish_mode ?? "manual") as PoolPublishMode,
    filterInclude: toStringArray(r.filter_include),
    filterExclude: toStringArray(r.filter_exclude),
    nodeCount: Number(r.node_count ?? 0),
    updatedAt: toIso(r.updated_at),
  };
}

function toPoolNode(r: Record<string, unknown>): PoolNode {
  return {
    poolId: String(r.pool_id),
    uriHash: String(r.uri_hash),
    uri: String(r.uri),
    name: String(r.name ?? ""),
    protocol: String(r.protocol ?? ""),
    enabled: r.enabled !== false,
    source: String(r.source ?? "manual"),
    batchTag: String(r.batch_tag ?? ""),
    meta: toMetaRecord(r.meta_json),
    sortOrder: Number(r.sort_order ?? 0),
    updatedAt: toIso(r.updated_at),
  };
}

const CHUNK = 500;

function makeNeonPoolBackend(): PoolStoreBackend {
  async function queryRows(poolId: string | null): Promise<PoolRecord[]> {
    await ensurePoolSchema();
    const rows = poolId == null
      ? await sql`
        SELECT p.id, p.name, p.kind, p.role, p.priority, p.enabled,
               p.subscribe_enabled, p.publish_mode, p.filter_include, p.filter_exclude,
               p.updated_at, count(n.uri_hash)::int AS node_count
        FROM pools p
        LEFT JOIN pool_nodes n ON n.pool_id = p.id
        GROUP BY p.id
        ORDER BY p.priority ASC, p.id ASC`
      : await sql`
        SELECT p.id, p.name, p.kind, p.role, p.priority, p.enabled,
               p.subscribe_enabled, p.publish_mode, p.filter_include, p.filter_exclude,
               p.updated_at, count(n.uri_hash)::int AS node_count
        FROM pools p
        LEFT JOIN pool_nodes n ON n.pool_id = p.id
        WHERE p.id = ${poolId}
        GROUP BY p.id
        LIMIT 1`;
    return (rows as Record<string, unknown>[]).map(toPoolRecord);
  }

  return {
    enabled: poolStoreEnabled,

    listPools(): Promise<PoolRecord[]> {
      if (!sql) return Promise.resolve([]);
      return queryRows(null);
    },

    async getPool(poolId: string): Promise<PoolRecord | null> {
      if (!sql) return null;
      const rows = await queryRows(poolId);
      return rows[0] ?? null;
    },

    async listPoolNodes(
      poolId: string,
      opts: ResolvedPoolNodeListOptions,
    ): Promise<PoolNode[]> {
      if (!sql) return [];
      await ensurePoolSchema();
      const rows = await sql`
        SELECT pool_id, uri_hash, uri, name, protocol, enabled, source,
               batch_tag, meta_json, sort_order, updated_at
        FROM pool_nodes
        WHERE pool_id = ${poolId}
          AND (${!opts.enabledOnly}::boolean OR enabled = true)
        ORDER BY sort_order ASC, uri_hash ASC
        LIMIT ${opts.limit}::int OFFSET ${opts.offset}::int`;
      return (rows as Record<string, unknown>[]).map(toPoolNode);
    },

    async countPoolNodes(poolId: string, opts: { enabledOnly: boolean }): Promise<number> {
      if (!sql) return 0;
      await ensurePoolSchema();
      const rows = await sql`
        SELECT count(*)::int AS n
        FROM pool_nodes
        WHERE pool_id = ${poolId}
          AND (${!opts.enabledOnly}::boolean OR enabled = true)`;
      return Number(rows[0]?.n ?? 0);
    },

    async maxPoolNodeSortOrder(poolId: string): Promise<number> {
      if (!sql) return -1;
      await ensurePoolSchema();
      const rows = await sql`
        SELECT coalesce(max(sort_order), -1)::int AS max
        FROM pool_nodes
        WHERE pool_id = ${poolId}`;
      return Number(rows[0]?.max ?? -1);
    },

    async replacePoolNodes(poolId: string, rows: readonly PreparedPoolNode[]): Promise<void> {
      if (!sql) {
        throw new PoolStoreError("no_database", "未设置 DATABASE_URL,无法写入 pool_nodes");
      }
      await ensurePoolSchema();
      const jobs: unknown[] = [sql`DELETE FROM pool_nodes WHERE pool_id = ${poolId}`];
      for (let i = 0; i < rows.length; i += CHUNK) {
        jobs.push(insertNodes(poolId, rows.slice(i, i + CHUNK), "replace"));
      }
      await sql.transaction(jobs);
    },

    async appendPoolNodes(poolId: string, rows: readonly PreparedPoolNode[]): Promise<void> {
      if (!sql) {
        throw new PoolStoreError("no_database", "未设置 DATABASE_URL,无法写入 pool_nodes");
      }
      await ensurePoolSchema();
      const jobs: unknown[] = [];
      for (let i = 0; i < rows.length; i += CHUNK) {
        jobs.push(insertNodes(poolId, rows.slice(i, i + CHUNK), "append"));
      }
      if (jobs.length > 0) await sql.transaction(jobs);
    },

    async updatePoolFilters(poolId: string, patch: PoolFilterPatch): Promise<boolean> {
      if (!sql) {
        throw new PoolStoreError("no_database", "未设置 DATABASE_URL,无法修改 pools");
      }
      await ensurePoolSchema();
      // 没给的字段传 NULL,COALESCE 保留原值;给了就整体替换。
      const inc = patch.filterInclude ? JSON.stringify(patch.filterInclude) : null;
      const exc = patch.filterExclude ? JSON.stringify(patch.filterExclude) : null;
      const rows = await sql`
        UPDATE pools
        SET filter_include = COALESCE(${inc}::jsonb, filter_include),
            filter_exclude = COALESCE(${exc}::jsonb, filter_exclude),
            updated_at = now()
        WHERE id = ${poolId}
        RETURNING id`;
      return (rows as unknown[]).length > 0;
    },
  };
}

function insertNodes(
  poolId: string,
  rows: readonly PreparedPoolNode[],
  mode: "replace" | "append",
) {
  const hashes = rows.map((r) => r.uriHash);
  const uris = rows.map((r) => r.uri);
  const names = rows.map((r) => r.name);
  const protocols = rows.map((r) => r.protocol);
  const enableds = rows.map((r) => r.enabled);
  const sources = rows.map((r) => r.source);
  const batchTags = rows.map((r) => r.batchTag);
  const metas = rows.map((r) => JSON.stringify(r.meta));
  const orders = rows.map((r) => r.sortOrder);

  if (mode === "append") {
    return sql`
      INSERT INTO pool_nodes (
        pool_id, uri_hash, uri, name, protocol, enabled, source, batch_tag, meta_json, sort_order
      )
      SELECT ${poolId}::text, t.uri_hash, t.uri, t.name, t.protocol,
             t.enabled, t.source, t.batch_tag, t.meta_json::jsonb, t.sort_order
      FROM unnest(
        ${hashes}::text[], ${uris}::text[], ${names}::text[], ${protocols}::text[],
        ${enableds}::boolean[], ${sources}::text[], ${batchTags}::text[],
        ${metas}::text[], ${orders}::int[]
      ) AS t(uri_hash, uri, name, protocol, enabled, source, batch_tag, meta_json, sort_order)
      ON CONFLICT (pool_id, uri_hash) DO UPDATE SET
        uri        = EXCLUDED.uri,
        name       = EXCLUDED.name,
        protocol   = EXCLUDED.protocol,
        enabled    = EXCLUDED.enabled,
        source     = EXCLUDED.source,
        batch_tag  = EXCLUDED.batch_tag,
        meta_json  = EXCLUDED.meta_json,
        sort_order = pool_nodes.sort_order,
        updated_at = now()`;
  }

  return sql`
    INSERT INTO pool_nodes (
      pool_id, uri_hash, uri, name, protocol, enabled, source, batch_tag, meta_json, sort_order
    )
    SELECT ${poolId}::text, t.uri_hash, t.uri, t.name, t.protocol,
           t.enabled, t.source, t.batch_tag, t.meta_json::jsonb, t.sort_order
    FROM unnest(
      ${hashes}::text[], ${uris}::text[], ${names}::text[], ${protocols}::text[],
      ${enableds}::boolean[], ${sources}::text[], ${batchTags}::text[],
      ${metas}::text[], ${orders}::int[]
    ) AS t(uri_hash, uri, name, protocol, enabled, source, batch_tag, meta_json, sort_order)
    ON CONFLICT (pool_id, uri_hash) DO UPDATE SET
      uri        = EXCLUDED.uri,
      name       = EXCLUDED.name,
      protocol   = EXCLUDED.protocol,
      enabled    = EXCLUDED.enabled,
      source     = EXCLUDED.source,
      batch_tag  = EXCLUDED.batch_tag,
      meta_json  = EXCLUDED.meta_json,
      sort_order = EXCLUDED.sort_order,
      updated_at = now()`;
}

// ========== 服务层 ==========

export interface PoolStore {
  listPools(): Promise<PoolRecord[]>;
  getPool(poolId: string): Promise<PoolRecord | null>;
  listPoolNodes(poolId: string, options?: PoolNodeListOptions): Promise<PoolNode[]>;
  countPoolNodes(poolId: string, options?: { enabledOnly?: boolean }): Promise<number>;
  replacePoolNodes(
    poolId: string,
    nodes: readonly PoolNodeInput[],
    options?: PoolWriteOptions,
  ): Promise<PoolWriteResult>;
  appendPoolNodes(
    poolId: string,
    nodes: readonly PoolNodeInput[],
    options?: PoolWriteOptions,
  ): Promise<PoolWriteResult>;
  /**
   * Issue #41(规格 POOL_MVP_SPEC 4.2):改池的 URL 过滤规则。body 是未校验的请求体,
   * 在这里严格校验(invalid_filter)。返回更新后重新读出的池。
   */
  updatePoolFilterRules(poolId: string, body: unknown): Promise<PoolRecord>;
}

/**
 * 用给定后端组装池级服务。后端可注入是为了让隔离测试不依赖 Neon;
 * 生产用文件末尾的默认实例。
 */
export function createPoolStore(backend: PoolStoreBackend): PoolStore {
  async function write(
    mode: "replace" | "append",
    poolId: string,
    nodes: readonly PoolNodeInput[],
    options: PoolWriteOptions = {},
  ): Promise<PoolWriteResult> {
    const pid = requirePoolId(poolId);
    if (!backend.enabled) {
      throw new PoolStoreError("no_database", "未设置 DATABASE_URL,无法写入 pool_nodes");
    }

    // 先确认目标池存在:避免 FK 报错难懂,也避免往不存在的池"发布成功"。
    const pool = await backend.getPool(pid);
    if (!pool) {
      throw new PoolStoreError("pool_not_found", `池不存在: ${pid}`);
    }

    const start = mode === "append" ? (await backend.maxPoolNodeSortOrder(pid)) + 1 : 0;
    // P-008: 仅发布路径显式开启;默认关闭以保持 /push 镜像等既有行为不变。
    const filteredInput = options.applyUrlFilter === true
      ? applyUrlFilterToPoolNodeInputs(nodes, pool)
      : { nodes: [...nodes], filtered: 0, active: false };
    const prepared = await preparePoolNodes(pid, filteredInput.nodes, {
      source: options.source,
      batchTag: options.batchTag,
      sortOrderStart: start,
    });

    if (mode === "replace") {
      await backend.replacePoolNodes(pid, prepared.rows);
    } else {
      await backend.appendPoolNodes(pid, prepared.rows);
    }

    return {
      poolId: pid,
      mode,
      received: nodes.length,
      published: prepared.rows.length,
      skipped: prepared.skipped,
      deduped: prepared.deduped,
      filtered: filteredInput.filtered,
      updatedAt: new Date().toISOString(),
    };
  }

  return {
    listPools: () => backend.listPools(),

    getPool: (poolId) => backend.getPool(requirePoolId(poolId)),

    listPoolNodes: (poolId, options) =>
      backend.listPoolNodes(requirePoolId(poolId), resolveListOptions(options)),

    countPoolNodes: (poolId, options) =>
      backend.countPoolNodes(requirePoolId(poolId), { enabledOnly: options?.enabledOnly === true }),

    replacePoolNodes: (poolId, nodes, options) => write("replace", poolId, nodes, options),

    appendPoolNodes: (poolId, nodes, options) => write("append", poolId, nodes, options),

    async updatePoolFilterRules(poolId, body) {
      const pid = requirePoolId(poolId);
      const v = validatePoolFilterPatch(body);
      if (!v.ok) throw new PoolStoreError("invalid_filter", v.error);
      if (!backend.enabled) {
        throw new PoolStoreError("no_database", "未设置 DATABASE_URL,无法修改 pools");
      }
      const updated = await backend.updatePoolFilters(pid, v.patch);
      if (!updated) throw new PoolStoreError("pool_not_found", `池不存在: ${pid}`);
      const pool = await backend.getPool(pid);
      // 刚更新完又读不到,只可能是并发删除;按不存在处理。
      if (!pool) throw new PoolStoreError("pool_not_found", `池不存在: ${pid}`);
      return pool;
    },
  };
}

/** 生产用的默认实例(Neon 后端)。路由默认用它,测试可注入别的 PoolStore。 */
export const defaultPoolStore: PoolStore = createPoolStore(makeNeonPoolBackend());
const defaultStore = defaultPoolStore;

export const listPools = (): Promise<PoolRecord[]> => defaultStore.listPools();
export const getPool = (poolId: string): Promise<PoolRecord | null> =>
  defaultStore.getPool(poolId);
export const listPoolNodes = (
  poolId: string,
  options?: PoolNodeListOptions,
): Promise<PoolNode[]> => defaultStore.listPoolNodes(poolId, options);
export const countPoolNodes = (
  poolId: string,
  options?: { enabledOnly?: boolean },
): Promise<number> => defaultStore.countPoolNodes(poolId, options);
export const replacePoolNodes = (
  poolId: string,
  nodes: readonly PoolNodeInput[],
  options?: PoolWriteOptions,
): Promise<PoolWriteResult> => defaultStore.replacePoolNodes(poolId, nodes, options);
export const appendPoolNodes = (
  poolId: string,
  nodes: readonly PoolNodeInput[],
  options?: PoolWriteOptions,
): Promise<PoolWriteResult> => defaultStore.appendPoolNodes(poolId, nodes, options);
export const updatePoolFilterRules = (poolId: string, body: unknown): Promise<PoolRecord> =>
  defaultStore.updatePoolFilterRules(poolId, body);
