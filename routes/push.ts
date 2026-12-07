// routes/push.ts — 节点池的读写口，给自动流程 / rClash 用。
//
//   POST /push   推一整批节点正文（覆盖式，自带历史版本）
//   GET  /push   把当前池子原样取走
//
// 鉴权用 PUSH_KEY。
//
// GET 是给 rClash 的"拉走 → 合并 → 分发"用的。为什么不直接读订阅接口：
// 这些链接经历过协议清洗、伪装剥离、停用过滤，用户去后台拿的是**加工后的结果**。
// 但分发器要拿**原文**的池子（同名节点里只换 vless，合并去重后，别的协议就凭空没了）。
// 而且要连 #OFF# 前缀原样带走，停用也必须停用的，一字节不改。

import { getNodes, getNodesUpdated, saveNodes } from "../kv.ts";
import { getAppSettings } from "../settings.ts";

/** 把 KV 里的东西一拆（base64 或明文）变原样一行行的正文。 */
function toLines(raw: string): string[] {
  const t = (raw ?? "").trim();
  if (!t) return [];
  if (/^(vmess|vless|trojan|anytls|ss|ssr):\/\//i.test(t) || t.startsWith("#OFF# ")) {
    return t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }
  try {
    return atob(t).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }
}

export async function handlePush(req: Request, url?: URL): Promise<Response> {
  const s = await getAppSettings();
  // 鉴权:Authorization: Bearer <PUSH_KEY>
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "").trim();
  if (!s.pushKey || token !== s.pushKey) {
    return new Response("Unauthorized", { status: 401 });
  }

  // ---- 拉走当前池子 ----
  if (req.method === "GET") {
    const lines = toLines(await getNodes());
    const updatedAt = await getNodesUpdated();
    const format = url?.searchParams.get("format") ?? "uris";

    if (format === "json") {
      return new Response(
        JSON.stringify({
          updatedAt,
          count: lines.filter((l) => !l.startsWith("#OFF# ")).length,
          nodes: lines.map((l) =>
            l.startsWith("#OFF# ")
              ? { uri: l.slice("#OFF# ".length), disabled: true }
              : { uri: l, disabled: false }
          ),
        }, null, 2),
        { headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }

    const text = lines.join("\n") + (lines.length ? "\n" : "");
    if (format === "base64") {
      return new Response(btoa(text), { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } });
  }

  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  const body = (await req.text()).trim();
  if (!body) return new Response("Empty body", { status: 400 });

  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return new Response("No nodes", { status: 400 });

  await saveNodes(body);

  return new Response(
    JSON.stringify({ ok: true, count: lines.length, at: new Date().toISOString() }),
    { headers: { "content-type": "application/json; charset=utf-8" } },
  );
}
