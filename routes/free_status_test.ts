// routes/free_status_test.ts — GET /free/status 的鉴权和无库行为(不连 Neon)。
// 跑: deno test -A --unstable-kv routes/free_status_test.ts
import { freeStatusBody, handleFreeStatus } from "./free.ts";
import { assessHarvest } from "../free/health.ts";
import type { PoolStats } from "../free/store.ts";

Deno.env.set("PUSH_KEY", "test-key");

function eq(got: unknown, want: unknown, msg: string) {
  if (got !== want) throw new Error(`${msg}\n  期望: ${want}\n  实际: ${got}`);
}
const req = (key?: string, method = "GET") =>
  new Request("http://x/free/status", { method, headers: key ? { authorization: `Bearer ${key}` } : {} });

Deno.test("/free/status:没带或带错 PUSH_KEY → 401", async () => {
  eq((await handleFreeStatus(req())).status, 401, "没带");
  eq((await handleFreeStatus(req("wrong"))).status, 401, "带错");
});

Deno.test("/free/status:只收 GET", async () => {
  eq((await handleFreeStatus(req("test-key", "POST"))).status, 405, "POST");
});

Deno.test({
  name: "/free/status:没配 DATABASE_URL → 503,说清原因",
  ignore: !!Deno.env.get("DATABASE_URL"),
  fn: async () => {
    const r = await handleFreeStatus(req("test-key"));
    eq(r.status, 503, "status");
    eq((await r.text()).includes("DATABASE_URL"), true, "message");
  },
});

Deno.test("/free/status 响应体不含 `://`(不泄露节点 URI,源报错里的 URL 也被抹掉)", () => {
  const health = assessHarvest([
    { ts: "2026-12-09T11:00:00Z", source: "a", ok: true, parsed: 3, kept: 3, err: "" },
    {
      ts: "2026-12-09T11:01:00Z",
      source: "b",
      ok: false,
      parsed: 0,
      kept: 0,
      err: "error sending request for url (https://example.invalid/sub.txt)",
    },
  ], ["a", "b"], new Date("2026-12-09T12:00:00Z"));
  const stats: PoolStats = {
    total: 3,
    creds: 2,
    byProto: [{ proto: "vless", n: 3 }],
    bySource: [{ source: "a", n: 3, last: "12-09 11:00" }],
    // recent 里的东西不应该出现在响应里
    recent: [{ ts: "12-09 11:00", source: "a", ok: true, parsed: 3, kept: 3, err: "vless://uuid@1.2.3.4:443" }],
  };
  const body = JSON.stringify(freeStatusBody(stats, health, new Date("2026-12-09T12:00:00Z")));
  eq(body.includes("://"), false, "响应里出现了 ://: " + body);
  eq(body.includes("<url>"), true, "源报错里的 URL 应被替换成 <url>");
  eq(health.state, "degraded", "state");
});
