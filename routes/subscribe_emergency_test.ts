// 2026-12-11:订阅合并的时间戳节点被 99 上限砍掉 + /1 应急链接。
import { handleSubscribe, mergeSubscribeNodeUris, pickEmergencyNodes, SUBSCRIBE_MERGE_CAP } from "./subscribe.ts";
import { addDevice, getDevice, saveNodes, setServiceUp } from "../kv.ts";

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  want: ${JSON.stringify(want)}\n  got:  ${JSON.stringify(got)}`);
  }
}

const MARKER = "vless://00000000-0000-0000-0000-000000000000@127.0.0.1:1?encryption=none&security=none&type=tcp#stamp";
const paid = (uris: string[]) => ({
  pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true },
  nodes: uris.map((uri, i) => ({ uri, uriHash: "h" + i })),
});
const real = (n: number) => Array.from({ length: n }, (_, i) => `vless://u${i}@10.0.0.${i}:443?security=tls#US_${i}`);

Deno.test("合并:Mac mini 推 100 条 + 时间戳,时间戳不再被 99 上限砍掉,放在最后", () => {
  const out = mergeSubscribeNodeUris([paid([...real(100), MARKER])]);
  eq(out.length, SUBSCRIBE_MERGE_CAP + 1, "99 条真节点 + 1 条时间戳");
  eq(out[out.length - 1], MARKER, "时间戳在最后");
  eq(out.filter((u) => u === MARKER).length, 1, "只有一条时间戳");
});

Deno.test("合并:主力池少、免费池补位时,时间戳也挪到最后,不夹在中间", () => {
  const out = mergeSubscribeNodeUris([
    paid(["vless://p1", MARKER]),
    { pool: { id: "free-published", priority: 100, enabled: true, subscribeEnabled: true }, nodes: [{ uri: "vless://f1", uriHash: "f1" }] },
  ]);
  eq(out, ["vless://p1", "vless://f1", MARKER], "顺序");
});

Deno.test("合并:URL include 规则不会把时间戳过滤掉", () => {
  const src = paid(["vless://a@keep.example:443#a", "vless://b@drop.example:443#b", MARKER]);
  const out = mergeSubscribeNodeUris([{ ...src, pool: { ...src.pool, filterInclude: ["keep.example"] } }]);
  eq(out, ["vless://a@keep.example:443#a", MARKER], "只留 keep + 时间戳");
});

Deno.test("合并:只有时间戳没有真节点 => 空(调用方照旧回退 KV)", () => {
  eq(mergeSubscribeNodeUris([paid([MARKER])]), [], "空");
});

Deno.test("合并:后台加在最前面的节点一定在输出里", () => {
  const out = mergeSubscribeNodeUris([paid(["trojan://new@9.9.9.9:443#web", ...real(100), MARKER])]);
  eq(out[0], "trojan://new@9.9.9.9:443#web", "新节点排第一");
  eq(out.at(-1), MARKER, "时间戳还在");
});

const b64 = (lines: string[]) => btoa(lines.join("\n") + "\n");
const dec = (s: string) => atob(s).split("\n").filter(Boolean);

Deno.test("应急挑选:第一条真节点 + 时间戳", () => {
  eq(dec(pickEmergencyNodes(b64(["vless://best", "trojan://2", MARKER]), "clash")), ["vless://best", MARKER], "clash");
});

Deno.test("应急挑选:格式不支持第一条的协议时,取第一条它能用的(Surge 无 vless、V2Box 无 anytls)", () => {
  const nodes = b64(["vless://v", "anytls://a", "trojan://t", MARKER]);
  eq(dec(pickEmergencyNodes(nodes, "surge")), ["trojan://t", MARKER], "surge");
  eq(dec(pickEmergencyNodes(b64(["anytls://a", "vless://v", MARKER]), "v2box")), ["vless://v", MARKER], "v2box");
});

Deno.test("应急挑选:停用行跳过;没有时间戳只给一条;没有可用节点只给时间戳", () => {
  eq(dec(pickEmergencyNodes(b64(["#OFF# vless://off", "vless://on"]), "base64")), ["vless://on"], "跳过停用");
  eq(dec(pickEmergencyNodes(b64(["vless://v", MARKER]), "surge")), [MARKER], "surge 只有时间戳");
});

// ---- 路由层:真的走 handleSubscribe(KV 路径,无 DATABASE_URL) ----

async function setup() {
  await setServiceUp(true);
  if (!(await getDevice("emtest"))) await addDevice("emtest", "em-test-id", "test", "clash");
  const dev = (await getDevice("emtest"))!;
  await saveNodes(b64([
    "anytls://pw@1.1.1.1:443?sni=a.example#BEST_anytls",
    "vless://11111111-1111-1111-1111-111111111111@2.2.2.2:443?security=tls&sni=b.example&type=tcp#vless2",
    "trojan://pw@3.3.3.3:443?sni=c.example#trojan3",
    MARKER,
  ]));
  return dev;
}
const req = new Request("https://x/");

Deno.test("路由:/l/u/id/{tag}/1 对每种格式都只给 1 条节点 + 时间戳", async () => {
  const dev = await setup();
  const out: Record<string, string> = {};
  for (const tag of ["clash", "openclash", "singbox", "base64", "v2rayn", "v2box", "surge", "quanx", "loon"]) {
    const r = await handleSubscribe(["l", "emtest", dev.id, tag, "1"], req);
    eq(r.status, 200, tag + " status");
    out[tag] = await r.text();
    // base64 系列先解码;其余格式直接按名字数:三条真节点里只能出现一条,时间戳必须在
    const text = ["base64", "v2rayn", "v2box"].includes(tag) ? atob(out[tag].trim()) : out[tag];
    const present = ["BEST_anytls", "vless2", "trojan3"].filter((n) => text.includes(n));
    eq(present.length, 1, tag + " 只含 1 条真节点,实际 " + JSON.stringify(present));
    eq(text.includes("stamp"), true, tag + " 含时间戳");
  }
  eq(["clash", "openclash", "singbox", "base64", "v2rayn"].every((t) => out[t].includes("BEST_anytls") || atob(out[t].trim() || "").includes("BEST_anytls")), true, "支持 anytls 的格式取第一条");
  eq(atob(out.v2box.trim()).includes("vless2"), true, "v2box 跳过 anytls 取 vless");
  eq(out.surge.includes("trojan3"), true, "surge 跳过 vless/anytls 取 trojan");
  await Deno.writeTextFile(Deno.env.get("EMERGENCY_DUMP") ?? "/dev/null", JSON.stringify(out, null, 2));
});

Deno.test("路由:不带标签的 /l/u/id/1 走设备默认格式;/1 以外的第 5 段 404;未知标签 404", async () => {
  const dev = await setup();
  eq((await handleSubscribe(["l", "emtest", dev.id, "1"], req)).status, 200, "默认格式应急");
  eq((await handleSubscribe(["l", "emtest", dev.id, "clash", "2"], req)).status, 404, "/2 404");
  eq((await handleSubscribe(["l", "emtest", dev.id, "nope", "1"], req)).status, 404, "未知标签 404");
  eq((await handleSubscribe(["l", "emtest", "wrong-id", "clash", "1"], req)).status, 404, "错 id 404");
  await setServiceUp(false);
  eq((await handleSubscribe(["l", "emtest", dev.id, "clash", "1"], req)).status, 404, "总开关关了也 404");
  await setServiceUp(true);
});
