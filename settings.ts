// settings.ts — 应用配置存 Neon（单行表），减少对 Deno env 的依赖。
// 只保留 DATABASE_URL 作为连接 Neon 的引导变量（任何平台部署都需要一个 DB 连接串）。
// 其它配置优先从 Neon app_settings 读取；若表/行不存在则回退到 Deno env（便于首次迁移）。

import { neon } from "jsr:@neon/serverless";

const DATABASE_URL = Deno.env.get("DATABASE_URL") ?? "";
// deno-lint-ignore no-explicit-any
const sql: any = DATABASE_URL ? (neon(DATABASE_URL) as any) : null;

export type AppSettings = {
  seed: string;
  pushKey: string;
  resendApiKey: string;
  adminEmail: string;
  mailFrom: string;
  pushUrl: string;
  spigotMaxNodes: number;
  spigotMaxDelay: number;
  spigotMinKeep: number;
  spigotGeoipStrict: boolean;
};

let ready = false;
let cache: { value: AppSettings; at: number } | null = null;
const CACHE_MS = 30_000;

function env(name: string): string {
  return Deno.env.get(name) ?? "";
}
function envInt(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}
function envBool(name: string, fallback: boolean): boolean {
  const raw = Deno.env.get(name);
  if (!raw) return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return fallback;
}

function fromEnv(): AppSettings {
  return {
    seed: env("SEED"),
    pushKey: env("PUSH_KEY"),
    resendApiKey: env("RESEND_API_KEY"),
    adminEmail: env("ADMIN_EMAIL"),
    mailFrom: env("MAIL_FROM") || "onboarding@resend.dev",
    pushUrl: env("PUSH_URL"),
    spigotMaxNodes: envInt("SPIGOT_MAX_NODES", 100),
    spigotMaxDelay: envInt("SPIGOT_MAX_DELAY", 800),
    spigotMinKeep: envInt("SPIGOT_MIN_KEEP", 10),
    spigotGeoipStrict: envBool("SPIGOT_GEOIP_STRICT", false),
  };
}

function merge(primary: Partial<AppSettings> | null, fallback: AppSettings): AppSettings {
  const p = primary ?? {};
  const pick = (v: string | undefined, fb: string) => (v && v.length > 0 ? v : fb);
  const pickNum = (v: number | undefined, fb: number) => (typeof v === "number" && Number.isFinite(v) ? v : fb);
  const pickBool = (v: boolean | undefined, fb: boolean) => (typeof v === "boolean" ? v : fb);
  return {
    seed: pick(p.seed, fallback.seed),
    pushKey: pick(p.pushKey, fallback.pushKey),
    resendApiKey: pick(p.resendApiKey, fallback.resendApiKey),
    adminEmail: pick(p.adminEmail, fallback.adminEmail),
    mailFrom: pick(p.mailFrom, fallback.mailFrom),
    pushUrl: pick(p.pushUrl, fallback.pushUrl),
    spigotMaxNodes: pickNum(p.spigotMaxNodes, fallback.spigotMaxNodes),
    spigotMaxDelay: pickNum(p.spigotMaxDelay, fallback.spigotMaxDelay),
    spigotMinKeep: pickNum(p.spigotMinKeep, fallback.spigotMinKeep),
    spigotGeoipStrict: pickBool(p.spigotGeoipStrict, fallback.spigotGeoipStrict),
  };
}

async function ensureTable() {
  if (!sql || ready) return;
  await sql`CREATE TABLE IF NOT EXISTS app_settings (
    singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
    seed TEXT NOT NULL DEFAULT '',
    push_key TEXT NOT NULL DEFAULT '',
    resend_api_key TEXT NOT NULL DEFAULT '',
    admin_email TEXT NOT NULL DEFAULT '',
    mail_from TEXT NOT NULL DEFAULT 'onboarding@resend.dev',
    push_url TEXT NOT NULL DEFAULT '',
    spigot_max_nodes INTEGER NOT NULL DEFAULT 100,
    spigot_max_delay INTEGER NOT NULL DEFAULT 800,
    spigot_min_keep INTEGER NOT NULL DEFAULT 10,
    spigot_geoip_strict BOOLEAN NOT NULL DEFAULT false,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  ready = true;
}

async function readDb(): Promise<Partial<AppSettings> | null> {
  if (!sql) return null;
  await ensureTable();
  const rows = await sql`
    SELECT seed, push_key, resend_api_key, admin_email, mail_from, push_url,
           spigot_max_nodes, spigot_max_delay, spigot_min_keep, spigot_geoip_strict
    FROM app_settings WHERE singleton = true LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    seed: String(row.seed ?? ""),
    pushKey: String(row.push_key ?? ""),
    resendApiKey: String(row.resend_api_key ?? ""),
    adminEmail: String(row.admin_email ?? ""),
    mailFrom: String(row.mail_from ?? ""),
    pushUrl: String(row.push_url ?? ""),
    spigotMaxNodes: Number(row.spigot_max_nodes ?? 100),
    spigotMaxDelay: Number(row.spigot_max_delay ?? 800),
    spigotMinKeep: Number(row.spigot_min_keep ?? 10),
    spigotGeoipStrict: !!row.spigot_geoip_strict,
  };
}

export async function getAppSettings(opts?: { fresh?: boolean }): Promise<AppSettings> {
  const now = Date.now();
  if (!opts?.fresh && cache && now - cache.at < CACHE_MS) return cache.value;
  const envFallback = fromEnv();
  try {
    const db = await readDb();
    const value = merge(db, envFallback);
    cache = { value, at: now };
    return value;
  } catch {
    // DB 不可用时回退 env，保证已有部署不因迁移中断。
    cache = { value: envFallback, at: now };
    return envFallback;
  }
}

export function invalidateSettingsCache() {
  cache = null;
}

export async function importEnvSettingsToNeon(): Promise<{ ok: boolean; msg: string }> {
  if (!sql) return { ok: false, msg: "未设置 DATABASE_URL，无法写入 Neon" };
  await ensureTable();
  const s = fromEnv();
  await sql`INSERT INTO app_settings (
      singleton, seed, push_key, resend_api_key, admin_email, mail_from, push_url,
      spigot_max_nodes, spigot_max_delay, spigot_min_keep, spigot_geoip_strict, updated_at
    ) VALUES (
      true, ${s.seed}, ${s.pushKey}, ${s.resendApiKey}, ${s.adminEmail}, ${s.mailFrom}, ${s.pushUrl},
      ${s.spigotMaxNodes}, ${s.spigotMaxDelay}, ${s.spigotMinKeep}, ${s.spigotGeoipStrict}, now()
    )
    ON CONFLICT (singleton) DO UPDATE SET
      seed=EXCLUDED.seed,
      push_key=EXCLUDED.push_key,
      resend_api_key=EXCLUDED.resend_api_key,
      admin_email=EXCLUDED.admin_email,
      mail_from=EXCLUDED.mail_from,
      push_url=EXCLUDED.push_url,
      spigot_max_nodes=EXCLUDED.spigot_max_nodes,
      spigot_max_delay=EXCLUDED.spigot_max_delay,
      spigot_min_keep=EXCLUDED.spigot_min_keep,
      spigot_geoip_strict=EXCLUDED.spigot_geoip_strict,
      updated_at=now()`;
  invalidateSettingsCache();
  return { ok: true, msg: "已把当前环境变量配置导入 Neon(app_settings)。之后可逐步清理 Deno env（保留 DATABASE_URL）。" };
}

export async function getSettingsStatus(): Promise<{ ok: boolean; msg: string }> {
  if (!sql) return { ok: false, msg: "未设置 DATABASE_URL（这是唯一必须保留的环境变量）" };
  await ensureTable();
  const rows = await sql`SELECT seed, push_key, resend_api_key, admin_email, mail_from, push_url, updated_at
    FROM app_settings WHERE singleton=true LIMIT 1`;
  const row = rows[0];
  if (!row) return { ok: true, msg: "Neon app_settings: 无数据（当前会回退到 Deno env）" };
  const has = (v: unknown) => typeof v === "string" && v.length > 0;
  return {
    ok: true,
    msg: `Neon app_settings: seed=${has(row.seed) ? "yes" : "no"}, push_key=${has(row.push_key) ? "yes" : "no"}, resend=${has(row.resend_api_key) ? "yes" : "no"}, admin_email=${has(row.admin_email) ? "yes" : "no"}, push_url=${has(row.push_url) ? "yes" : "no"}, updated_at=${row.updated_at ?? ""}`,
  };
}
