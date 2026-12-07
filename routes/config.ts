// routes/config.ts — 用季度 8 位 access code 换 Spigot 客户端配置。
//
// 契约见 Spigot 仓库 docs/CONFIG_AUTH_CODE.md：
// - POST /config，body { "code": "ABCD2345" }
// - 只返回白名单字段；任何失败不回显 code/key/异常细节
// - 鉴权用 auth.ts 的 isValidCode()（季度码），不是 PUSH_KEY

import { neon } from "jsr:@neon/serverless";
import { isValidCode } from "../auth.ts";
import { getAppSettings } from "../settings.ts";

/** 与 auth.ts 的 CHARS 对齐：8 位，去掉 I/O/0/1。 */
const CODE_RE = /^[A-HJ-NP-Z2-9]{8}$/;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

function getSql() {
  const url = Deno.env.get("DATABASE_URL");
  // deno-lint-ignore no-explicit-any
  return url ? (neon(url) as any) : null;
}

// 进程内 best-effort 限流。
const hits = new Map<string, { n: number; at: number }>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const e = hits.get(ip);
  if (!e || now - e.at > 60_000) {
    hits.set(ip, { n: 1, at: now });
    return false;
  }
  e.n += 1;
  return e.n > 20;
}

function configFromSettings(s: Awaited<ReturnType<typeof getAppSettings>>, req: Request) {
  if (!s.pushKey) return null;
  const url = new URL(req.url);
  const pushUrl = s.pushUrl || `${url.origin}/push`;
  return {
    pushUrl,
    pushKey: s.pushKey,
    maxNodes: s.spigotMaxNodes,
    maxDelay: s.spigotMaxDelay,
    minKeep: s.spigotMinKeep,
    geoipStrict: s.spigotGeoipStrict,
  };
}

export async function handleConfig(req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }

  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (rateLimited(ip)) return json({ error: "too many requests" }, 429);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad request" }, 400);
  }

  const rawCode = typeof (body as { code?: unknown })?.code === "string"
    ? (body as { code: string }).code
    : "";
  const code = rawCode.trim().toUpperCase();
  if (!code) return json({ error: "bad request" }, 400);

  // 格式预检挡掉明显乱码；真实有效性以 auth.ts 为准。
  if (!CODE_RE.test(code)) return json({ error: "unauthorized" }, 401);

  try {
    if (!(await isValidCode(code))) return json({ error: "unauthorized" }, 401);
  } catch {
    // 判定过程异常不能泄露“有效/无效”；统一 503。
    return json({ error: "unavailable" }, 503);
  }

  // 1) 兼容旧的 spigot_config 表（若存在且有数据）
  const sql = getSql();
  if (sql) {
    try {
      const rows = await sql`
        SELECT push_url, push_key, max_nodes, max_delay, min_keep, geoip_strict
        FROM spigot_config
        WHERE singleton = true
        LIMIT 1
      `;
      const row = rows[0];
      if (row && row.push_key) {
        return json({
          pushUrl: row.push_url,
          pushKey: row.push_key,
          maxNodes: row.max_nodes,
          maxDelay: row.max_delay,
          minKeep: row.min_keep,
          geoipStrict: row.geoip_strict,
        });
      }
    } catch {
      // DB 不可用/表不存在时回退到 app_settings。
    }
  }

  // 2) 主路径：Neon app_settings（回退 env 由 settings.ts 处理）
  const s = await getAppSettings();
  const fallback = configFromSettings(s, req);
  if (!fallback) return json({ error: "unavailable" }, 503);
  return json(fallback);
}
