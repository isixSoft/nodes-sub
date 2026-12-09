// push_pool.ts — P-003:传统 /push 与 paid-primary 池的兼容映射。
//
// 目标只有一个:**老的 POST/GET /push 调用方一个字节都不用改**,但数据同时落到
// paid-primary 池里,让多池模型(Neon)成为新的数据源。
//
// 约定:
//   - KV 仍是兼容层:POST 先 saveNodes()(历史版本/回滚/订阅读取都靠它),
//     池写入是"尽力而为"的第二份,失败绝不影响 POST 成功。
//   - GET 优先读 paid-primary(带 sort_order / enabled),但只在池比 KV 新时用;
//     否则回退到 KV。这样"池写失败""后台清空/恢复节点""纯 KV 部署"都不会
//     让老调用方突然看到旧数据。
//   - 格式映射:#OFF# 前缀 <-> enabled=false,其余原样;池里存的是含 #fragment
//     的原始 URI,所以显示名不会丢。去重仍按池的 uri_hash(fragment 不参与)。
//   - 未配置 DATABASE_URL 时直接返回 no_database,让 /push 保持原行为。
//
// 这里只碰 paid-primary,绝不读写其它池。

import { initPools, poolsEnabled } from "./pools.ts";
import {
  listPoolNodes,
  type PoolNode,
  type PoolNodeInput,
  PoolStoreError,
  replacePoolNodes,
} from "./pool_store.ts";

export const PAID_PRIMARY_POOL_ID = "paid-primary";

/** 传统 /push 里的停用前缀。长度 6:# O F F # 空格。 */
const OFF_PREFIX = "#OFF# ";

export interface LegacyPushPoolMirrorResult {
  ok: boolean;
  /** no_database / no_nodes / pool_not_found / 其它异常文本。 */
  reason?: string;
  published?: number;
  skipped?: number;
  deduped?: number;
  updatedAt?: string;
}

export interface LegacyPushSnapshot {
  lines: string[];
  /** 毫秒时间戳,与 kv.getNodesUpdated() 同语义。 */
  updatedAt: number;
}

/**
 * 把 KV 里的东西一拆(base64 或明文)变原样一行行的正文。
 * 从 routes/push.ts 原样搬来 —— POST 现在也要用它把 base64 正文还原成节点,
 * 否则整段 base64 会被当成一条 URI 塞进池子。
 */
export function legacyRawToLines(raw: string): string[] {
  const t = (raw ?? "").trim();
  if (!t) return [];
  if (
    /^(vmess|vless|trojan|anytls|ss|ssr):\/\//i.test(t) ||
    t.startsWith(OFF_PREFIX)
  ) {
    return t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }
  try {
    return atob(t).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }
}

/** 传统行 -> 池输入。停用行去掉前缀并标记 enabled=false。 */
export function legacyLinesToPoolInputs(
  lines: readonly string[],
): PoolNodeInput[] {
  const out: PoolNodeInput[] = [];
  for (const line of lines) {
    const disabled = line.startsWith(OFF_PREFIX);
    const uri = disabled ? line.slice(OFF_PREFIX.length) : line;
    if (!uri.trim()) continue;
    out.push({ uri, enabled: !disabled });
  }
  return out;
}

/** 池节点 -> 传统行(恢复 #OFF# 前缀)。 */
export function poolNodesToLegacyLines(nodes: readonly PoolNode[]): string[] {
  return nodes
    .filter((n) => n.uri.trim().length > 0)
    .map((n) => (n.enabled ? n.uri : OFF_PREFIX + n.uri));
}

function latestTimestamp(nodes: readonly PoolNode[]): number {
  let max = 0;
  for (const n of nodes) {
    const t = Date.parse(n.updatedAt);
    if (Number.isFinite(t) && t > max) max = t;
  }
  return max;
}

// schema + 默认池种子只做一次。失败(比如 DB 暂时不可用)不缓存失败结果,
// 下一次请求会重试 —— 不能因为一次冷启动就把后续所有推送永久降级。
let ready: Promise<void> | null = null;
function ensurePaidPoolReady(): Promise<void> {
  if (!ready) {
    ready = initPools().then((r) => {
      if (!r.ok) throw new PoolStoreError("no_database", r.msg);
    }).catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

/** 写 paid-primary 的那几步,抽出来是为了单测能换成假的(不连 Neon)。 */
export interface PaidPoolWriter {
  enabled: boolean;
  ready(): Promise<void>;
  replace(
    inputs: PoolNodeInput[],
    opts: { source: string },
  ): Promise<{ published: number; skipped: number; deduped: number; updatedAt: string }>;
}

const neonPaidPoolWriter: PaidPoolWriter = {
  enabled: poolsEnabled,
  ready: ensurePaidPoolReady,
  replace: (inputs, opts) => replacePoolNodes(PAID_PRIMARY_POOL_ID, inputs, opts),
};

export interface MirrorOptions {
  /** 写入池的 source 标记。默认 legacy-push。 */
  source?: string;
  /**
   * 允许空内容清空池。/push 不允许(推空多半是上游故障,KV 那边也拦了);
   * 后台"清空节点"是合法操作,必须让订阅也跟着清空。
   */
  allowEmpty?: boolean;
  writer?: PaidPoolWriter;
}

/**
 * 把一份传统节点正文(base64 或明文,含 #OFF# 行)覆盖式写入 paid-primary。
 * 永远不抛异常 —— 调用方(KV 已保存)只在乎成功与否,由调用方决定怎么报告失败。
 */
export async function mirrorLegacyPushToPaidPool(
  rawBody: string,
  opts: MirrorOptions = {},
): Promise<LegacyPushPoolMirrorResult> {
  const w = opts.writer ?? neonPaidPoolWriter;
  if (!w.enabled) return { ok: false, reason: "no_database" };
  try {
    const inputs = legacyLinesToPoolInputs(legacyRawToLines(rawBody));
    if (inputs.length === 0 && !opts.allowEmpty) return { ok: false, reason: "no_nodes" };
    await w.ready();

    const res = await w.replace(inputs, { source: opts.source ?? "legacy-push" });
    return {
      ok: true,
      published: res.published,
      skipped: res.skipped,
      deduped: res.deduped,
      updatedAt: res.updatedAt,
    };
  } catch (e) {
    return {
      ok: false,
      reason: e instanceof PoolStoreError
        ? e.code
        : e instanceof Error
        ? e.message
        : String(e),
    };
  }
}

/**
 * 后台改了 KV 里的节点(保存 / 清空 / 恢复上一版 / 导入备份)之后调用:
 * 把 KV 当前内容同步到 paid-primary。
 *
 * 为什么必须有:12-08 起 /l 订阅优先读 Neon 池(routes/subscribe.ts),
 * 而后台这些操作原来只写 KV —— 结果后台改了节点,订阅一点不变(2026-12-09 线上实测)。
 * 未配置 DATABASE_URL 时返回 no_database,订阅本来就读 KV,无需同步。
 */
export async function syncPaidPoolFromKvContent(
  kvContent: string,
  writer?: PaidPoolWriter,
): Promise<LegacyPushPoolMirrorResult> {
  return await mirrorLegacyPushToPaidPool(kvContent, { source: "admin", allowEmpty: true, writer });
}

/**
 * GET /push 的读数:paid-primary 非空且不比 KV 旧时返回快照,否则 null(回退 KV)。
 * 只读,不种池、不写库;任何异常都当作"池不可用"。
 */
export async function readLegacyPushSnapshotFromPool(
  kvUpdatedAt: number,
): Promise<LegacyPushSnapshot | null> {
  if (!poolsEnabled) return null;
  try {
    const nodes = await listPoolNodes(PAID_PRIMARY_POOL_ID, {
      enabledOnly: false,
    });
    if (nodes.length === 0) return null;

    const updatedAt = latestTimestamp(nodes);
    // 池比 KV 旧 = KV 才是最新(池写失败 / 后台改过节点)。此时必须回退,
    // 否则老调用方会拿到一份过期的池子。
    if (updatedAt < kvUpdatedAt) return null;

    return {
      lines: poolNodesToLegacyLines(nodes),
      updatedAt: updatedAt || kvUpdatedAt,
    };
  } catch {
    return null;
  }
}
