// store_migrate.ts — 一次性把 Deno KV 数据导入 Neon（可重复执行）。
// 目标：先把 KV 数据复制到 Neon，方便后续切换存储，减少 Deno KV 绑定。
// 注意：这里只做导入/复制，不删除 KV 原数据，不切换线上读写逻辑。

import { neon } from "jsr:@neon/serverless";
import { getLogState, getNodes, getNodesUpdated, getServiceState, listDevices } from "./kv.ts";
import { NODE_HISTORY } from "./config.ts";

const DATABASE_URL = Deno.env.get("DATABASE_URL") ?? "";
// deno-lint-ignore no-explicit-any
const sql: any = DATABASE_URL ? (neon(DATABASE_URL) as any) : null;

let ready = false;
async function ensureTables() {
  if (!sql || ready) return;
  await sql`CREATE TABLE IF NOT EXISTS access_log (
    seq BIGINT PRIMARY KEY,
    username TEXT NOT NULL,
    ts TIMESTAMPTZ NOT NULL,
    ip TEXT,
    ua TEXT
  )`;
  await sql`ALTER TABLE access_log ADD COLUMN IF NOT EXISTS tag TEXT`;
  await sql`ALTER TABLE access_log ADD COLUMN IF NOT EXISTS hwid TEXT`;

  await sql`CREATE TABLE IF NOT EXISTS kv_devices (
    username TEXT PRIMARY KEY,
    id TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT true,
    note TEXT NOT NULL DEFAULT '',
    format TEXT,
    created_at BIGINT,
    last_seen BIGINT,
    hits INTEGER NOT NULL DEFAULT 0
  )`;
  await sql`CREATE TABLE IF NOT EXISTS kv_nodes_state (
    singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
    nodes TEXT NOT NULL DEFAULT '',
    updated_at BIGINT NOT NULL DEFAULT 0
  )`;
  await sql`CREATE TABLE IF NOT EXISTS kv_nodes_history (
    seq BIGINT PRIMARY KEY,
    content TEXT NOT NULL
  )`;
  await sql`CREATE TABLE IF NOT EXISTS kv_service_state (
    singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
    up BOOLEAN NOT NULL DEFAULT true,
    changed_at BIGINT NOT NULL DEFAULT 0
  )`;
  await sql`CREATE TABLE IF NOT EXISTS kv_mail_flags (
    quarter TEXT PRIMARY KEY,
    sent BOOLEAN NOT NULL DEFAULT true
  )`;
  await sql`CREATE TABLE IF NOT EXISTS kv_log_state (
    singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
    log_seq BIGINT NOT NULL DEFAULT 0,
    flushed_seq BIGINT NOT NULL DEFAULT 0
  )`;
  ready = true;
}

export async function importKvToNeon(): Promise<{ ok: boolean; msg: string }> {
  if (!sql) return { ok: false, msg: "未设置 DATABASE_URL，无法导入 Neon" };
  await ensureTables();

  const devices = await listDevices();
  for (const d of devices) {
    await sql`INSERT INTO kv_devices (username,id,enabled,note,format,created_at,last_seen,hits)
      VALUES (${d.username}, ${d.id}, ${!!d.enabled}, ${d.note ?? ""}, ${d.format ?? null},
              ${d.created ?? 0}, ${d.lastSeen ?? 0}, ${d.hits ?? 0})
      ON CONFLICT (username) DO UPDATE SET
        id=EXCLUDED.id, enabled=EXCLUDED.enabled, note=EXCLUDED.note, format=EXCLUDED.format,
        created_at=EXCLUDED.created_at, last_seen=EXCLUDED.last_seen, hits=EXCLUDED.hits`;
  }

  const nodes = await getNodes();
  const updated = await getNodesUpdated();
  await sql`INSERT INTO kv_nodes_state (singleton,nodes,updated_at) VALUES (true, ${nodes}, ${updated})
    ON CONFLICT (singleton) DO UPDATE SET nodes=EXCLUDED.nodes, updated_at=EXCLUDED.updated_at`;

  // 历史：当前 kv.ts 没有导出原始历史读取接口，这里先把当前 nodes 快照写入一条（幂等）。
  // 如需完整历史迁移，需要再扩展 kv.ts 导出历史条目。
  if (nodes) {
    const seq = updated || Date.now();
    await sql`INSERT INTO kv_nodes_history (seq,content) VALUES (${seq}, ${nodes})
      ON CONFLICT (seq) DO NOTHING`;
  }
  await sql`DELETE FROM kv_nodes_history WHERE seq NOT IN (
    SELECT seq FROM kv_nodes_history ORDER BY seq DESC LIMIT ${NODE_HISTORY}
  )`;

  const svc = await getServiceState();
  await sql`INSERT INTO kv_service_state (singleton,up,changed_at) VALUES (true, ${svc.up}, ${svc.changedAt ?? 0})
    ON CONFLICT (singleton) DO UPDATE SET up=EXCLUDED.up, changed_at=EXCLUDED.changed_at`;

  // 导入季度邮件标记（扫描近几年，避免全表扫描不确定 key 空间）。
  const quarters: string[] = [];
  for (let y = 2024; y <= 2030; y++) for (let q = 1; q <= 4; q++) quarters.push(`${y}-Q${q}`);
  const kv = await Deno.openKv();
  try {
    for (const q of quarters) {
      const sent = (await kv.get(["sent", q])).value === true;
      if (sent) {
        await sql`INSERT INTO kv_mail_flags (quarter,sent) VALUES (${q}, true)
          ON CONFLICT (quarter) DO UPDATE SET sent=true`;
      }
    }

    const st = await getLogState();
    await sql`INSERT INTO kv_log_state (singleton,log_seq,flushed_seq) VALUES (true, ${st.logSeq}, ${st.flushedSeq})
      ON CONFLICT (singleton) DO UPDATE SET log_seq=EXCLUDED.log_seq, flushed_seq=EXCLUDED.flushed_seq`;

    // 复制 KV 中仍存在的日志缓冲到 access_log（幂等）。
    let importedLogs = 0;
    for await (const e of kv.list<Record<string, unknown>>({ prefix: ["log"] })) {
      const seq = Number(e.key[1]);
      const v = e.value ?? {};
      if (!Number.isFinite(seq)) continue;
      await sql`INSERT INTO access_log (seq, username, ts, ip, ua, tag, hwid)
        VALUES (${seq}, ${String(v.username ?? "")}, to_timestamp(${Number(v.ts ?? Date.now()) / 1000}),
                ${String(v.ip ?? "")}, ${String(v.ua ?? "")}, ${String(v.tag ?? "")}, ${String(v.hwid ?? "")})
        ON CONFLICT (seq) DO NOTHING`;
      importedLogs++;
    }
    return { ok: true, msg: `已导入 Neon: 设备 ${devices.length} 台, 节点 ${nodes ? "有" : "空"}, 日志缓冲 ${importedLogs} 条。` };
  } finally {
    kv.close();
  }
}

export async function neonKvStatus(): Promise<string> {
  if (!sql) return "未设置 DATABASE_URL";
  await ensureTables();
  const d = await sql`SELECT count(*)::int AS n FROM kv_devices`;
  const n = await sql`SELECT length(nodes)::int AS len, updated_at::bigint AS updated_at FROM kv_nodes_state WHERE singleton=true`;
  const h = await sql`SELECT count(*)::int AS n FROM kv_nodes_history`;
  const s = await sql`SELECT count(*)::int AS n FROM kv_service_state`;
  const m = await sql`SELECT count(*)::int AS n FROM kv_mail_flags`;
  return `devices=${d[0]?.n ?? 0}, nodes=${(n[0]?.len ?? 0) > 0 ? "yes" : "no"}, history=${h[0]?.n ?? 0}, service=${s[0]?.n ?? 0}, mail_flags=${m[0]?.n ?? 0}`;
}
