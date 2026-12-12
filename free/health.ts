// free/health.ts — 免费池定时抓取的"健康状态"判断(纯函数,不连库)。
//
// 要回答的只有一个问题:**nodes-sub 是不是还在按时抓、抓得对不对?**
//   - 最近一轮是什么时候跑的?超过 OVERDUE_AFTER_HOURS 没跑 = 定时任务大概停了
//   - 最近一轮里每个源成功还是失败、解析多少、入库多少
// 数据来自 free_harvest(每个源每轮一行,见 store.ts recordHarvest)。

/** Deno.cron 的周期,见 main.ts "harvest-free-nodes"。 */
export const HARVEST_INTERVAL_HOURS = 6;
/** 超过这么久没有新一轮 = 判定定时任务没在跑。6 小时周期 + 1 小时余量。 */
export const OVERDUE_AFTER_HOURS = 7;
/** 同一轮里各个源是顺序抓的,时间戳会差几秒到几分钟;离最新一条这么近的都算同一轮。 */
const ROUND_WINDOW_MS = 30 * 60 * 1000;

export interface HarvestRow {
  /** ISO 时间 */
  ts: string;
  source: string;
  ok: boolean;
  parsed: number;
  kept: number;
  err: string;
}

/**
 * 把字符串里的 URL(任何 `xxx://...`)换成 `<url>`。
 * 源抓取失败时 err 常是 "error sending request for url (https://…)",
 * /free/status 契约要求响应里不出现任何 `://`(见 docs/FREE_STATUS.md)。
 */
export function redactUrls(s: string): string {
  return s.replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s)\]"'<>]*/g, "<url>");
}

export type HarvestState = "ok" | "degraded" | "overdue" | "never";

export interface HarvestHealth {
  state: HarvestState;
  /** 给人看的一句话 */
  message: string;
  lastRunAt: string | null;
  hoursSinceLastRun: number | null;
  intervalHours: number;
  overdueAfterHours: number;
  lastRound: HarvestRow[];
  sourcesOk: number;
  sourcesFailed: number;
  keptLastRound: number;
  /** 已启用、但最近一轮里没有记录的源 */
  missingSources: string[];
}

/** rows 顺序无所谓;enabledSources = 当前启用的源 id。 */
export function assessHarvest(
  rows: readonly HarvestRow[],
  enabledSources: readonly string[],
  now: Date = new Date(),
): HarvestHealth {
  const base = {
    intervalHours: HARVEST_INTERVAL_HOURS,
    overdueAfterHours: OVERDUE_AFTER_HOURS,
  };
  const valid = rows.filter((r) => Number.isFinite(Date.parse(r.ts)));
  if (valid.length === 0) {
    return {
      ...base,
      state: "never",
      message: "还没有任何抓取记录:定时任务从没跑过,或者没配 DATABASE_URL。",
      lastRunAt: null,
      hoursSinceLastRun: null,
      lastRound: [],
      sourcesOk: 0,
      sourcesFailed: 0,
      keptLastRound: 0,
      missingSources: [...enabledSources],
    };
  }

  const latest = Math.max(...valid.map((r) => Date.parse(r.ts)));
  const round = valid
    .filter((r) => latest - Date.parse(r.ts) <= ROUND_WINDOW_MS)
    .sort((a, b) => a.source.localeCompare(b.source))
    .map((r) => ({ ...r, err: redactUrls(r.err) }));
  const hours = Math.round(((now.getTime() - latest) / 3_600_000) * 10) / 10;
  const sourcesOk = round.filter((r) => r.ok).length;
  const sourcesFailed = round.length - sourcesOk;
  const keptLastRound = round.reduce((n, r) => n + (r.ok ? r.kept : 0), 0);
  const seen = new Set(round.map((r) => r.source));
  const missingSources = enabledSources.filter((s) => !seen.has(s));

  let state: HarvestState;
  let message: string;
  if (hours > OVERDUE_AFTER_HOURS) {
    state = "overdue";
    message = `已经 ${hours} 小时没有新一轮抓取(应该每 ${HARVEST_INTERVAL_HOURS} 小时一轮),定时任务可能停了。`;
  } else if (sourcesFailed > 0 || keptLastRound === 0) {
    state = "degraded";
    message = `定时任务在跑(${hours} 小时前),但最近一轮有 ${sourcesFailed} 个源失败,入库 ${keptLastRound} 条。`;
  } else {
    state = "ok";
    message = `正常:${hours} 小时前跑完一轮,${sourcesOk} 个源全部成功,入库 ${keptLastRound} 条。`;
  }

  return {
    ...base,
    state,
    message,
    lastRunAt: new Date(latest).toISOString(),
    hoursSinceLastRun: hours,
    lastRound: round,
    sourcesOk,
    sourcesFailed,
    keptLastRound,
    missingSources,
  };
}
