// routes/switch.ts — 总服务开关的远程接口，给 rClash 用。
//
//   GET  /switch   看当前状态
//   POST /switch   切换   body: {"up": true|false}
//
// 鉴权同 PUSH_KEY(Bearer)。

import { getServiceState, setServiceUp } from "../kv.ts";
import { getAppSettings } from "../settings.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export async function handleSwitch(req: Request): Promise<Response> {
  const s = await getAppSettings();
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!s.pushKey || token !== s.pushKey) {
    return new Response("Unauthorized", { status: 401 });
  }

  if (req.method === "GET") {
    return json(await getServiceState());
  }

  if (req.method === "POST") {
    let up: unknown;
    try {
      up = (await req.json())?.up;
    } catch {
      return json({ error: "body 不是 JSON" }, 400);
    }
    if (typeof up !== "boolean") {
      return json({ error: 'up 必须是 true 或 false（布尔值，不是字符串）' }, 400);
    }
    return json(await setServiceUp(up));
  }

  return new Response("Method Not Allowed", { status: 405 });
}
