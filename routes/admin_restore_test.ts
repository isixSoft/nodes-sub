// routes/admin_restore_test.ts — P-014:后台「恢复上一版」「导入备份」在无数据库模式下的行为。
// 跑: deno test -A --unstable-kv routes/admin_restore_test.ts
//
// 没配 DATABASE_URL 时,后台改的是 KV,/l 订阅也只读 KV(池合并不启用)。
// 这里钉住:
//   1. restorenodes 有历史 => 回到上一版,/l 输出上一版;无历史 => 报「没有可恢复的历史」,节点不动;
//   2. importbackup 合法 JSON => 设备和节点都换成备份里的,/l 输出备份节点;
//      非法 JSON / 格式不对 => ok=false,现有设备和节点不动。
// 节点都是假数据(文档保留地址 192.0.2.0/24,假 uuid / 密码)。

import { runAction } from "../actions.ts";
import { addDevice, getDevice, getNodes, saveNodes } from "../kv.ts";
import { poolsEnabled } from "../pools.ts";
import { handleSubscribe } from "./subscribe.ts";

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

// kv.ts 用的是同一个默认 KV(同一进程里 Deno.openKv() 打开的是同一个库),这里只用来清场。
const kv = await Deno.openKv();

async function resetKv(): Promise<void> {
  // handleSubscribe 里的 recordHit / appendLog 是不等待的后台写,先让它们落地再清场。
  await new Promise((r) => setTimeout(r, 20));
  for (const prefix of [["device"], ["nodes_history"]]) {
    for await (const e of kv.list({ prefix })) await kv.delete(e.key);
  }
  for (const key of [["nodes"], ["nodes_updated"], ["nodes_history_seq"], ["service_up"]]) {
    await kv.delete(key);
  }
}

const OLD_NODES = [
  "vless://00000000-0000-4000-8000-000000000001@192.0.2.1:443#old-1",
  "trojan://fake-pass-old@192.0.2.2:443#old-2",
].join("\n") + "\n";

const NEW_NODES = [
  "vless://00000000-0000-4000-8000-000000000003@192.0.2.3:443#new-1",
].join("\n") + "\n";

const BACKUP_NODES = [
  "vless://00000000-0000-4000-8000-000000000009@192.0.2.9:443#backup-1",
  "trojan://fake-pass-backup@192.0.2.10:443#backup-2",
].join("\n") + "\n";

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

/** 以 base64 标准订阅格式拉 /l,返回解码后的节点行。 */
async function fetchSubscribeLines(username: string, id: string): Promise<{ status: number; lines: string[] }> {
  const res = await handleSubscribe(
    ["l", encodeURIComponent(username), id, "base64"],
    new Request(`http://x/l/${username}/${id}/base64`),
  );
  const body = await res.text();
  if (res.status !== 200) return { status: res.status, lines: [] };
  const text = body.trim() ? atob(body.trim()) : "";
  return { status: res.status, lines: text.split("\n").map((l) => l.trim()).filter(Boolean) };
}

function lines(s: string): string[] {
  return s.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** 本文件只覆盖无数据库模式(syncNodesToPool 返回 no_database 视为成功,/l 只读 KV)。 */
function requireNoDatabase() {
  if (poolsEnabled) throw new Error("本测试只覆盖无数据库模式:请在不设 DATABASE_URL 的环境里跑");
}

const opts = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  name: "P-014: restorenodes 有历史 => 回到上一版,/l 输出上一版节点",
  ...opts,
  fn: async () => {
    requireNoDatabase();
    await resetKv();
    try {
      await addDevice("restore-user", "rid0000001", "", "base64");
      await saveNodes(OLD_NODES);
      await saveNodes(NEW_NODES); // OLD_NODES 进历史
      eq((await fetchSubscribeLines("restore-user", "rid0000001")).lines, lines(NEW_NODES), "恢复前 /l 是新版");

      const r = await runAction("restorenodes", form({}));
      eq(r, { ok: true, msg: "已恢复到上一版节点" }, "恢复结果(无数据库时同步池视为成功)");
      eq(await getNodes(), OLD_NODES, "KV 节点回到上一版");

      const sub = await fetchSubscribeLines("restore-user", "rid0000001");
      eq(sub.status, 200, "/l 状态码");
      eq(sub.lines, lines(OLD_NODES), "/l 输出上一版节点");
    } finally {
      await resetKv();
    }
  },
});

Deno.test({
  name: "P-014: restorenodes 无历史 => ok=false「没有可恢复的历史」,节点和 /l 不变",
  ...opts,
  fn: async () => {
    requireNoDatabase();
    await resetKv();
    try {
      await addDevice("restore-user", "rid0000002", "", "base64");
      await saveNodes(NEW_NODES); // 之前 KV 为空,不产生历史

      const r = await runAction("restorenodes", form({}));
      eq(r, { ok: false, msg: "没有可恢复的历史" }, "无历史时的结果");
      eq(await getNodes(), NEW_NODES, "KV 节点不变");
      eq((await fetchSubscribeLines("restore-user", "rid0000002")).lines, lines(NEW_NODES), "/l 输出不变");
    } finally {
      await resetKv();
    }
  },
});

Deno.test({
  name: "P-014: importbackup 合法 JSON => 设备和节点换成备份,/l 输出备份节点",
  ...opts,
  fn: async () => {
    requireNoDatabase();
    await resetKv();
    try {
      await addDevice("old-user", "oid0000001", "", "base64");
      await saveNodes(OLD_NODES);

      const backup = {
        version: 1,
        exportedAt: 1700000000000,
        devices: [
          { username: "backup-user", id: "bid0000001", enabled: true, note: "", format: "base64", created: 1, hits: 0 },
        ],
        nodes: BACKUP_NODES,
      };
      const r = await runAction("importbackup", form({ backup: JSON.stringify(backup) }));
      eq(r, { ok: true, msg: "已恢复 1 台设备及节点" }, "导入结果");
      eq(await getNodes(), BACKUP_NODES, "KV 节点换成备份里的");
      eq(await getDevice("old-user"), null, "原有设备被清掉");

      const sub = await fetchSubscribeLines("backup-user", "bid0000001");
      eq(sub.status, 200, "备份里的设备能拉 /l");
      eq(sub.lines, lines(BACKUP_NODES), "/l 输出备份节点");
      eq((await fetchSubscribeLines("old-user", "oid0000001")).status, 404, "被清掉的设备 /l 是 404");
    } finally {
      await resetKv();
    }
  },
});

Deno.test({
  name: "P-014: importbackup 非法 JSON / 格式不对 => ok=false「恢复失败」,设备和节点不变",
  ...opts,
  fn: async () => {
    requireNoDatabase();
    await resetKv();
    try {
      await addDevice("keep-user", "kid0000001", "", "base64");
      await saveNodes(OLD_NODES);

      const cases = [
        "{not json",
        "",
        JSON.stringify({ version: 2, devices: [], nodes: BACKUP_NODES }),
        JSON.stringify({ version: 1, nodes: BACKUP_NODES }),
      ];
      for (const raw of cases) {
        const r = await runAction("importbackup", form({ backup: raw }));
        eq(r?.ok, false, `非法备份应失败: ${JSON.stringify(raw)}`);
        eq(r?.msg.startsWith("恢复失败"), true, `失败信息以「恢复失败」开头: ${r?.msg}`);
        eq(await getNodes(), OLD_NODES, `KV 节点不变: ${JSON.stringify(raw)}`);
        eq((await getDevice("keep-user"))?.id, "kid0000001", `原设备还在: ${JSON.stringify(raw)}`);
      }

      eq((await fetchSubscribeLines("keep-user", "kid0000001")).lines, lines(OLD_NODES), "/l 输出不变");
    } finally {
      await resetKv();
    }
  },
});
