// free/health_test.ts — 抓取健康判断。跑: deno test free/health_test.ts
import { assessHarvest, type HarvestRow, redactUrls } from "./health.ts";
import { healthBanner } from "./ui.ts";

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  期望: ${JSON.stringify(want)}\n  实际: ${JSON.stringify(got)}`);
  }
}

const NOW = new Date("2026-12-09T12:00:00Z");
const row = (ts: string, source: string, ok = true, kept = 10): HarvestRow => ({
  ts, source, ok, parsed: kept, kept, err: ok ? "" : "HTTP 404",
});

Deno.test("没有任何记录 → never,启用的源全部算缺", () => {
  const h = assessHarvest([], ["a", "b"], NOW);
  eq(h.state, "never", "state");
  eq(h.missingSources, ["a", "b"], "missing");
});

Deno.test("最近一轮 1 小时前、全部成功 → ok,只统计最近一轮", () => {
  const h = assessHarvest([
    row("2026-12-09T11:00:00Z", "a"),
    row("2026-12-09T11:00:40Z", "b", true, 5),
    row("2026-12-09T05:00:00Z", "a", false, 0), // 上一轮的失败不算
  ], ["a", "b"], NOW);
  eq(h.state, "ok", "state");
  eq(h.lastRunAt, "2026-12-09T11:00:40.000Z", "lastRunAt");
  eq(h.hoursSinceLastRun, 1, "hours");
  eq([h.sourcesOk, h.sourcesFailed, h.keptLastRound], [2, 0, 15], "counts");
});

Deno.test("最近一轮有源失败 → degraded", () => {
  const h = assessHarvest([row("2026-12-09T11:00:00Z", "a"), row("2026-12-09T11:01:00Z", "b", false, 0)], ["a", "b"], NOW);
  eq(h.state, "degraded", "state");
  eq(h.sourcesFailed, 1, "failed");
});

Deno.test("全部成功但一条都没入库 → degraded(不能绿着显示 0)", () => {
  const h = assessHarvest([row("2026-12-09T11:00:00Z", "a", true, 0)], ["a"], NOW);
  eq(h.state, "degraded", "state");
});

Deno.test("超过 7 小时没新一轮 → overdue(定时任务可能停了)", () => {
  const h = assessHarvest([row("2026-12-09T04:00:00Z", "a")], ["a"], NOW);
  eq(h.state, "overdue", "state");
  eq(h.hoursSinceLastRun, 8, "hours");
});

Deno.test("启用了但最近一轮没出现的源要列出来", () => {
  const h = assessHarvest([row("2026-12-09T11:00:00Z", "a")], ["a", "c"], NOW);
  eq(h.missingSources, ["c"], "missing");
});

Deno.test("redactUrls:把任何 scheme://… 换成 <url>,其它文字保留", () => {
  eq(redactUrls("error sending request for url (https://x.invalid/a?b=1): timeout"), "error sending request for url (<url>): timeout", "https");
  eq(redactUrls("bad vmess://abc and ss://def"), "bad <url> and <url>", "多个");
  eq(redactUrls("HTTP 404"), "HTTP 404", "无 URL");
});

Deno.test("后台横幅:颜色 + 一句话 + 最近一轮各源结果 + 缺席源", () => {
  const h = assessHarvest([row("2026-12-09T11:00:00Z", "a"), row("2026-12-09T11:01:00Z", "b", false, 0)], ["a", "b", "c"], NOW);
  const html = healthBanner(h);
  eq(html.includes('data-state="degraded"'), true, "state");
  eq(html.includes("var(--accent)"), true, "红色");
  eq(html.includes(h.message), true, "一句话");
  eq(html.includes(">a<") && html.includes(">b<") && html.includes("HTTP 404"), true, "各源结果");
  eq(html.includes("已启用源:c"), true, "缺席源");
  eq(healthBanner(null), "", "没有存储时不显示");
});
