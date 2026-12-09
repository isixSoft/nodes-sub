// push_pool_test.ts — P-003 的纯映射(不连 Neon)。
// 跑: deno test -A push_pool_test.ts
//
// 这里钉的是 /push 兼容性里最容易坏的两件事:
//   1. base64 正文必须还原成多行节点,不能整段当成一条 URI;
//   2. "#OFF# " 前缀 <-> enabled=false 往返后必须原样。

import {
  legacyLinesToPoolInputs,
  type LegacyPushSnapshot,
  legacyRawToLines,
  poolNodesToLegacyLines,
} from "./push_pool.ts";
import type { PoolNode } from "./pool_store.ts";

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(
      `${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`,
    );
  }
}

const SAMPLE = [
  "vless://aaa@1.1.1.1:443#US_1",
  "#OFF# trojan://p@2.2.2.2:443#SG_1",
  "vmess://eyJ2IjoiMiJ9#x",
].join("\n") + "\n";

function node(uri: string, enabled: boolean, sortOrder: number): PoolNode {
  return {
    poolId: "paid-primary",
    uriHash: `h${sortOrder}`,
    uri,
    name: "",
    protocol: "vless",
    enabled,
    source: "legacy-push",
    batchTag: "",
    meta: {},
    sortOrder,
    updatedAt: "2026-12-07T00:00:00.000Z",
  };
}

Deno.test("明文与 base64 正文都还原成原来的多行", () => {
  eq(legacyRawToLines(SAMPLE), SAMPLE.trim().split("\n"), "明文应逐行保留");
  eq(
    legacyRawToLines(btoa(SAMPLE)),
    SAMPLE.trim().split("\n"),
    "base64 应解码成多行",
  );
  eq(legacyRawToLines(""), [], "空正文就是空");
});

Deno.test("停用行去掉 #OFF# 并映射成 enabled=false", () => {
  const inputs = legacyLinesToPoolInputs(legacyRawToLines(SAMPLE));
  eq(inputs.length, 3, "三行都要入池");
  eq(
    inputs[0],
    { uri: "vless://aaa@1.1.1.1:443#US_1", enabled: true },
    "普通行保持启用",
  );
  eq(
    inputs[1],
    { uri: "trojan://p@2.2.2.2:443#SG_1", enabled: false },
    "停用行变成 enabled=false",
  );
});

Deno.test("池节点还原成传统行:#OFF# 前缀、顺序、fragment 都不丢", () => {
  const lines = poolNodesToLegacyLines([
    node("vless://aaa@1.1.1.1:443#US_1", true, 0),
    node("trojan://p@2.2.2.2:443#SG_1", false, 1),
  ]);
  eq(lines, [
    "vless://aaa@1.1.1.1:443#US_1",
    "#OFF# trojan://p@2.2.2.2:443#SG_1",
  ], "往返必须跟 legacy 正文一致");
});

// 仅类型层面确认快照形状,避免以后改字段时忘了兼容(不产生运行时依赖)。
const _snapshotShape: LegacyPushSnapshot = { lines: [], updatedAt: 0 };
void _snapshotShape;

// ---- 后台改节点 -> paid-primary 同步(2026-12-09 线上 bug:后台改了,订阅不变) ----

import { type PaidPoolWriter, mirrorLegacyPushToPaidPool, syncPaidPoolFromKvContent } from "./push_pool.ts";

function fakeWriter(opts: { enabled?: boolean; fail?: string } = {}) {
  const calls: { inputs: unknown[]; source: string }[] = [];
  const w: PaidPoolWriter = {
    enabled: opts.enabled ?? true,
    ready: () => Promise.resolve(),
    replace: (inputs, o) => {
      if (opts.fail) return Promise.reject(new Error(opts.fail));
      calls.push({ inputs, source: o.source });
      return Promise.resolve({ published: inputs.length, skipped: 0, deduped: 0, updatedAt: "t" });
    },
  };
  return { w, calls };
}

Deno.test("后台保存:KV 内容(base64)整份覆盖写入 paid-primary,停用行保留为 enabled=false", async () => {
  const { w, calls } = fakeWriter();
  const r = await syncPaidPoolFromKvContent(btoa(SAMPLE), w);
  eq(r.ok, true, "同步应成功");
  eq(calls.length, 1, "应写一次池");
  eq(calls[0].source, "admin", "source 标成 admin");
  eq(calls[0].inputs, [
    { uri: "vless://aaa@1.1.1.1:443#US_1", enabled: true },
    { uri: "trojan://p@2.2.2.2:443#SG_1", enabled: false },
    { uri: "vmess://eyJ2IjoiMiJ9#x", enabled: true },
  ], "池输入");
});

Deno.test("后台清空节点:池也必须清空(不能让订阅继续发旧节点)", async () => {
  const { w, calls } = fakeWriter();
  const r = await syncPaidPoolFromKvContent("", w);
  eq(r.ok, true, "清空应成功");
  eq(calls.length, 1, "空内容也要写池");
  eq(calls[0].inputs, [], "写入空列表");
});

Deno.test("/push 推空仍然被拦:不清空池", async () => {
  const { w, calls } = fakeWriter();
  const r = await mirrorLegacyPushToPaidPool("", { writer: w });
  eq(r.reason, "no_nodes", "推空返回 no_nodes");
  eq(calls.length, 0, "不写池");
});

Deno.test("没配 DATABASE_URL:返回 no_database,不写池(订阅本来就读 KV)", async () => {
  const { w, calls } = fakeWriter({ enabled: false });
  const r = await syncPaidPoolFromKvContent(btoa(SAMPLE), w);
  eq(r.reason, "no_database", "no_database");
  eq(calls.length, 0, "不写池");
});

Deno.test("池写入失败:返回 ok=false 和原因,不抛异常", async () => {
  const { w } = fakeWriter({ fail: "boom" });
  const r = await syncPaidPoolFromKvContent(btoa(SAMPLE), w);
  eq(r.ok, false, "应失败");
  eq(r.reason, "boom", "原因透传");
});
