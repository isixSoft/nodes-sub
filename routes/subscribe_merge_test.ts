import { type MergePoolSource, mergeSubscribeNodeUris, resolveSubscribeNodes, SUBSCRIBE_MERGE_CAP } from "./subscribe.ts";
import { renderFormat } from "../formats.ts";
import { createPoolStore } from "../pool_store.ts";
import { MemoryBackend, seedPool } from "../pool_store_memory.ts";
import { mirrorLegacyPushToPaidPool, PAID_PRIMARY_POOL_ID, type PaidPoolWriter } from "../push_pool.ts";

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

Deno.test("subscribe merge: equal priority tie-break by id ASC (deterministic)", () => {
  const sources = [
    { pool: { id: "z-pool", priority: 10, enabled: true, subscribeEnabled: true }, nodes: [{ uri: "vless://z", uriHash: "z" }] },
    { pool: { id: "a-pool", priority: 10, enabled: true, subscribeEnabled: true }, nodes: [{ uri: "vless://a", uriHash: "a" }] },
    { pool: { id: "m-pool", priority: 10, enabled: true, subscribeEnabled: true }, nodes: [{ uri: "vless://m", uriHash: "m" }] },
  ];
  eq(mergeSubscribeNodeUris(sources), ["vless://a", "vless://m", "vless://z"], "same priority => id ASC");
  eq(sources.map((s) => s.pool.id), ["z-pool", "a-pool", "m-pool"], "caller input order must not be mutated");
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

Deno.test("subscribe merge: cap 99 applied after cross-pool dedupe", () => {
  eq(SUBSCRIBE_MERGE_CAP, 99, "spec 6.3 hard cap is 99");
  const primary = Array.from({ length: 60 }, (_, i) => ({ uri: `vless://p${i}`, uriHash: `p${i}` }));
  const freeUnique = Array.from({ length: 60 }, (_, i) => ({ uri: `vless://f${i}`, uriHash: `f${i}` }));
  // Lower-priority duplicates must not consume the cap.
  const freeDup = primary.slice(0, 20).map((n) => ({ uri: n.uri + "#dup", uriHash: n.uriHash }));
  const got = mergeSubscribeNodeUris([
    { pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true }, nodes: primary },
    { pool: { id: "free-published", priority: 100, enabled: true, subscribeEnabled: true }, nodes: [...freeDup, ...freeUnique] },
  ]);
  eq(got.length, SUBSCRIBE_MERGE_CAP, "99 unique URIs kept");
  eq(got[0], "vless://p0", "primary first");
  eq(got[59], "vless://p59", "all primary nodes kept");
  eq(got[60], "vless://f0", "free unique nodes fill remaining slots");
  eq(got[98], "vless://f38", "cap lands on the 39th free unique node");
  eq(got.includes("vless://f39"), false, "remaining unique free nodes dropped");
  eq(new Set(got).size, 99, "output has no duplicate URIs");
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

Deno.test("subscribe merge: include substring + exclude wildcard, case-insensitive", () => {
  const got = mergeSubscribeNodeUris([
    {
      pool: {
        id: "paid-primary",
        priority: 10,
        enabled: true,
        subscribeEnabled: true,
        filterInclude: ["EXAMPLE.com"], // plain substring
        filterExclude: ["*bad-host*"], // wildcard
      },
      nodes: [
        { uri: "vless://a@good.example.com:443#ok", uriHash: "ok" },
        { uri: "VLESS://A@GOOD.EXAMPLE.COM:443#upper", uriHash: "upper" },
        { uri: "vless://a@bad-host.example.com:443#bad", uriHash: "bad" },
        { uri: "vless://a@other.net:443#other", uriHash: "other" },
      ],
    },
  ]);
  eq(
    got,
    ["vless://a@good.example.com:443#ok", "VLESS://A@GOOD.EXAMPLE.COM:443#upper"],
    "substring include and wildcard exclude both case-insensitive",
  );
});

Deno.test("subscribe merge: URL rules are per-pool (one pool does not filter another)", () => {
  const got = mergeSubscribeNodeUris([
    {
      pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true },
      nodes: [
        { uri: "ss://paid@x:80#paid-ss", uriHash: "paid-ss" },
        { uri: "vless://paid@y:443#paid-vless", uriHash: "paid-vless" },
      ],
    },
    {
      pool: {
        id: "free-published",
        priority: 100,
        enabled: true,
        subscribeEnabled: true,
        filterExclude: ["ss://*"],
      },
      nodes: [
        { uri: "ss://free@z:80#free-ss", uriHash: "free-ss" },
        { uri: "vless://free@w:443#free-vless", uriHash: "free-vless" },
      ],
    },
  ]);
  eq(
    got,
    ["ss://paid@x:80#paid-ss", "vless://paid@y:443#paid-vless", "vless://free@w:443#free-vless"],
    "paid ss kept (no rules); free uses only its own exclude rule",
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
// ---------- Issue #31: merged result 0 lines => fall back to KV, with one log line ----------

const KV_NODES = btoa("vless://kv-node-1#kv\nss://kv-node-2#kv\n");

async function captureWarn<T>(fn: () => Promise<T>): Promise<{ result: T; warns: string[] }> {
  const warns: string[] = [];
  const orig = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  };
  try {
    return { result: await fn(), warns };
  } finally {
    console.warn = orig;
  }
}

function deps(sources: MergePoolSource[], kvNodes: string) {
  return {
    loadPoolSources: () => Promise.resolve(sources),
    readKvNodes: () => Promise.resolve(kvNodes),
  };
}

Deno.test("subscribe resolve (#31): pool enabled but 0 nodes => KV nodes, logs 'empty'", async () => {
  const { result, warns } = await captureWarn(() =>
    resolveSubscribeNodes(deps([
      { pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true }, nodes: [] },
      { pool: { id: "free-published", priority: 100, enabled: true, subscribeEnabled: true }, nodes: [] },
    ], KV_NODES))
  );
  eq(result, KV_NODES, "empty pool merge must fall back to KV nodes");
  const hits = warns.filter((w) => w.includes("pool merge empty"));
  eq(hits.length, 1, "exactly one fallback log line");
  eq(hits[0].includes("empty") && !hits[0].includes("all-filtered"), true, "reason is 'empty'");
});

Deno.test("subscribe resolve (#31): pool nodes all removed by URL filter => KV nodes, logs 'all-filtered'", async () => {
  const { result, warns } = await captureWarn(() =>
    resolveSubscribeNodes(deps([
      {
        pool: {
          id: "paid-primary",
          priority: 10,
          enabled: true,
          subscribeEnabled: true,
          filterExclude: ["*secret-host*"],
        },
        nodes: [
          { uri: "vless://uuid-secret@secret-host-1:443#a", uriHash: "a" },
          { uri: "trojan://pw-secret@secret-host-2:443#b", uriHash: "b" },
        ],
      },
    ], KV_NODES))
  );
  eq(result, KV_NODES, "all-filtered pool merge must fall back to KV nodes");
  const hits = warns.filter((w) => w.includes("pool merge empty"));
  eq(hits.length, 1, "exactly one fallback log line");
  eq(hits[0].includes("all-filtered"), true, "reason is 'all-filtered'");
  eq(warns.some((w) => w.includes("secret") || w.includes("://")), false, "log must not contain node URIs/secrets");
});

Deno.test("subscribe resolve (#31): KV also empty => same as pre-fix 'no nodes' (empty body, no 500)", async () => {
  const { result } = await captureWarn(() =>
    resolveSubscribeNodes(deps([
      { pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true }, nodes: [] },
    ], ""))
  );
  // Pre-fix output for an empty merge was encodeNodeLines([]) === "".
  eq(result, "", "no nodes anywhere => empty subscription string");
  const res = renderFormat(undefined, result);
  eq(res.status, 200, "rendering empty nodes must not 500");
});

// ---------- Issue #57: pool-load exception => KV fallback, warning must not echo e.message ----------

Deno.test("subscribe resolve (#57): pool load throws => KV nodes, warning has no exception text", async () => {
  const { result, warns } = await captureWarn(() =>
    resolveSubscribeNodes({
      loadPoolSources: () => Promise.reject(new Error("bad row vless://fake-uuid@192.0.2.1:443#x key=FAKE-SECRET-123")),
      readKvNodes: () => Promise.resolve(KV_NODES),
    })
  );
  eq(result, KV_NODES, "pool load exception must fall back to KV nodes");
  const hits = warns.filter((w) => w.includes("fallback to KV"));
  eq(hits.length, 1, "exactly one fallback warning");
  eq(warns.length, 1, "no other warnings");
  eq(hits[0].includes("://"), false, "warning must not contain node URIs");
  eq(hits[0].includes("FAKE-SECRET-123"), false, "warning must not contain secrets from e.message");
  eq(hits[0].includes("Error"), true, "warning carries the exception type");
});

// ---- Issue #53: paid-primary 落后于 KV(镜像失败 / 池是空的)时,付费部分用 KV ----

function decodeLines(b64: string): string[] {
  return b64 ? atob(b64).split("\n").filter(Boolean) : [];
}

const T0 = Date.parse("2026-12-10T00:00:00Z");
const KV_FRESH = {
  content: "vless://kv-a@h1:443#kv-a\n#OFF# vless://kv-off@h2:443#off\ntrojan://kv-b@h3:443#kv-b",
  updatedAt: T0 + 60_000,
};
const FREE_SRC: MergePoolSource = {
  pool: { id: "free-published", priority: 100, enabled: true, subscribeEnabled: true },
  nodes: [{ uri: "ss://free-1#free", uriHash: "f1", updatedAt: new Date(T0).toISOString() }],
};

Deno.test("subscribe resolve (#53): paid-primary older than KV => KV nodes replace the paid part, free kept", async () => {
  const { result, warns } = await captureWarn(() =>
    resolveSubscribeNodes({
      ...deps([
        {
          pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true },
          nodes: [{ uri: "vless://stale@old:443#stale", uriHash: "s", updatedAt: new Date(T0).toISOString() }],
        },
        FREE_SRC,
      ], KV_NODES),
      readKvSnapshot: () => Promise.resolve(KV_FRESH),
    })
  );
  eq(
    decodeLines(result),
    ["vless://kv-a@h1:443#kv-a", "trojan://kv-b@h3:443#kv-b", "ss://free-1#free"],
    "stale paid-primary replaced by KV (disabled #OFF# line dropped), free pool still merged after it",
  );
  const hits = warns.filter((w) => w.includes("paid-primary stale"));
  eq(hits.length, 1, "one log line for the stale paid pool");
  eq(hits.some((w) => w.includes("://")), false, "log must not contain node URIs");
});

Deno.test("subscribe resolve (#53): paid-primary empty but free has nodes => KV paid nodes still served", async () => {
  const { result } = await captureWarn(() =>
    resolveSubscribeNodes({
      ...deps([
        { pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true }, nodes: [] },
        FREE_SRC,
      ], KV_NODES),
      readKvSnapshot: () => Promise.resolve(KV_FRESH),
    })
  );
  eq(
    decodeLines(result),
    ["vless://kv-a@h1:443#kv-a", "trojan://kv-b@h3:443#kv-b", "ss://free-1#free"],
    "empty paid-primary must not leave family with free nodes only",
  );
});

Deno.test("subscribe resolve (#53): paid-primary up to date => pool nodes used as before", async () => {
  const { result, warns } = await captureWarn(() =>
    resolveSubscribeNodes({
      ...deps([
        {
          pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true },
          // 池比 KV 早 3 秒,在容差内(两边时钟不同源),不算落后
          nodes: [{ uri: "vless://pool@p:443#pool", uriHash: "p", updatedAt: new Date(KV_FRESH.updatedAt - 3000).toISOString() }],
        },
        FREE_SRC,
      ], KV_NODES),
      readKvSnapshot: () => Promise.resolve(KV_FRESH),
    })
  );
  eq(decodeLines(result), ["vless://pool@p:443#pool", "ss://free-1#free"], "fresh pool wins");
  eq(warns.some((w) => w.includes("paid-primary stale")), false, "no stale log");
});

Deno.test("subscribe resolve (#53): KV empty => paid-primary kept even if older", async () => {
  const { result } = await captureWarn(() =>
    resolveSubscribeNodes({
      ...deps([
        {
          pool: { id: "paid-primary", priority: 10, enabled: true, subscribeEnabled: true },
          nodes: [{ uri: "vless://pool@p:443#pool", uriHash: "p", updatedAt: new Date(T0).toISOString() }],
        },
      ], ""),
      readKvSnapshot: () => Promise.resolve({ content: "", updatedAt: T0 + 60_000 }),
    })
  );
  eq(decodeLines(result), ["vless://pool@p:443#pool"], "never replace pool nodes with nothing");
});

// ---- Issue #53 根因复现:两种让「池启用但 paid-primary 为空」的路径,修复后订阅都不再丢付费节点 ----


function seededStore() {
  const backend = new MemoryBackend([]);
  const store = createPoolStore(backend);
  const seed = () => {
    backend.pools.set("paid-primary", seedPool("paid-primary", 10));
    backend.pools.set("free-published", seedPool("free-published", 100));
  };
  const loader = async (): Promise<MergePoolSource[] | null> => {
    const pools = (await store.listPools()).filter((p) => p.enabled && p.subscribeEnabled);
    if (pools.length === 0) return null;
    const out: MergePoolSource[] = [];
    for (const pool of pools) out.push({ pool, nodes: await store.listPoolNodes(pool.id, { enabledOnly: true }) });
    return out;
  };
  return { backend, store, seed, loader };
}

const KV_27 = Array.from({ length: 27 }, (_, i) => `trojan://pw@paid-${i}.example.com:443#p${i}`).join("\n");

Deno.test("#53 复现 H1:/push 先种池、再写 paid-primary 失败 => 池启用但为空;订阅仍给 KV 的 27 条", async () => {
  const { store, seed, loader } = seededStore();
  const writer: PaidPoolWriter = {
    enabled: true,
    ready: () => {
      seed(); // initPools() 成功:3 个默认池已建好
      return Promise.resolve();
    },
    replace: () => Promise.reject(new Error("neon timeout")), // 随后写节点失败
  };
  const mirrored = await mirrorLegacyPushToPaidPool(KV_27, { writer });
  eq(mirrored.ok, false, "镜像失败(生产里只记一行 console.warn,POST 仍返回 200)");
  eq((await store.listPools()).length, 2, "但池已经建好且启用");
  eq((await store.listPoolNodes(PAID_PRIMARY_POOL_ID)).length, 0, "paid-primary 是空的");

  // 再让免费池有 1 条:旧代码 + PR 38 下订阅只剩这 1 条免费节点
  await store.replacePoolNodes("free-published", [{ uri: "ss://free@free-1.example.com:8388#free" }]);
  const { result } = await captureWarn(() =>
    resolveSubscribeNodes({
      loadPoolSources: loader,
      readKvNodes: () => Promise.resolve(KV_27),
      readKvSnapshot: () => Promise.resolve({ content: KV_27, updatedAt: Date.now() }),
    })
  );
  const lines = decodeLines(result);
  eq(lines.length, 28, "27 条付费(来自 KV) + 1 条免费");
  eq(lines[27].includes("free-1.example.com"), true, "免费排在最后");
});

Deno.test("#53 复现 H2:单独跑 migrate:pools 只种空池 => 订阅仍给 KV 的 27 条", async () => {
  const { seed, loader } = seededStore();
  seed(); // = deno task migrate:pools(initPools,不写节点)
  const { result } = await captureWarn(() =>
    resolveSubscribeNodes({
      loadPoolSources: loader,
      readKvNodes: () => Promise.resolve(btoa(KV_27 + "\n")),
      readKvSnapshot: () => Promise.resolve({ content: KV_27, updatedAt: Date.now() }),
    })
  );
  eq(decodeLines(result).length, 27, "全部 27 条付费节点");
});

// ---------- P-007 (Issue #55): reading pools throws => fall back to KV, one warning, no URIs/secrets ----------

Deno.test("subscribe resolve (P-007): pool read throws => KV nodes, exactly one 'fallback to KV' warning", async () => {
  let kvReads = 0;
  const { result, warns } = await captureWarn(() =>
    resolveSubscribeNodes({
      loadPoolSources: () => Promise.reject(new Error("pool store unavailable")),
      readKvNodes: () => {
        kvReads++;
        return Promise.resolve(KV_NODES);
      },
    })
  );
  eq(result, KV_NODES, "pool read failure must fall back to KV nodes");
  eq(kvReads, 1, "KV read exactly once");
  eq(warns.length, 1, "exactly one warning in total");
  eq(warns[0].includes("fallback to KV"), true, "warning says 'fallback to KV'");
  eq(warns[0].includes("://"), false, "warning must not contain URIs");
  eq(warns.some((w) => w.includes("kv-node")), false, "warning must not contain KV node content");
});

Deno.test("subscribe resolve (P-007): non-Error throw => KV nodes, one warning without URIs", async () => {
  const { result, warns } = await captureWarn(() =>
    resolveSubscribeNodes({
      loadPoolSources: () => Promise.reject("timeout"),
      readKvNodes: () => Promise.resolve(KV_NODES),
    })
  );
  eq(result, KV_NODES, "string rejection must also fall back to KV nodes");
  eq(warns.length, 1, "exactly one warning in total");
  eq(warns[0].includes("fallback to KV") && !warns[0].includes("://"), true, "one fallback warning, no URIs");
});
