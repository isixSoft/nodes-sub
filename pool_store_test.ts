// pool_store_test.ts — P-002 的池级隔离 / 去重 / 参数校验。
// 跑: deno test -A pool_store_test.ts
//
// 这些测试不连 Neon:用内存后端验证服务层永远只把目标 poolId 传给读写方法,
// 尤其"替换 A 之后 B 一个字节都不变"。真实 SQL 的 WHERE pool_id / 复合主键
// 在 pool_store.ts 里逐条写死,由 deno check + code review 覆盖。

import {
  appendPoolNodes,
  applyUrlFilterToPoolNodeInputs,
  countPoolNodes,
  createPoolStore,
  getPool,
  hashUri,
  listPoolNodes,
  listPools,
  normalizeUri,
  type PoolNode,
  type PoolNodeInput,
  type PoolRecord,
  PoolStoreError,
  type PoolStoreBackend,
  type PreparedPoolNode,
  preparePoolNodes,
  replacePoolNodes,
  requirePoolId,
  type ResolvedPoolNodeListOptions,
} from "./pool_store.ts";
import { DEFAULT_POOLS } from "./pools.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

async function expectError(
  fn: () => unknown | Promise<unknown>,
  code: string,
  msg: string,
) {
  try {
    await fn();
  } catch (e) {
    if (e instanceof PoolStoreError && e.code === code) return;
    throw new Error(`${msg}: 期望 ${code},实际抛了 ${String(e)}`);
  }
  throw new Error(`${msg}: 期望 ${code},但没有抛错`);
}

function seedPool(id: string, priority: number): PoolRecord {
  return {
    id,
    name: id,
    kind: id.startsWith("free") ? "free" : "paid",
    role: id.includes("candidate") ? "candidate" : "primary",
    priority,
    enabled: true,
    subscribeEnabled: true,
    publishMode: "manual",
    filterInclude: [],
    filterExclude: [],
    nodeCount: 0,
    updatedAt: "2026-12-07T00:00:00.000Z",
  };
}

/** 内存后端:每个池一个独立的 Map,模拟 pool_nodes 的复合主键 (pool_id, uri_hash)。 */
class MemoryBackend implements PoolStoreBackend {
  readonly enabled = true;
  readonly pools = new Map<string, PoolRecord>();
  readonly nodes = new Map<string, Map<string, PoolNode>>();
  readonly writes: string[] = [];

  constructor(ids: string[]) {
    for (const id of ids) this.pools.set(id, seedPool(id, 10));
  }

  listPools(): Promise<PoolRecord[]> {
    return Promise.resolve(
      [...this.pools.values()].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id)),
    );
  }

  getPool(poolId: string): Promise<PoolRecord | null> {
    return Promise.resolve(this.pools.get(poolId) ?? null);
  }

  listPoolNodes(poolId: string, opts: ResolvedPoolNodeListOptions): Promise<PoolNode[]> {
    const all = [...(this.nodes.get(poolId)?.values() ?? [])]
      .filter((n) => !opts.enabledOnly || n.enabled)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.uriHash.localeCompare(b.uriHash));
    const start = opts.offset;
    const end = opts.limit == null ? undefined : start + opts.limit;
    return Promise.resolve(all.slice(start, end).map((n) => ({ ...n, meta: { ...n.meta } })));
  }

  countPoolNodes(poolId: string, opts: { enabledOnly: boolean }): Promise<number> {
    return Promise.resolve(
      [...(this.nodes.get(poolId)?.values() ?? [])].filter((n) => !opts.enabledOnly || n.enabled)
        .length,
    );
  }

  maxPoolNodeSortOrder(poolId: string): Promise<number> {
    const all = [...(this.nodes.get(poolId)?.values() ?? [])];
    return Promise.resolve(all.length ? Math.max(...all.map((n) => n.sortOrder)) : -1);
  }

  replacePoolNodes(poolId: string, rows: readonly PreparedPoolNode[]): Promise<void> {
    this.writes.push(`replace:${poolId}`);
    const next = new Map<string, PoolNode>();
    for (const r of rows) {
      next.set(r.uriHash, {
        ...r,
        updatedAt: "2026-12-07T00:00:00.000Z",
      });
    }
    this.nodes.set(poolId, next);
    return Promise.resolve();
  }

  appendPoolNodes(poolId: string, rows: readonly PreparedPoolNode[]): Promise<void> {
    this.writes.push(`append:${poolId}`);
    const cur = this.nodes.get(poolId) ?? new Map<string, PoolNode>();
    for (const r of rows) {
      const old = cur.get(r.uriHash);
      cur.set(r.uriHash, {
        ...r,
        // append 更新已有行时保留原顺序,与 SQL 的 ON CONFLICT 行为一致。
        sortOrder: old ? old.sortOrder : r.sortOrder,
        updatedAt: "2026-12-07T00:00:00.000Z",
      });
    }
    this.nodes.set(poolId, cur);
    return Promise.resolve();
  }
}

const A = "paid-primary";
const B = "free-published";

Deno.test("requirePoolId:缺 poolId / 空串 / 纯空白一律拒绝,正常 id 会 trim", () => {
  eq(requirePoolId("  paid-primary  "), "paid-primary", "应 trim");
  for (const bad of [undefined, null, "", "   ", 123]) {
    let threw = false;
    try {
      requirePoolId(bad);
    } catch (e) {
      threw = e instanceof PoolStoreError && e.code === "invalid_pool_id";
    }
    assert(threw, `应拒绝 poolId=${JSON.stringify(bad)}`);
  }
});

Deno.test("normalizeUri/hashUri:trim + 去 #fragment,其余大小写保持原样", async () => {
  eq(normalizeUri("  vless://x#节点A  "), "vless://x", "fragment 不参与去重");
  eq(await hashUri("vless://x#A"), await hashUri("  vless://x#B  "), "同一 URI 换显示名应去重");
  assert(await hashUri("vless://x") !== await hashUri("vless://y"), "不同 URI 不能撞 hash");
  assert(await hashUri("VLESS://x") !== await hashUri("vless://x"), "不做整体大小写折叠");
  assert(/^[0-9a-f]{64}$/.test(await hashUri("vless://x")), "应是 64 位十六进制");
});

Deno.test("preparePoolNodes:非法行计数、请求内去重、协议推断、poolId 强制", async () => {
  const input: PoolNodeInput[] = [
    { uri: "vless://a#first", name: "first", meta: { k: 1 } },
    { uri: " vless://a#second ", name: "second" }, // 同 hash,应被去重
    { uri: "   ", name: "blank" }, // 无效
    { uri: "trojan://p@h:443#x", disabled: true }, // 禁用保留
  ];
  const p = await preparePoolNodes(A, input, { source: "spigot", batchTag: "batch-1" });

  eq(p.received, 4, "received 是原始行数");
  eq(p.rows.length, 2, "两条有效且唯一");
  eq(p.skipped, 1, "空白 uri 计 skipped");
  eq(p.deduped, 1, "重复 hash 计 deduped");
  eq(p.rows[0].name, "first", "请求内重复时第一条赢");
  eq(p.rows[0].uri, "vless://a#first", "存储的 uri 保留显示名 fragment");
  eq(p.rows[0].poolId, A, "所有行强制到目标池");
  eq(p.rows[0].source, "spigot", "统一 source");
  eq(p.rows[0].batchTag, "batch-1", "统一 batchTag");
  eq(p.rows[0].protocol, "vless", "缺 protocol 时从 scheme 推断");
  eq(p.rows[1].protocol, "trojan", "trojan 同理");
  eq(p.rows[1].enabled, false, "disabled=true 变成 enabled=false");
  eq(p.rows.map((r) => r.sortOrder), [0, 1], "replace/append 起始顺序由调用方给");
});

Deno.test("隔离:replace 只清目标池;append 只动目标池,A/B 可用同一 uri_hash", async () => {
  const backend = new MemoryBackend([A, B]);
  const store = createPoolStore(backend);

  await store.replacePoolNodes(A, [
    { uri: "vless://a1#A1", name: "a1" },
    { uri: "vless://a2#A2", name: "a2" },
  ]);
  await store.replacePoolNodes(B, [{ uri: "vless://b1#B1", name: "b1" }]);

  eq((await store.listPoolNodes(A)).map((n) => n.uri), ["vless://a1#A1", "vless://a2#A2"], "A 只有自己的节点");
  eq((await store.listPoolNodes(B)).map((n) => n.uri), ["vless://b1#B1"], "B 只有自己的节点");
  eq(await store.countPoolNodes(A), 2, "A count=2");
  eq(await store.countPoolNodes(B), 1, "B count=1");

  // 覆盖 A 不能把 B 清掉,也不能把 A 的旧节点留在 B。
  await store.replacePoolNodes(A, [{ uri: "vless://a3#A3", name: "a3" }]);
  eq((await store.listPoolNodes(A)).map((n) => n.uri), ["vless://a3#A3"], "A 已被替换");
  eq((await store.listPoolNodes(B)).map((n) => n.uri), ["vless://b1#B1"], "B 不受 A 替换影响");

  // 同一个 uri_hash 可以在两个池里各存一份(PK 是 pool_id + uri_hash)。
  await store.appendPoolNodes(A, [{ uri: "vless://b1#copy-in-a", name: "copy-in-a" }]);
  eq(await store.countPoolNodes(A), 2, "A 追加了 b1 的副本");
  eq(await store.countPoolNodes(B), 1, "B 没有因为 A 追加而增加");
  eq((await store.listPoolNodes(A)).find((n) => n.name === "copy-in-a")?.uri, "vless://b1#copy-in-a", "A 存的是自己的 URI");

  // 更新 B 的 b1,不能改到 A 的同一 hash 行。
  await store.appendPoolNodes(B, [{ uri: "vless://b1#B1-renamed", name: "b1-new" }]);
  eq((await store.listPoolNodes(B))[0].name, "b1-new", "B 更新成功");
  const b1Hash = await hashUri("vless://b1");
  eq((await store.listPoolNodes(A)).find((n) => n.uriHash === b1Hash)?.name, "copy-in-a", "A 的同一 hash 行没被 B 改掉");

  eq(backend.writes, [`replace:${A}`, `replace:${B}`, `replace:${A}`, `append:${A}`, `append:${B}`], "写方法只收到目标 poolId");
});

Deno.test("隔离:append 的 sort_order 接在该池末尾,已有节点顺序不被覆盖", async () => {
  const backend = new MemoryBackend([A]);
  const store = createPoolStore(backend);

  await store.replacePoolNodes(A, [
    { uri: "vless://a1", name: "a1" },
    { uri: "vless://a2", name: "a2" },
  ]);
  await store.appendPoolNodes(A, [
    { uri: "vless://n1", name: "n1" },
    { uri: "vless://n2", name: "n2" },
  ]);
  const rows = await store.listPoolNodes(A);
  eq(rows.map((n) => n.name), ["a1", "a2", "n1", "n2"], "追加在末尾");
  eq(rows.map((n) => n.sortOrder), [0, 1, 2, 3], "sort_order 连续");

  // 更新已有 a1:名字会更新,但顺序不变。
  await store.appendPoolNodes(A, [{ uri: "vless://a1#renamed", name: "a1-new" }]);
  const after = await store.listPoolNodes(A);
  eq(after.map((n) => n.name), ["a1-new", "a2", "n1", "n2"], "已有节点原位更新");
  eq(after[0].sortOrder, 0, "已有节点 sort_order 保持");
});

Deno.test("校验:所有读写都要求 poolId;写不存在的池明确报 pool_not_found", async () => {
  const backend = new MemoryBackend([A]);
  const store = createPoolStore(backend);

  await expectError(() => store.listPoolNodes(""), "invalid_pool_id", "读也必须有 poolId");
  await expectError(() => store.countPoolNodes("   "), "invalid_pool_id", "count 也必须有 poolId");
  await expectError(
    () => store.replacePoolNodes(undefined as unknown as string, []),
    "invalid_pool_id",
    "写必须有 poolId",
  );
  await expectError(
    () => store.replacePoolNodes("no-such-pool", [{ uri: "vless://x" }]),
    "pool_not_found",
    "不存在的池不能假装发布成功",
  );
  eq(backend.writes, [], "校验失败/池不存在时不应发生任何写");

  eq(await store.getPool(A), (await store.listPools())[0], "getPool 命中");
  eq(await store.getPool("no-such-pool"), null, "未知池返回 null");
  eq((await store.listPools()).length, 1, "listPools 只返回库里的池");
});

Deno.test("写结果计数:received/published/skipped/deduped 与模式", async () => {
  const backend = new MemoryBackend([A]);
  const store = createPoolStore(backend);
  const nodes: PoolNodeInput[] = [
    { uri: "vless://a#1" },
    { uri: "vless://a#2" }, // duplicate
    { uri: " " }, // skipped
    { uri: "trojan://b" },
  ];

  const r = await store.replacePoolNodes(A, nodes, { source: "spigot" });
  eq(r.poolId, A, "结果带 poolId");
  eq(r.mode, "replace", "模式 replace");
  eq([r.received, r.published, r.skipped, r.deduped, r.filtered], [4, 2, 1, 1, 0], "五个计数");
  eq(await store.countPoolNodes(A), 2, "库里实际 2 条");
});

const FILTER_NODES: PoolNodeInput[] = [
  { uri: "vless://keep-1.example.com:443#keep1" },
  { uri: "vless://drop.net:443#not-included" },
  { uri: "vless://keep-excluded.example.com:443#excluded" },
  { uri: "   " }, // skipped, not filtered
  { uri: "vless://keep-1.example.com:443#dup" }, // duplicate of keep1 after filtering
];

function seedFilterRules(backend: MemoryBackend): void {
  const pool = backend.pools.get(A);
  if (!pool) throw new Error("seed pool missing");
  pool.filterInclude = ["*example.com*"];
  pool.filterExclude = ["*keep-excluded*"];
}

Deno.test("P-008 默认关闭:未显式开启时,即使池有规则也不过过滤(兼容 /push 镜像)", async () => {
  const backend = new MemoryBackend([A]);
  seedFilterRules(backend);
  const store = createPoolStore(backend);

  const r = await store.replacePoolNodes(A, FILTER_NODES, { source: "legacy-push" });
  eq(r.filtered, 0, "未开启过滤 => filtered=0");
  eq([r.received, r.published, r.skipped, r.deduped], [5, 3, 1, 1], "与 P-002 语义一致");
  eq(
    (await store.listPoolNodes(A)).map((n) => n.uri),
    ["vless://keep-1.example.com:443#keep1", "vless://drop.net:443#not-included", "vless://keep-excluded.example.com:443#excluded"],
    "规则未启用 => 原样入库",
  );
});

Deno.test("P-008 发布路径:按池 include/exclude 过滤后再写库,计数可对账", async () => {
  const backend = new MemoryBackend([A]);
  seedFilterRules(backend);
  const store = createPoolStore(backend);

  const r = await store.replacePoolNodes(A, FILTER_NODES, {
    source: "spigot",
    applyUrlFilter: true,
  });
  eq(r.filtered, 2, "not-included + keep-excluded 被剔除");
  eq([r.received, r.published, r.skipped, r.deduped], [5, 1, 1, 1], "其余计数仍按原语义");
  eq(
    r.received,
    r.published + r.skipped + r.deduped + r.filtered,
    "received 应等于各分支之和",
  );
  eq(
    (await store.listPoolNodes(A)).map((n) => n.uri),
    ["vless://keep-1.example.com:443#keep1"],
    "被过滤节点不落库",
  );

  // append 同样过滤,且不影响既有行。
  const a = await store.appendPoolNodes(A, [
    { uri: "vless://keep-2.example.com#keep2" },
    { uri: "ss://drop-me.net#drop" },
  ], { applyUrlFilter: true });
  eq([a.filtered, a.published], [1, 1], "append 也应用过滤");
  eq(await store.countPoolNodes(A), 2, "库里保留 keep1 + keep2");
});

Deno.test("P-008 过滤助手:默认原样返回,空/非法 uri 不计 filtered", () => {
  const rules = { filterInclude: ["*example.com*"], filterExclude: ["*bad*"] };
  const inputs: PoolNodeInput[] = [
    { uri: "vless://a@example.com#ok" },
    { uri: "vless://a@bad.example.com#no" },
    { uri: "vless://a@other.net#no" },
    { uri: "   " },
    null as unknown as PoolNodeInput,
  ];
  const off = applyUrlFilterToPoolNodeInputs(inputs, { filterInclude: [], filterExclude: [] });
  eq(off.active, false, "空规则 => inactive");
  eq(off.filtered, 0, "空规则 => 不过滤");
  eq(off.nodes.length, inputs.length, "空规则 => 原样返回");

  const on = applyUrlFilterToPoolNodeInputs(inputs, rules);
  eq(on.active, true, "有规则 => active");
  eq(on.filtered, 2, "只统计有有效 uri 且被规则剔除的行");
  eq(on.nodes.length, 3, "保留 ok + blank + null(交给 prepare 计 skipped)");
});

Deno.test("默认导出绑定与 seeds 一致(不连 DB 时读降级为空)", async () => {
  // DATABASE_URL 未配置的测试环境下应降级;配置了也不影响本断言以外的行为。
  if (!Deno.env.get("DATABASE_URL")) {
    eq(await listPools(), [], "未配置 DB 时 listPools 返回空");
    eq(await getPool("paid-primary"), null, "未配置 DB 时 getPool 返回 null");
    eq(await listPoolNodes("paid-primary"), [], "未配置 DB 时 listPoolNodes 返回空");
    eq(await countPoolNodes("paid-primary"), 0, "未配置 DB 时 count 为 0");
    await expectError(
      () => replacePoolNodes("paid-primary", [{ uri: "vless://x" }]),
      "no_database",
      "未配置 DB 时写要显式报错",
    );
    await expectError(
      () => appendPoolNodes("paid-primary", [{ uri: "vless://x" }]),
      "no_database",
      "未配置 DB 时 append 也要显式报错",
    );
  }
  // seeds 本身来自 P-001,present 即可,确保测试没有被误改成空列表。
  assert(DEFAULT_POOLS.some((p) => p.id === "paid-primary"), "P-001 默认池仍在");
});
