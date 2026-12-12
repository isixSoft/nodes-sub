// routes/pool_e2e_test.ts — Issue #42 / P-013:多池链路端到端(发布 → 合并 → /l 输出)。
// 跑: PUSH_KEY=test deno test -A --unstable-kv routes/pool_e2e_test.ts
//
// 不连 Neon、不需要 DATABASE_URL:
//   - 存储:pool_store_memory.ts 的内存后端 + createPoolStore(与生产同一套服务层逻辑)
//   - 发布:routes/pools.ts 的 createPoolsHandler 注入上面的 store,走真实 HTTP 处理
//           (鉴权、JSON 解析、publish 时的 URL 过滤)
//   - PATCH:同一个 handler 的 PATCH /pools/{poolId}(Issue #41)
//   - 输出:routes/subscribe.ts 的 resolveSubscribeNodes(deps) 注入同一个 store,
//           结果就是 /l/... 交给 renderFormat 的节点串(base64 行)
//
// 测试里的 loadPoolSources 按 subscribe.ts 的 loadSubscribePoolSources 读法
// (listPools + 每池 listPoolNodes enabledOnly)从注入的 store 取数据;它**不预先**剔除
// 禁用 / subscribe 关闭的池,这样「不参与合并」由 mergeSubscribeNodeUris 自己的守卫来证明。

import { createPoolsHandler } from "./pools.ts";
import { type MergePoolSource, resolveSubscribeNodes, SUBSCRIBE_MERGE_CAP } from "./subscribe.ts";
import { createPoolStore, type PoolStore } from "../pool_store.ts";
import { MemoryBackend, seedPool } from "../pool_store_memory.ts";
import { renderFormat } from "../formats.ts";

// /pools 鉴权从 app_settings/env 取 PUSH_KEY(与 routes/pools_test.ts 一致)。
Deno.env.set("PUSH_KEY", "test-key");
const AUTH = { authorization: "Bearer test-key", "content-type": "application/json" };

const KV_NODES = btoa("vless://kv-uuid@kv-1.example.com:443#kv-1\n");

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

/** 两个池:paid-primary(priority 10)在前,free-published(priority 100)在后。 */
function setup() {
  const backend = new MemoryBackend([]);
  backend.pools.set("paid-primary", seedPool("paid-primary", 10));
  backend.pools.set("free-published", seedPool("free-published", 100));
  const store = createPoolStore(backend);
  const handler = createPoolsHandler({ store, enabled: true });
  return { backend, store, handler };
}

type Handler = ReturnType<typeof createPoolsHandler>;

async function call(handler: Handler, method: string, path: string, body?: unknown) {
  const url = `http://localhost${path}`;
  const res = await handler(
    new Request(url, { method, headers: AUTH, body: body === undefined ? undefined : JSON.stringify(body) }),
    new URL(url),
  );
  return { status: res.status, body: await res.json() };
}

async function publish(
  handler: Handler,
  poolId: string,
  uris: string[],
  mode: "replace" | "append" = "replace",
) {
  const r = await call(handler, "POST", `/pools/${poolId}/publish`, {
    mode,
    batchTag: "e2e",
    nodes: uris.map((uri) => ({ uri })),
  });
  eq(r.status, 200, `publish ${poolId} 应成功: ${JSON.stringify(r.body)}`);
  return r.body;
}

function loaderFor(store: PoolStore): () => Promise<MergePoolSource[] | null> {
  return async () => {
    const pools = await store.listPools();
    if (pools.length === 0) return null;
    const sources: MergePoolSource[] = [];
    for (const pool of pools) {
      sources.push({ pool, nodes: await store.listPoolNodes(pool.id, { enabledOnly: true }) });
    }
    return sources;
  };
}

/** 跑一次 /l 的节点解析,返回解码后的 URI 行和原始串。 */
async function subscribeLines(store: PoolStore, kv = KV_NODES): Promise<{ raw: string; lines: string[] }> {
  const warn = console.warn;
  console.warn = () => {}; // 回退日志由 subscribe_merge_test.ts 断言,这里静音
  try {
    const raw = await resolveSubscribeNodes({ loadPoolSources: loaderFor(store), readKvNodes: () => Promise.resolve(kv) });
    const lines = raw ? atob(raw).split("\n").filter((l) => l !== "") : [];
    return { raw, lines };
  } finally {
    console.warn = warn;
  }
}

const paid = (i: number) => `vless://paid-uuid@paid-${i}.example.com:443#paid-${i}`;
const free = (i: number) => `vless://free-uuid@free-${i}.example.com:443#free-${i}`;

// ---------- 1. 付费在前,免费在后 ----------

Deno.test("e2e #42: 付费在前免费在后(与发布顺序无关)", async () => {
  const { store, handler } = setup();
  // 故意先发免费池,再发付费池。
  await publish(handler, "free-published", [free(1), free(2)]);
  await publish(handler, "paid-primary", [paid(1), paid(2)]);

  const { lines } = await subscribeLines(store);
  eq(lines, [paid(1), paid(2), free(1), free(2)], "付费池节点整体排在免费池前,池内保持发布顺序");

  const res = renderFormat(undefined, (await subscribeLines(store)).raw);
  eq(res.status, 200, "默认格式渲染 200");
  const body = await res.text();
  eq(body.length > 0, true, "/l 输出非空");
});

// ---------- 2. 跨池去重,付费优先 ----------

Deno.test("e2e #42: 跨池去重按 uri_hash,付费副本胜出(#fragment 不同也算同一节点)", async () => {
  const { store, handler } = setup();
  const sharedPaid = "vless://same-uuid@shared.example.com:443#paid-name";
  const sharedFree = "vless://same-uuid@shared.example.com:443#free-name";
  await publish(handler, "paid-primary", [paid(1), sharedPaid]);
  await publish(handler, "free-published", [sharedFree, free(1)]);

  const { lines } = await subscribeLines(store);
  eq(lines, [paid(1), sharedPaid, free(1)], "同一节点只出现一次,保留付费池的那条");
});

// ---------- 3. 99 条上限 ----------

Deno.test("e2e #42: 合并后最多 99 条,付费占满时免费池全被截掉", async () => {
  const { store, handler } = setup();
  const paidUris = Array.from({ length: 80 }, (_, i) => paid(i));
  const freeUris = Array.from({ length: 50 }, (_, i) => free(i));
  // 免费池里混入 10 条付费池已有的节点:去重后不应占用上限名额。
  const freeWithDup = [...paidUris.slice(0, 10).map((u) => u.replace(/#.*$/, "#dup")), ...freeUris];
  await publish(handler, "paid-primary", paidUris);
  await publish(handler, "free-published", freeWithDup);

  const { lines } = await subscribeLines(store);
  eq(lines.length, SUBSCRIBE_MERGE_CAP, "上限 99");
  eq(lines.slice(0, 80), paidUris, "80 条付费全部在前");
  eq(lines.slice(80), freeUris.slice(0, 19), "剩余 19 个名额给免费池,去重的副本不占名额");
  eq(lines.some((l) => l.endsWith("#dup")), false, "跨池重复的免费副本不出现");
});

// ---------- 4. URL 过滤 ----------

Deno.test("e2e #42: URL 过滤——发布时按池规则过滤,PATCH 后的新规则在合并时也生效", async () => {
  const { store, handler } = setup();

  // 发布前给付费池配 exclude:发布时就被剔除,不进库。
  const p1 = await call(handler, "PATCH", "/pools/paid-primary", { filterExclude: ["*bad-*"] });
  eq(p1.status, 200, "PATCH 成功");
  const badPaid = "vless://paid-uuid@bad-1.example.com:443#bad";
  const pub = await publish(handler, "paid-primary", [paid(1), badPaid, paid(2)]);
  eq([pub.published, pub.filtered], [2, 1], "发布时过滤 1 条");

  await publish(handler, "free-published", [free(1), free(2)]);
  let { lines } = await subscribeLines(store);
  eq(lines, [paid(1), paid(2), free(1), free(2)], "被过滤的节点不出现在 /l");

  // 发布后再给免费池配 include:库里的旧节点在合并时按新规则过滤。
  const p2 = await call(handler, "PATCH", "/pools/free-published", { filterInclude: ["*free-2.*"] });
  eq(p2.status, 200, "PATCH 成功");
  ({ lines } = await subscribeLines(store));
  eq(lines, [paid(1), paid(2), free(2)], "合并时应用免费池的新 include 规则");
});

Deno.test("e2e #42: URL 过滤剔除的付费节点不占用 uri_hash,免费副本补上", async () => {
  const { backend, store, handler } = setup();
  const shared = "vless://same-uuid@shared.example.com:443";
  await publish(handler, "paid-primary", [paid(1), `${shared}#paid-copy`]);
  await publish(handler, "free-published", [`${shared}#free-copy`]);
  // 发布后才改规则(直接改后端,等价于 PATCH),让付费副本只在合并阶段被剔除。
  await backend.updatePoolFilters("paid-primary", { filterExclude: ["*#paid-copy"] });

  const { lines } = await subscribeLines(store);
  eq(lines, [paid(1), `${shared}#free-copy`], "付费副本被过滤后,免费副本出现");
});

// ---------- 5. 池禁用 / subscribe 关闭不参与 ----------

Deno.test("e2e #42: 池 enabled=false 或 subscribeEnabled=false 都不参与合并", async () => {
  const { backend, store, handler } = setup();
  await publish(handler, "paid-primary", [paid(1)]);
  await publish(handler, "free-published", [free(1)]);

  backend.pools.set("paid-primary", { ...backend.pools.get("paid-primary")!, enabled: false });
  let { lines } = await subscribeLines(store);
  eq(lines, [free(1)], "禁用的付费池不出现");

  backend.pools.set("paid-primary", { ...backend.pools.get("paid-primary")!, enabled: true });
  backend.pools.set("free-published", { ...backend.pools.get("free-published")!, subscribeEnabled: false });
  ({ lines } = await subscribeLines(store));
  eq(lines, [paid(1)], "subscribe 关闭的免费池不出现");
});

Deno.test("e2e #42: 节点 enabled=false 不进 /l 输出", async () => {
  const { store, handler } = setup();
  const r = await call(handler, "POST", "/pools/paid-primary/publish", {
    mode: "replace",
    nodes: [{ uri: paid(1) }, { uri: paid(2), enabled: false }],
  });
  eq(r.status, 200, "publish 成功");
  const { lines } = await subscribeLines(store);
  eq(lines, [paid(1)], "禁用节点不输出");
});

// ---------- 6. 空池回退 KV ----------

Deno.test("e2e #42: 两个池都没发布节点 => /l 回退 KV 节点", async () => {
  const { store } = setup();
  const { raw } = await subscribeLines(store);
  eq(raw, KV_NODES, "空池回退 KV");
});

Deno.test("e2e #42: 唯一有节点的池被禁用 / replace 成空 => 回退 KV;恢复后又走池", async () => {
  const { backend, store, handler } = setup();
  await publish(handler, "paid-primary", [paid(1)]);
  eq((await subscribeLines(store)).lines, [paid(1)], "有节点时走池");

  backend.pools.set("paid-primary", { ...backend.pools.get("paid-primary")!, enabled: false });
  eq((await subscribeLines(store)).raw, KV_NODES, "唯一有节点的池被禁用 => KV");

  backend.pools.set("paid-primary", { ...backend.pools.get("paid-primary")!, enabled: true });
  await publish(handler, "paid-primary", []);
  eq((await subscribeLines(store)).raw, KV_NODES, "replace 成空池 => KV");

  await publish(handler, "free-published", [free(1)], "append");
  eq((await subscribeLines(store)).lines, [free(1)], "免费池有节点后又走池");
});

Deno.test("e2e #42: 合并后全被 URL 过滤 => 回退 KV", async () => {
  const { backend, store, handler } = setup();
  await publish(handler, "paid-primary", [paid(1)]);
  await publish(handler, "free-published", [free(1)]);
  await backend.updatePoolFilters("paid-primary", { filterInclude: ["*nomatch*"] });
  await backend.updatePoolFilters("free-published", { filterInclude: ["*nomatch*"] });
  eq((await subscribeLines(store)).raw, KV_NODES, "全被过滤 => KV");
});
