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

Deno.test("subscribe merge: empty URL rules are a no-op (default off compatibility)", () => {
  const nodes = [
    { uri: "vless://a#1", uriHash: "a" },
    { uri: "ss://b#2", uriHash: "b" },
  ];
  const withEmptyRules = mergeSubscribeNodeUris([
    {
      pool: {
        id: "paid-primary",
        priority: 10,
        enabled: true,
        subscribeEnabled: true,
        filterInclude: [],
        filterExclude: [],
      },
      nodes,
    },
  ]);
  const withoutRules = mergeSubscribeNodeUris([
    { pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true }, nodes },
  ]);
  eq(withEmptyRules, withoutRules, "no rules => identical output");
  eq(withEmptyRules, ["vless://a#1", "ss://b#2"], "all nodes kept");
});

Deno.test("subscribe merge: include rules filter before dedupe/cap, order preserved", () => {
  const nodes = [
    { uri: "vless://keep-1.example.com#1", uriHash: "k1" },
    { uri: "vless://drop.net#2", uriHash: "d2" },
    { uri: "vless://KEEP-2.example.com#3", uriHash: "k3" }, // case-insensitive
    { uri: "trojan://drop.org#4", uriHash: "d4" },
    { uri: "vless://keep-3.example.com#5", uriHash: "k5" },
  ];
  const got = mergeSubscribeNodeUris([
    {
      pool: {
        id: "paid-primary",
        priority: 10,
        enabled: true,
        subscribeEnabled: true,
        filterInclude: ["*example.com*"],
      },
      nodes,
    },
  ]);
  eq(
    got,
    ["vless://keep-1.example.com#1", "vless://KEEP-2.example.com#3", "vless://keep-3.example.com#5"],
    "only included nodes kept, in pool order",
  );
});

Deno.test("subscribe merge: filtered-out primary node does not claim uri_hash (lower-priority wins)", () => {
  const got = mergeSubscribeNodeUris([
    {
      pool: {
        id: "paid-primary",
        priority: 10,
        enabled: true,
        subscribeEnabled: true,
        filterExclude: ["*#bad-primary*"],
      },
      nodes: [
        { uri: "vless://same#bad-primary", uriHash: "same" },
        { uri: "vless://paid-ok#paid", uriHash: "paid-ok" },
      ],
    },
    {
      pool: { id: "free-published", priority: 100, enabled: true, subscribeEnabled: true },
      nodes: [{ uri: "vless://same#free-copy", uriHash: "same" }],
    },
  ]);
  eq(
    got,
    ["vless://paid-ok#paid", "vless://same#free-copy"],
    "excluded primary node must not block the free copy",
  );
});

Deno.test("subscribe merge: filtering happens before cap (removed nodes do not consume 99)", () => {
  const nodes = [
    ...Array.from({ length: 100 }, (_, i) => ({ uri: `vless://keep-${i}#k${i}`, uriHash: `k${i}` })),
    ...Array.from({ length: 30 }, (_, i) => ({ uri: `vless://drop-${i}#d${i}`, uriHash: `d${i}` })),
  ];
  const got = mergeSubscribeNodeUris([
    {
      pool: {
        id: "paid-primary",
        priority: 10,
        enabled: true,
        subscribeEnabled: true,
        filterInclude: ["*keep-*"],
      },
      nodes,
    },
  ]);
  eq(got.length, SUBSCRIBE_MERGE_CAP, "cap still 99");
  eq(got[0], "vless://keep-0#k0", "first kept");
  eq(got[98], "vless://keep-98#k98", "99th kept");
  eq(got.includes("vless://keep-99#k99"), false, "cap trims included nodes after filtering");
  eq(got.some((u) => u.includes("drop-")), false, "filtered nodes never appear");
});