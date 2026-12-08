// pools.ts — 多池模型(Neon)的 schema/迁移与默认池种子。
//
// P-001 的范围:只建表、建索引、种默认池,**不改任何现有读写路径**
// (/config /push /l/... /free/pool /free/verify /switch 行为不变)。
// 后面的 P-002 起再在 poolId 维度上加读写服务层。
//
// 幂等性(可以反复执行):
//   - 全部 CREATE TABLE/INDEX ... IF NOT EXISTS;
//   - 种子用 ON CONFLICT (id) DO NOTHING —— 已存在的池(包括运营改过的)一律不动;
//   - 不 DROP / TRUNCATE / DELETE,不碰现有 nodes / free_node / app_settings 表。
//
// 手工执行迁移:
//   deno run --allow-env --allow-net pools.ts
// 或从后台/其它模块调用 initPools()。

import { neon } from "jsr:@neon/serverless";

const DATABASE_URL = Deno.env.get("DATABASE_URL") ?? "";
export const poolsEnabled = !!DATABASE_URL;
// deno-lint-ignore no-explicit-any
const sql: any = poolsEnabled ? neon(DATABASE_URL) : null;

export type PoolKind = "paid" | "free" | "custom";
export type PoolRole = "primary" | "backup" | "candidate" | "internal";
export type PoolPublishMode = "manual" | "spigot" | "harvest" | "system";

/** 初始种子。字段语义见 POOL_MVP_SPEC 4.1。 */
export interface PoolSeed {
  id: string;
  name: string;
  kind: PoolKind;
  role: PoolRole;
  priority: number;
  enabled: boolean;
  subscribeEnabled: boolean;
  publishMode?: PoolPublishMode;
}

/**
 * v0 默认池。priority 越小越靠前(订阅合并时 paid-primary 先于 free-published)。
 * free-candidate 只做候选,不参与订阅输出,所以 subscribe_enabled=false。
 */
export const DEFAULT_POOLS: readonly PoolSeed[] = [
  {
    id: "paid-primary",
    name: "Paid Primary",
    kind: "paid",
    role: "primary",
    priority: 10,
    enabled: true,
    subscribeEnabled: true,
    publishMode: "manual",
  },
  {
    id: "free-published",
    name: "Free Published",
    kind: "free",
    role: "backup",
    priority: 100,
    enabled: true,
    subscribeEnabled: true,
    publishMode: "manual",
  },
  {
    id: "free-candidate",
    name: "Free Candidate",
    kind: "free",
    role: "candidate",
    priority: 999,
    enabled: true,
    subscribeEnabled: false,
    publishMode: "manual",
  },
];

let ready = false;

/**
 * 建表 + 建索引。只加不删:以后新增列时在这里补一句
 * `ALTER TABLE ... ADD COLUMN IF NOT EXISTS ...`,不要改老列/删列。
 */
export async function ensurePoolSchema(): Promise<void> {
  if (!sql || ready) return;

  await sql`CREATE TABLE IF NOT EXISTS pools (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    kind              TEXT NOT NULL,
    role              TEXT NOT NULL,
    priority          INTEGER NOT NULL,
    enabled           BOOLEAN NOT NULL DEFAULT true,
    subscribe_enabled BOOLEAN NOT NULL DEFAULT false,
    publish_mode      TEXT NOT NULL DEFAULT 'manual',
    filter_include    JSONB NOT NULL DEFAULT '[]'::jsonb,
    filter_exclude    JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;

  await sql`CREATE TABLE IF NOT EXISTS pool_nodes (
    pool_id    TEXT NOT NULL REFERENCES pools(id) ON DELETE CASCADE,
    uri_hash   TEXT NOT NULL,
    uri        TEXT NOT NULL,
    name       TEXT NOT NULL DEFAULT '',
    protocol   TEXT NOT NULL DEFAULT '',
    enabled    BOOLEAN NOT NULL DEFAULT true,
    source     TEXT NOT NULL DEFAULT 'manual',
    batch_tag  TEXT NOT NULL DEFAULT '',
    meta_json  JSONB NOT NULL DEFAULT '{}'::jsonb,
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (pool_id, uri_hash)
  )`;

  // 订阅合并按 enabled + subscribe_enabled + priority 选池;P-007 会用到。
  await sql`CREATE INDEX IF NOT EXISTS idx_pools_subscribe
    ON pools (enabled, subscribe_enabled, priority)`;
  // 单个池的节点读取:启用过滤 + 展示顺序。
  await sql`CREATE INDEX IF NOT EXISTS idx_pool_nodes_enabled
    ON pool_nodes (pool_id, enabled, sort_order)`;
  // 按更新时间做增量/管理查询。
  await sql`CREATE INDEX IF NOT EXISTS idx_pool_nodes_updated
    ON pool_nodes (pool_id, updated_at DESC)`;

  ready = true;
}

export interface InitPoolsResult {
  ok: boolean;
  msg: string;
  /** 本次真正插入的种子行数(已存在的不计)。 */
  seeded: number;
}

/**
 * 建 schema 并种默认池。可重复调用:已存在的池保持原样。
 * 没配 DATABASE_URL 时返回 ok=false,不抛异常(与 db.ts / free/store.ts 的降级一致)。
 */
export async function initPools(): Promise<InitPoolsResult> {
  if (!sql) {
    return { ok: false, msg: "未设置 DATABASE_URL，无法初始化 pools", seeded: 0 };
  }
  await ensurePoolSchema();

  let seeded = 0;
  for (const p of DEFAULT_POOLS) {
    const rows = await sql`
      INSERT INTO pools (
        id, name, kind, role, priority, enabled, subscribe_enabled, publish_mode
      ) VALUES (
        ${p.id}, ${p.name}, ${p.kind}, ${p.role}, ${p.priority},
        ${p.enabled}, ${p.subscribeEnabled}, ${p.publishMode ?? "manual"}
      )
      ON CONFLICT (id) DO NOTHING
      RETURNING id`;
    seeded += (rows as unknown[]).length;
  }

  return {
    ok: true,
    msg: `pools schema 就绪，新增默认池 ${seeded} 个（已存在的未改动）`,
    seeded,
  };
}

if (import.meta.main) {
  const r = await initPools();
  console.log(r.msg);
  if (!r.ok) Deno.exit(1);
}
