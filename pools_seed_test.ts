// pools_seed_test.ts — P-001:DEFAULT_POOLS 必须和 docs/POOL_MVP_SPEC.md 4.1「默认池种子」表完全一致。
// 跑: deno test -A pools_seed_test.ts
//
// 种子决定订阅合并顺序(priority 越小越靠前)和 free-candidate 不进订阅,
// 任何一个字段被悄悄改掉,家人的订阅内容就会变。这里两头一起钉:
//   1. 代码里的 DEFAULT_POOLS 等于下面写死的期望表(改代码任一字段 => 失败);
//   2. 规格文档 4.1 的表也等于同一张期望表(改文档不改代码,或反过来 => 失败)。

import { DEFAULT_POOLS } from "./pools.ts";

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

interface SeedRow {
  id: string;
  name: string;
  kind: string;
  role: string;
  priority: number;
  enabled: boolean;
  subscribeEnabled: boolean;
  publishMode: string;
}

// 与 docs/POOL_MVP_SPEC.md 4.1「默认池种子」逐字段对应。
const EXPECTED: SeedRow[] = [
  {
    id: "paid-primary",
    name: "Paid Primary",
    kind: "paid",
    role: "primary",
    priority: 10,
    enabled: true,
    subscribeEnabled: true,
    publishMode: "manual",
  },
  {
    id: "free-published",
    name: "Free Published",
    kind: "free",
    role: "backup",
    priority: 100,
    enabled: true,
    subscribeEnabled: true,
    publishMode: "manual",
  },
  {
    id: "free-candidate",
    name: "Free Candidate",
    kind: "free",
    role: "candidate",
    priority: 999,
    enabled: true,
    subscribeEnabled: false,
    publishMode: "manual",
  },
];

/** 把种子规范成固定字段顺序;publishMode 缺省按 initPools() 的写法当 manual。 */
function normalize(p: {
  id: string;
  name: string;
  kind: string;
  role: string;
  priority: number;
  enabled: boolean;
  subscribeEnabled: boolean;
  publishMode?: string;
}): SeedRow {
  return {
    id: p.id,
    name: p.name,
    kind: p.kind,
    role: p.role,
    priority: p.priority,
    enabled: p.enabled,
    subscribeEnabled: p.subscribeEnabled,
    publishMode: p.publishMode ?? "manual",
  };
}

/** 从规格文档里取出「默认池种子」那张表。 */
async function readSpecSeedTable(): Promise<SeedRow[]> {
  const md = await Deno.readTextFile(new URL("./docs/POOL_MVP_SPEC.md", import.meta.url));
  const lines = md.split("\n");
  const start = lines.findIndex((l) => l.startsWith("### 默认池种子"));
  if (start < 0) throw new Error("规格文档里找不到「### 默认池种子」小节");

  const header = "| id | name | kind | role | priority | enabled | subscribe_enabled | publish_mode |";
  const h = lines.findIndex((l, i) => i > start && l.trim() === header);
  if (h < 0) throw new Error("「默认池种子」表头变了,测试需要跟着核对");

  const cell = (s: string) => s.trim().replace(/^\*\*(.*)\*\*$/, "$1").replace(/^`(.*)`$/, "$1");
  const bool = (s: string) => {
    if (s === "true") return true;
    if (s === "false") return false;
    throw new Error(`表里的布尔值不认识: ${s}`);
  };

  const rows: SeedRow[] = [];
  for (let i = h + 2; i < lines.length && lines[i].trim().startsWith("|"); i++) {
    const c = lines[i].trim().slice(1, -1).split("|").map(cell);
    if (c.length !== 8) throw new Error(`表行列数不是 8: ${lines[i]}`);
    rows.push({
      id: c[0],
      name: c[1],
      kind: c[2],
      role: c[3],
      priority: Number(c[4]),
      enabled: bool(c[5]),
      subscribeEnabled: bool(c[6]),
      publishMode: c[7],
    });
  }
  return rows;
}

Deno.test("P-001: DEFAULT_POOLS 每个字段都等于 4.1 种子表", () => {
  eq(DEFAULT_POOLS.length, EXPECTED.length, "默认池个数");
  for (let i = 0; i < EXPECTED.length; i++) {
    eq(normalize(DEFAULT_POOLS[i]), EXPECTED[i], `第 ${i + 1} 个默认池(${EXPECTED[i].id})`);
  }
  // 没有表外的多余字段(比如悄悄加了 filterInclude 默认值)。
  const allowed = new Set(Object.keys(EXPECTED[0]));
  for (const p of DEFAULT_POOLS) {
    const extra = Object.keys(p).filter((k) => !allowed.has(k));
    eq(extra, [], `${p.id} 不应有 4.1 表以外的字段`);
  }
});

Deno.test("P-001: 关键语义 —— priority 10/100/999 递增,free-candidate 不进订阅", () => {
  eq(DEFAULT_POOLS.map((p) => p.priority), [10, 100, 999], "priority");
  const cand = DEFAULT_POOLS.find((p) => p.id === "free-candidate");
  eq(cand?.subscribeEnabled, false, "free-candidate.subscribeEnabled 必须是 false");
  eq(new Set(DEFAULT_POOLS.map((p) => p.id)).size, DEFAULT_POOLS.length, "id 不能重复");
});

Deno.test("P-001: 规格文档 4.1 的种子表和期望表一致(文档和代码不能各改各的)", async () => {
  eq(await readSpecSeedTable(), EXPECTED, "docs/POOL_MVP_SPEC.md「默认池种子」表");
});
