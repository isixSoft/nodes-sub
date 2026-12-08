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
