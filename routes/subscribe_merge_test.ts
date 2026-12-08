import { mergeSubscribeNodeUris, SUBSCRIBE_MERGE_CAP } from "./subscribe.ts";

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  want: ${JSON.stringify(want)}\n  got:  ${JSON.stringify(got)}`);
  }
}

Deno.test("subscribe merge: priority ASC + id ASC, enabled+subscribeEnabled only", () => {
  const got = mergeSubscribeNodeUris([
    { pool: { id: "free-published", priority: 100, enabled: true, subscribeEnabled: true }, nodes: [{ uri: "vless://free", uriHash: "h-free" }] },
    { pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true }, nodes: [{ uri: "vless://paid", uriHash: "h-paid" }] },
    { pool: { id: "zzz", priority: 5, enabled: true, subscribeEnabled: false }, nodes: [{ uri: "vless://off", uriHash: "h-off" }] },
    { pool: { id: "aaa", priority: 10, enabled: false, subscribeEnabled: true }, nodes: [{ uri: "vless://disabled", uriHash: "h-disabled" }] },
  ]);
  eq(got, ["vless://paid", "vless://free"], "paid before free; disabled/subscribe-disabled excluded");
});

Deno.test("subscribe merge: dedupe by uri_hash primary wins and within pool", () => {
  const got = mergeSubscribeNodeUris([
    { pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true }, nodes: [
      { uri: "vless://a#paid", uriHash: "same" },
      { uri: "vless://a#dup-in-same-pool", uriHash: "same" },
      { uri: "vless://b", uriHash: "b" },
    ] },
    { pool: { id: "free-published", priority: 100, enabled: true, subscribeEnabled: true }, nodes: [
      { uri: "vless://a#free-copy", uriHash: "same" },
      { uri: "vless://c", uriHash: "c" },
    ] },
  ]);
  eq(got, ["vless://a#paid", "vless://b", "vless://c"], "primary wins; within-pool deduped");
});

Deno.test("subscribe merge: caps at 99 after dedupe", () => {
  const nodes = Array.from({ length: 120 }, (_, i) => ({ uri: `vless://n${i}`, uriHash: `h${i}` }));
  // include duplicates that should not consume cap
  const withDup = nodes.flatMap((n, i) => i < 10 ? [n, { uri: n.uri + "#dup", uriHash: n.uriHash }] : [n]);
  const got = mergeSubscribeNodeUris([
    { pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true }, nodes: withDup },
  ]);
  eq(got.length, SUBSCRIBE_MERGE_CAP, "cap should be 99");
  eq(got[0], "vless://n0", "first kept");
  eq(got[98], "vless://n98", "99th kept");
  eq(got.includes("vless://n99"), false, "100th dropped");
});