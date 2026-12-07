// ui.ts — 所有页面的 HTML 与样式。改外观、改文案只动这里。
// 视觉主题:Modernist(米色底 + 红色强调色 + Archivo 字体 + 零圆角 + 顶部横向导航)。
// 架构不变:服务端渲染(form POST + 303 redirect),没有改成 SPA。

import { ADMIN_EMAIL } from "./config.ts";
import type { Device, DeviceHit } from "./kv.ts";
import { metaOf } from "./clients.ts";
import { appleHintOf, parseOs, parseUa } from "./ua.ts";
import type { NodeStats } from "./node-stats.ts";
import { ALL_PROTOS, countFor, DEFAULT_FORMAT, DEFAULT_FORMAT_TAGS, FORMATS, type FormatSpec, LISTED_FORMATS } from "./formats.ts";

export function escapeHtml(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

/**
 * 把数据嵌进 `<script>` 里时**必须**走这里,不能直接用 JSON.stringify。
 *
 * HTML 解析器在 <script> 内部只认一件事:字面量 `</script`。数据里只要出现这一串
 * (比如访问日志里的 User-Agent —— 那是网络上任何人都能随手填的东西),脚本标签就
 * 在那里被提前闭合,后面跟的内容当 HTML 解析,于是拿到后台页面上的任意脚本执行权。
 * 转义掉 `<` 就断了这条路;JSON 里 `\u003c` 解析回来仍是 `<`,值本身一个字节都没变。
 * 顺手也转 U+2028/U+2029:JSON 允许它们裸奔,而 JS 源码里它们是换行符。
 */
export function jsonForScript(v: unknown): string {
  return JSON.stringify(v)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function html(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...extra } });
}

export function redirect(location: string, extra: Record<string, string> = {}): Response {
  return new Response(null, { status: 303, headers: { Location: location, ...extra } });
}

function timeAgo(ts?: number): string {
  if (!ts) return "—";
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s}秒前`;
  if (s < 3600) return `${Math.floor(s / 60)}分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)}小时前`;
  return `${Math.floor(s / 86400)}天前`;
}

const STYLE = `<style>
  @import url('https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600;700;800&display=swap');
  :root{--bg:#f3f2f2;--fg:#1a1a1a;--muted:#6b6b68;--accent:#ec3013;--accent-ink:#fff;--bd:#1a1a1a;--bd2:#c9c7c3;--faint:#9b9a96;--card:#ffffff;--ok:#1a7a3c;--warn:#92400e}
  *{box-sizing:border-box}
  body{font-family:'Archivo',system-ui,-apple-system,sans-serif;max-width:1120px;margin:0 auto;padding:0 20px 60px;color:var(--fg);background:var(--bg)}
  h2{margin:28px 0 14px;font-size:20px;font-weight:700;letter-spacing:-.01em}
  .sub{color:var(--muted);font-size:13px;margin:4px 0 0;line-height:1.6}
  .err{color:var(--accent)} .ok{color:var(--ok)}
  .notice{padding:12px 16px;border:2px solid var(--bd);margin:16px 0;font-size:14px;font-weight:500}
  .notice.good{background:#eaf6ee;color:var(--ok);border-color:var(--ok)}
  .notice.bad{background:#fdeceb;color:#a3200f;border-color:var(--accent);word-break:break-all}
  input,textarea,select{font:inherit;padding:9px 12px;border:2px solid var(--bd);border-radius:0;outline:none;background:#fff;color:var(--fg)}
  input:focus,textarea:focus,select:focus{border-color:var(--accent)}
  button{font:inherit;font-size:13px;font-weight:600;padding:8px 14px;border:2px solid var(--bd);border-radius:0;background:var(--fg);color:#fff;cursor:pointer;transition:.12s;white-space:nowrap}
  button:hover{background:var(--accent);border-color:var(--accent)}
  button.ghost{background:#fff;color:var(--fg);border-color:var(--bd2)}
  button.ghost:hover{background:var(--fg);color:#fff;border-color:var(--fg)}
  button.danger{background:#fff;color:var(--accent);border-color:var(--accent)}
  button.danger:hover{background:var(--accent);color:#fff}
  button:disabled{opacity:.5;cursor:default}
  table{border-collapse:separate;border-spacing:0;width:100%;margin-top:10px;font-size:14px;border:2px solid var(--bd)}
  th{background:var(--fg);color:#fff;font-weight:600;text-align:left;padding:10px 12px;font-size:11px;text-transform:uppercase;letter-spacing:.06em}
  td{border-top:1px solid var(--bd2);padding:12px;vertical-align:middle}
  tr:hover td{background:#faf9f8}
  .url{font-family:ui-monospace,Menlo,monospace;font-size:12px;color:var(--muted);max-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .actions{display:flex;flex-wrap:wrap;gap:6px;max-width:280px}
  .actions>form,.actions>a{margin:0;display:inline-block}
  .actions a{text-decoration:none}
  .actions button{font-size:11px;padding:6px 9px;height:auto;white-space:nowrap}
  .tablewrap{overflow-x:auto}
  .status{display:inline-block;padding:3px 10px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;border:1.5px solid var(--bd)}
  .status.on{background:#eaf6ee;color:var(--ok);border-color:var(--ok)}
  .status.off{background:#fdeceb;color:var(--accent);border-color:var(--accent)}
  .tag{display:inline-block;padding:2px 8px;font-size:11px;font-weight:700;border:1.5px solid var(--bd)}
  .tag-accent{background:var(--accent);color:#fff;border-color:var(--accent)}
  .addform{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:4px}
  .addform input{flex:1;min-width:170px}
  textarea{width:100%;font-family:ui-monospace,Menlo,monospace;font-size:12px;line-height:1.5}
  .box{max-width:380px;margin:80px auto}
  .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px}
  .hits{font-size:12px;color:var(--muted)}
  /* 设备时间轴:把每台设备"最近一次拉订阅"画在一条对数刻度的时间轴上。
     用对数是因为线性刻度下最近几小时会全挤在最右边一个像素里 —— 而那一段恰恰是
     最需要分辨的(今天来过 vs 三小时前来过)。7 天以前的一律压到最左端。 */
  .tl{background:var(--card);border:2px solid var(--bd);max-width:820px}
  /* margin 左右必须跟 .tl-name(200px)和 .tl-n(70px)完全对齐 —— 轴和轨道要共用
     同一套坐标,否则刻度就是错的:漏掉右边那 70px 的话,"现在"会落在轨道之外,
     点永远够不着它(实测差了 70px,约轨道宽度的 11%)。 */
  .tl-axis{position:relative;height:24px;border-bottom:2px solid var(--bd);
    margin-left:200px;margin-right:70px}
  .tl-axis span{position:absolute;top:7px;transform:translateX(-50%);font-size:9px;
    font-weight:700;letter-spacing:.1em;color:var(--faint);white-space:nowrap}
  .tl-axis span.end{transform:translateX(-100%)}
  .tl-row{display:flex;align-items:center;height:44px;border-bottom:1px solid var(--bd2)}
  .tl-row:last-child{border-bottom:none}
  .tl-name{width:200px;flex:0 0 auto;padding:0 14px;border-right:1px solid var(--bd2);
    height:100%;display:flex;flex-direction:column;justify-content:center;overflow:hidden}
  .tl-name b{font-size:12.5px;font-weight:800;letter-spacing:-.01em;line-height:1.25;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .tl-name span{font-size:10px;color:var(--muted);margin-top:2px;white-space:nowrap;
    overflow:hidden;text-overflow:ellipsis}
  .tl-track{position:relative;flex:1;height:100%;min-width:0}
  /* 刻度线的位置由 TS 里同一个函数算出来(见 ui.ts 的 tlPos),不写死百分比 ——
     写死的话改了刻度函数轴就会开始说谎。 */
  .tl-grid{position:absolute;top:0;bottom:0;width:1px;background:#eeece8}
  /* 定位要对准**点本身**,不是"点+标签"这个整体。
     一开始写的是 translate(-50%,-50%),那居中的是整个 flex 容器 —— 点被标签的宽度
     推着往左跑,left:0% 的点会跑到左边名字列里去。改成:
       正常  容器左边缘对齐 → 负 margin 半个点宽,把点心拉回目标位置
       flip  容器右边缘对齐(row-reverse 下点在最右)→ 正 margin 半个点宽
     半个点宽 = 5px(点是 10px)。 */
  .tl-dot{position:absolute;top:50%;transform:translateY(-50%);margin-left:-5px;
    display:flex;align-items:center;gap:7px}
  .tl-dot i{width:10px;height:10px;background:var(--fg);display:block;flex:0 0 auto}
  .tl-dot em{font-style:normal;font-size:10.5px;font-weight:700;white-space:nowrap}
  /* 颜色的分工(红色只用在真正该看的地方):
       正常(24 小时内)  实心黑点 —— 健康就是没有颜色
       安静(1~7 天)     空心灰点 + 灰字 —— 一眼看出谁掉队了
       失联(≥7 天)      红色 —— 一周没来拉订阅,多半是设备换了/客户端删了/链接失效了
     一开始把"刚刚来过"标成红色,那是反的:红色代表出问题,不该拿来标一件好事,
     而且健康的设备本来就都很新,半屏都红之后红色就不再是"看这里"了。 */
  .tl-dot.cold i{background:none;border:2px solid var(--bd2)}
  .tl-dot.cold em{color:var(--faint);font-weight:600}
  .tl-dot.gone i{background:none;border:2px solid var(--accent)}
  .tl-dot.gone em{color:var(--accent);font-weight:700}
  /* 靠右端的点,标签翻到左边,免得被容器裁掉 */
  .tl-dot.flip{flex-direction:row-reverse;transform:translate(-100%,-50%);margin-left:5px}
  /* 贴着左端的点(≥7 天,被压到 0%):点心正好在 0% 的话会有一半露到轨道外、压在
     名字列的边线上,看着像没对齐。这一档改成左边缘对齐 —— 它本来就是个"≥"的标记
     而不是精确时刻,贴着起点反而更贴切。 */
  .tl-dot.pin{margin-left:0}
  .tl-n{width:70px;flex:0 0 auto;text-align:right;padding-right:14px;
    font-size:15px;font-weight:800;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
  .tl-n small{font-size:9px;font-weight:700;color:var(--faint);margin-left:3px;letter-spacing:.06em}
  .tl-row.cold .tl-n{color:var(--faint)}
  .tl-row.gone .tl-n{color:var(--accent)}
  .tl-empty{font-size:11px;color:var(--muted);opacity:.65}
  .hr{border-top:2px solid var(--bd);margin:20px 0}
  .qr-mask{display:none;position:fixed;inset:0;background:rgba(26,26,26,.72);align-items:center;justify-content:center;z-index:50}
  .qr-mask.show{display:flex}
  .qr-card{background:#fff;padding:28px;border:2px solid var(--bd);text-align:center;max-width:300px}
  .qr-card #qrbox{margin:8px auto}
  .qr-card p{font-size:12px;color:var(--muted);word-break:break-all;margin:12px 0 0}
  /* 顶部横向导航 */
  .topbar{display:flex;align-items:center;gap:0;border-bottom:3px solid var(--bd);padding:20px 0 0;margin-bottom:0;flex-wrap:wrap}
  .brand{font-weight:800;font-size:16px;letter-spacing:-.01em;margin-right:auto;padding-bottom:14px}
  /* "旧版"角标。用灰的不用红的 —— 这一版没坏,只是不再是默认入口了。 */
  .brand-tag{font-size:10px;font-weight:700;letter-spacing:.06em;vertical-align:2px;
    color:var(--muted);border:1px solid var(--bd2);padding:1px 5px;margin-left:4px}
  .nav{display:flex;gap:2px;flex-wrap:wrap}
  .nav a{display:block;padding:10px 18px;color:var(--fg);text-decoration:none;font-size:13px;font-weight:600;cursor:pointer;border:2px solid transparent;border-bottom:none;margin-bottom:-1px}
  .nav a:hover{color:var(--accent)}
  .nav a.active{border-color:var(--bd);border-bottom:3px solid var(--bg);background:var(--bg);color:var(--accent)}
  .nav a.tool-link{margin-left:8px;border:2px solid var(--bd);background:var(--fg);color:#fff}
  .nav a.tool-link:hover{background:var(--accent);border-color:var(--accent)}
  .main{padding:24px 0 0}
  .pane{display:none}
  .pane.active{display:block}
  .pane h2:first-child{margin-top:0}
  #node-table-wrap{border:2px solid var(--bd);max-height:560px;overflow:auto;background:#fff}
  #node-table{width:100%;border-collapse:collapse;font-size:12px}
  #node-table thead th{position:sticky;top:0;background:var(--fg);color:#fff;text-align:left;padding:8px 10px;font-size:11px;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap;user-select:none;z-index:1}
  #node-table thead th.sortable{cursor:pointer}
  #node-table thead th.sortable:hover{color:var(--accent)}
  #node-table thead th .arrow{display:inline-block;width:10px}
  #node-table tbody td{padding:6px 10px;border-top:1px solid var(--bd2);vertical-align:middle}
  #node-table tbody tr.off{opacity:.4;background:var(--bg)}
  #node-table tbody tr.drag-over{outline:2px dashed var(--accent);outline-offset:-2px}
  #node-table .mono{font-family:ui-monospace,Menlo,monospace}
  #node-table input[type=checkbox]{accent-color:var(--accent);width:15px;height:15px}
  .drag-handle{cursor:grab;display:inline-flex;flex-direction:column;gap:2px;padding:4px 2px;user-select:none}
  .drag-handle span{display:block;width:14px;height:2px;background:var(--muted)}
  .proto-badge{display:inline-flex;align-items:center;gap:4px;font-size:10px;font-weight:700;padding:2px 7px 2px 5px;border:1.5px solid currentColor;white-space:nowrap;text-transform:uppercase}
  .proto-badge svg{width:12px;height:12px;flex-shrink:0}
  .proto-badge.p-vless{color:#ec3013}
  .proto-badge.p-anytls{color:#9d5fc9}
  .proto-badge.p-trojan{color:#2f9e5b}
  .proto-badge.p-vmess{color:#3a6fd8}
  .proto-badge.p-ss{color:#c98a1f}
  .speed-cell{display:flex;flex-direction:column;gap:3px;min-width:64px}
  .speed-bar{width:64px;height:4px;background:var(--bd2)}
  .speed-fill{height:100%;background:var(--accent)}
  .proto-stack{display:flex;height:18px;width:100%;max-width:400px;border:1px solid var(--bd2);overflow:hidden;margin-top:6px}
  .proto-stack-seg{height:100%}
  .proto-legend{display:flex;gap:14px;margin-top:6px;font-size:11px;flex-wrap:wrap}
  .proto-legend span{display:flex;align-items:center;gap:5px}
  .proto-legend i{width:9px;height:9px;display:inline-block;flex-shrink:0}
  .area-badge{font-size:11px}
  .speed-badge{font-size:11px;color:var(--muted)}
  .row-actions{display:flex;gap:4px;white-space:nowrap;align-items:center}
  .row-actions button{padding:3px 7px;font-size:10px;height:auto}
  @media(max-width:720px){
    .topbar{flex-direction:column;align-items:flex-start}
    .brand{padding-bottom:8px}
  }
</style>`;

// 页头。带上 <title> —— 现在新旧两版会同时开在两个标签里,没有标题的话两个标签
// 长得一模一样,只能靠猜。默认那句给登录页/查码页这些共用的小页面。
const head = (title = "proxy-sub 后台") =>
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8">` +
  `<meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<title>${escapeHtml(title)}</title>${STYLE}`;
const HEAD = head();

export function loginPage(msg = ""): string {
  return `${HEAD}<div class="box"><h2>管理登录</h2>${msg ? `<p class="err">${escapeHtml(msg)}</p>` : ""}
  <form method="post"><input type="hidden" name="action" value="login">
  <input name="code" placeholder="当季登录码" autocomplete="off" style="width:100%;margin-bottom:10px">
  <button style="width:100%">登录</button></form></div>`;
}

export function seedPage(msg = ""): string {
  return `${HEAD}<div class="box"><h2>查看当季登录码</h2>${msg ? `<p class="err">${escapeHtml(msg)}</p>` : ""}
  <form method="post"><input name="seed" placeholder="输入种子(SEED)" autocomplete="off" style="width:100%;margin-bottom:10px">
  <button style="width:100%">查看</button></form></div>`;
}

export function codesPage(q: string, codes: string[]): string {
  return `${HEAD}<div style="max-width:380px;margin:80px auto">
  <h2>${escapeHtml(q)} 登录码</h2><p class="sub">任一可登录后台:</p>
  <ul>${codes.map((c) => `<li><code>${c}</code></li>`).join("")}</ul></div>`;
}

export function noticeHtml(msg: string, good: boolean): string {
  return `<div class="notice ${good ? "good" : "bad"}">${escapeHtml(msg)}</div>`;
}

// 状态页协议占比条的配色,顺序跟 ALL_PROTOS 一一对应。
const PROTO_COLORS = ["#ec3013", "#9d5fc9", "#2f9e5b", "#d98a00", "#2d7fd3"];

// 后台链接列表按**格式**列,一种格式一行(见 formats.ts 的 listed 字段)。
// 以前是八行,其中 openclash / v2rayn 跟别的格式输出一模一样,v2box 只是 base64 的一个
// 特例——三条纯属看着多。它们的链接依然有效(已经发出去的旧链接不会失效),只是不再
// 单独占一行;v2box 作为 base64 的变体挂在那一行下面。

function formatLabel(tag: string | undefined): string {
  return FORMATS[tag ?? ""]?.label ?? FORMATS[DEFAULT_FORMAT].label;
}

// 手动加节点(见下方"追加节点"表单+客户端脚本里的 appendNodes)之后,总量的上限——
// 跟 config.ts 的 NODE_CAP / Mac 端 select_and_push.py 的 MAX_NODES 是同一个数,超了就从末尾砍。
const POOL_CAP = 100;

// sing-box 客户端扫码"导入远程订阅"认的不是原始订阅 URL,而是它自己的深链接协议:
// sing-box://import-remote-profile?url=<url编码后的订阅地址>#<url编码后的名字>
// 直接把 https:// 订阅地址编进二维码,sing-box 扫出来不认识。"复制"按钮不受影响,
// 依然给原始订阅地址(手动粘贴导入等场景还是需要原始地址)。
function qrPayloadFor(format: string, url: string, name: string): string {
  if (format === "singbox") {
    return `sing-box://import-remote-profile?url=${encodeURIComponent(url)}#${encodeURIComponent(name)}`;
  }
  return url;
}

// 一条链接在后台列表里的那一行:格式名 + 支持它的客户端 + 这条链接实际有几个节点。
// "实际有几个节点"是按 formats.ts 里登记的协议支持表算的,跟订阅出口用的是同一张表,
// 所以不会出现后台写 100、客户端只解析出 12 个这种对不上的情况(Surge 尤其明显:
// 它不支持 vless/anytls,数字通常远小于其他格式)。
// 一条链接下面的"最近在用的客户端"。
//
// 能显示什么受限于订阅接口能拿到什么:一个普通 HTTP GET,没有 cookie 也没有设备标识,
// 只有 User-Agent + IP + 时间。所以这里认出来的是**客户端类型**,不是设备身份——
// 两台都装了小火箭的 iPhone 在这儿长得一模一样。真要区分人/设备,靠的是每台设备一条
// 不同的订阅链接(不同用户名+id),不是靠这个列表。
// 时间轴的刻度:把"多久以前"映射到 0(最左=7天前及更早)~ 1(最右=现在)。
//
// 用对数而不是线性,是因为线性下最近几小时会全部挤在最右边一两个像素里 —— 而那一段
// 恰恰最需要分辨("刚刚来过"和"三小时前来过"是两回事)。7 天以前的一律压到最左端:
// 再往前对"这台设备还在不在用"这个问题已经没有信息量了。
export const TL_SPAN_HOURS = 168; // 7 天

export function tlPos(ageMs: number): number {
  const h = Math.max(0, ageMs) / 3600_000;
  const p = 1 - Math.log1p(h) / Math.log1p(TL_SPAN_HOURS);
  return Math.max(0, Math.min(1, p));
}

/** 轴上的刻度。位置由 tlPos 算,不写死 —— 写死的话改了刻度函数轴就会开始说谎。 */
export const TL_TICKS: Array<{ h: number; label: string }> = [
  { h: TL_SPAN_HOURS, label: "7 天前" },
  { h: 72, label: "3 天" },
  { h: 24, label: "24 小时" },
  { h: 6, label: "6 小时" },
  { h: 0, label: "现在" },
];

function deviceList(hits: DeviceHit[], _id: string): string {
  if (hits.length === 0) {
    return `<div class="tl-empty" style="margin:6px 0 0 150px">还没有客户端拉过这条链接</div>`;
  }

  const now = Date.now();
  const axis = TL_TICKS.map((t) => {
    const pct = (tlPos(t.h * 3600_000) * 100).toFixed(2);
    // 最右那个"现在"要往左收,不然半个标签会被容器裁掉
    const cls = t.h === 0 ? ' class="end"' : "";
    return `<span${cls} style="left:${pct}%">${t.label}</span>`;
  }).join("");

  // 刻度线只画中间那几条:两端就是边框本身,再画一条是多余的
  const grid = TL_TICKS.slice(1, -1)
    .map((t) => `<div class="tl-grid" style="left:${(tlPos(t.h * 3600_000) * 100).toFixed(2)}%"></div>`)
    .join("");

  // 最近的排最前面,于是点在轴上从右往左依次下沉,扫一眼就看出谁掉队了
  const rows = [...hits].sort((a, b) => b.last - a.last).map((h) => {
    const info = parseUa(h.ua);
    const meta = metaOf(info.client);
    const os = parseOs(h.ua, appleHintOf(info.client));
    const age = now - h.last;
    const hours = age / 3600_000;
    // ≥7 天 = 失联(标红,值得去看一眼);24 小时~7 天 = 安静(灰);其余是正常
    const state = hours >= TL_SPAN_HOURS ? "gone" : hours >= 24 ? "cold" : "";
    const pct = tlPos(age) * 100;
    // 点落在右边 65% 之后,把时间标签翻到点的左边,免得被裁
    const flip = pct > 65 ? " flip" : pct < 1 ? " pin" : "";

    const name = info.known ? info.client : "未识别";
    // 第二行放版本/系统/IP;认出来的客户端还把"它是个什么东西"塞进 title,
    // 鼠标停上去就能看到,不占版面(之前那版把这段藏在点击之后,反而没人会去点)
    const sub = [info.version, os, h.ip].filter(Boolean).join(" · ");
    const tip = [
      info.known ? `${info.client}${info.version ? " " + info.version : ""}` : "未识别的客户端",
      meta.what,
      meta.platforms ? `平台:${meta.platforms}` : "",
      meta.core ? `内核:${meta.core}` : "",
      h.hwid ? `设备标识:${h.hwid}` : "",
      `原始 UA:${h.ua}`,
    ].filter(Boolean).join("\n");

    return `<div class="tl-row${state ? " " + state : ""}" title="${escapeHtml(tip)}">
      <div class="tl-name"><b>${escapeHtml(name)}</b><span>${escapeHtml(sub || "—")}</span></div>
      <div class="tl-track">${grid}
        <div class="tl-dot ${state}${flip}" style="left:${pct.toFixed(2)}%"><i></i><em>${timeAgo(h.last)}</em></div>
      </div>
      <div class="tl-n">${h.count}<small>次</small></div>
    </div>`;
  }).join("");

  return `<div class="tl" style="margin:6px 0 0 150px">
      <div class="tl-axis">${axis}</div>
      ${rows}
    </div>`;
}

function linkRow(
  // 以前 Dock 用这个 id 关联点开的详情面板;时间轴不需要详情面板了,
  // 但每条链接各有一条时间轴,仍然要个键来区分,所以保留成中性的名字。
  rowKey: string,
  spec: FormatSpec,
  url: string,
  qr: string,
  count: number,
  total: number,
  variants: { spec: FormatSpec; url: string; hits: DeviceHit[] }[] = [],
  hits: DeviceHit[] = [],
): string {
  const short = count < total
    ? `<span class="tag" style="flex-shrink:0" title="节点池共 ${total} 个,这个格式支持的协议只覆盖其中 ${count} 个">${count} / ${total} 个节点</span>`
    : `<span class="tag" style="flex-shrink:0">${count} 个节点</span>`;
  return `<div style="padding:9px 0;border-bottom:1px solid var(--bd2)">
      <div style="display:flex;align-items:center;gap:10px">
        <span style="min-width:150px;font-weight:600;font-size:12px">${escapeHtml(spec.label)}</span>
        <code style="font-size:11px;flex:1;overflow:auto;color:var(--muted)">${escapeHtml(url)}</code>
        ${short}
        <button type="button" class="ghost" onclick='copyLink(${JSON.stringify(url)},this)'>复制</button>
        <button type="button" class="ghost" onclick='showQR(${JSON.stringify(qr)})'>二维码</button>
      </div>
      <div style="font-size:11px;color:var(--muted);margin:3px 0 0 150px">
        支持:${escapeHtml(spec.clients)}${spec.note ? `<br><span style="color:var(--muted);font-style:italic">${escapeHtml(spec.note)}</span>` : ""}
      </div>
      ${deviceList(hits, rowKey)}
      ${variants.map((v, vi) => `<div style="display:flex;align-items:center;gap:8px;margin:5px 0 0 150px;font-size:11px">
        <span style="color:var(--fg);opacity:.75;font-weight:600;flex-shrink:0">↳ ${escapeHtml(v.spec.clients)}</span>
        <code style="font-size:10px;flex:1;overflow:auto;color:var(--muted)">${escapeHtml(v.url)}</code>
        <button type="button" class="ghost" style="padding:2px 8px;font-size:10px" onclick='copyLink(${JSON.stringify(v.url)},this)'>复制</button>
      </div>${v.spec.note ? `<div style="font-size:11px;color:var(--muted);margin:2px 0 0 166px;font-style:italic">${escapeHtml(v.spec.note)}</div>` : ""}${deviceList(v.hits, `${rowKey}-v${vi}`)}`).join("")}
    </div>`;
}

export function dashboardPage(opts: {
  devices: Device[];
  nodes: string;
  nodesUpdated: number;
  nodeStats: NodeStats;
  // 每台设备各条链接下"最近在用的客户端"。key 是用户名。
  devicesByTag: Map<string, Map<string, DeviceHit[]>>;
  origin: string;
  hasHistory: boolean;
  notice?: string;
}): string {
  const { devices, nodes, nodesUpdated, nodeStats, devicesByTag, origin, hasHistory, notice = "" } = opts;

  const rows = devices.map((d) => {
    const link = `${origin}/l/${encodeURIComponent(d.username)}/${d.id}`;
    const j = JSON.stringify(link);
    const fmt = d.format ?? DEFAULT_FORMAT;
    const defSpec = FORMATS[fmt] ?? FORMATS[DEFAULT_FORMAT];
    const qj = JSON.stringify(qrPayloadFor(fmt, link, d.username));
    const detailId = `taglinks-${d.id}`;

    // 不带后缀的那条链接:走设备设置的默认格式
    const defaultRow = linkRow(
      `dev-${d.id}-default`,
      { ...defSpec, label: `${defSpec.label}(默认,不带后缀)` },
      link, qrPayloadFor(fmt, link, d.username),
      countFor(defSpec, nodeStats.byProto), nodeStats.total, [],
      // 不带后缀的链接在日志里 tag 记的是空串
      (devicesByTag.get(d.username) ?? new Map()).get("") ?? [],
    );

    const hitsOf = devicesByTag.get(d.username) ?? new Map<string, DeviceHit[]>();
    const tagRows = LISTED_FORMATS.map((spec) => {
      const tagLink = `${link}/${spec.tag}`;
      const variants = (spec.variants ?? [])
        .map((v) => FORMATS[v])
        .filter(Boolean)
        .map((vs) => ({ spec: vs, url: `${link}/${vs.tag}`, hits: hitsOf.get(vs.tag) ?? [] }));
      return linkRow(
        `dev-${d.id}-${spec.tag}`, spec, tagLink, qrPayloadFor(spec.tag, tagLink, `${d.username}-${spec.tag}`),
        countFor(spec, nodeStats.byProto), nodeStats.total, variants,
        hitsOf.get(spec.tag) ?? [],
      );
    }).join("");

    return `<tr>
      <td><strong>${escapeHtml(d.username)}</strong></td>
      <td style="color:var(--muted)">${escapeHtml(d.note)}</td>
      <td><span class="status ${d.enabled ? "on" : "off"}">${d.enabled ? "启用" : "停用"}</span></td>
      <td><span class="tag">${escapeHtml(formatLabel(fmt))}</span></td>
      <td class="hits">${timeAgo(d.lastSeen)}<br><span style="opacity:.7">共 ${d.hits ?? 0} 次</span></td>
      <td><button type="button" class="ghost" onclick="toggleDeviceDetail('${detailId}')">链接</button></td>
      <td><div class="actions">
        <button type="button" class="ghost" onclick='copyLink(${j},this)'>复制</button>
        <button type="button" class="ghost" onclick='showQR(${qj})'>二维码</button>
        <a href="?user=${encodeURIComponent(d.username)}"><button type="button" class="ghost">详情</button></a>
        <form method="post"><input type="hidden" name="action" value="switchformat"><input type="hidden" name="username" value="${escapeHtml(d.username)}"><button class="ghost" title="当前默认 ${escapeHtml(formatLabel(fmt))},点击轮换到下一种(不带后缀的那条链接会跟着变)">默认格式</button></form>
        <form method="post"><input type="hidden" name="action" value="rotate"><input type="hidden" name="username" value="${escapeHtml(d.username)}"><button class="ghost" onclick="return confirm('换链接后旧链接立即失效,需重新发给对方。继续?')">换链接</button></form>
        <form method="post"><input type="hidden" name="action" value="toggle"><input type="hidden" name="username" value="${escapeHtml(d.username)}"><button class="ghost">${d.enabled ? "停用" : "启用"}</button></form>
        <form method="post" onsubmit="return confirm('删除 ${escapeHtml(d.username)} ?')"><input type="hidden" name="action" value="del"><input type="hidden" name="username" value="${escapeHtml(d.username)}"><button class="danger">删除</button></form>
      </div></td></tr>
      <tr class="device-detail-tr" id="${detailId}" style="display:none">
        <td colspan="7" style="background:var(--bg);padding:14px 20px 16px">
          <div style="margin-left:22px;border-left:3px solid var(--bd);padding-left:16px">
            <div style="font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.05em;font-weight:700;margin-bottom:6px">订阅链接(一种格式一条,标注了支持它的客户端和实际能给到多少节点)</div>
            ${defaultRow}
            ${tagRows}
          </div>
        </td>
      </tr>`;
  }).join("");

  const updatedText = nodesUpdated
    ? `上次更新:${timeAgo(nodesUpdated)}(${new Date(nodesUpdated).toLocaleString("zh-CN")})`
    : "尚未保存过节点";

  return `${head("proxy-sub 旧版后台")}
  <div class="topbar">
    <div class="brand">proxy-sub <span class="brand-tag">旧版</span></div>
    <nav class="nav">
      <a data-pane="status" class="active" onclick="showPane('status',this)">状态</a>
      <a data-pane="devices" onclick="showPane('devices',this)">设备管理</a>
      <a data-pane="nodes" onclick="showPane('nodes',this)">节点内容</a>
      <a data-pane="backup" onclick="showPane('backup',this)">备份</a>
      <a data-pane="system" onclick="showPane('system',this)">系统 / 邮件</a>
      <a href="${ADMIN_PATH}/tools" class="tool-link">🧰 工具箱</a>
      <a href="${ADMIN_PATH}" class="tool-link">🖥 新版后台</a>
    </nav>
  </div>
  ${notice}
  <div class="main">

      <section class="pane" id="pane-devices">
        <h2>设备管理</h2>
        <form method="post" class="addform"><input type="hidden" name="action" value="add">
          <input name="username" placeholder="用户名(如 dell3600_kingGarden)" required>
          <input name="note" placeholder="设备码(留空自动生成数字)">
          <select name="format">
            ${(DEFAULT_FORMAT_TAGS as readonly string[]).map((t) =>
              `<option value="${t}"${t === DEFAULT_FORMAT ? " selected" : ""}>${escapeHtml(FORMATS[t].label)}</option>`).join("")}
          </select>
          <button>添加设备</button></form>
        <div class="tablewrap"><table><tr><th>用户名</th><th>设备码</th><th>状态</th><th>格式</th><th>最近访问</th><th>链接</th><th>操作</th></tr>
          ${rows || `<tr><td colspan="7" style="color:var(--muted)">暂无设备</td></tr>`}</table></div>
      </section>

      <section class="pane" id="pane-nodes">
        <h2>节点内容</h2>
        <p class="sub" style="margin-bottom:14px">
          共 <strong id="node-count">0</strong> 个节点 · ${escapeHtml(updatedText)}
          <span id="dirty-badge" class="tag tag-accent" style="display:none;margin-left:8px">未保存</span>
        </p>
        <p class="sub" style="margin-bottom:14px">
          点表头按那一列排序(协议/Server/Port/地区/速度/安全,再点一次反向)。操作列里的 ▲▼ 单步移动,☰ 可以直接拖拽——都只在启用组或停用组内部生效,想让哪个排最前就挪到最上面,不一定是速度最快的那个。
          "停用"的节点会自动沉到最后,并且<strong>不会再推给任何客户端</strong>(真的从订阅内容里拿掉,不是只在这里看不见),随时可以再启用。
          "解析"跳转到工具箱的节点链接解析,看完可以返回这里(未保存的改动会先提醒你)。
        </p>

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;align-items:center">
          <button type="button" class="ghost" onclick="selectAllNodes(true)">全选</button>
          <button type="button" class="ghost" onclick="selectAllNodes(false)">全部取消</button>
          <button type="button" class="danger" onclick="deleteSelectedNodes()">删除选中(<span id="sel-count">0</span>)</button>
        </div>

        <div id="node-table-wrap">
          <table id="node-table">
            <thead><tr>
              <th style="width:26px"></th>
              <th class="sortable" onclick="sortBy('protocol')">协议<span class="arrow" id="arrow-protocol"></span></th>
              <th class="sortable" onclick="sortBy('server')">Server<span class="arrow" id="arrow-server"></span></th>
              <th class="sortable" onclick="sortBy('port')">Port<span class="arrow" id="arrow-port"></span></th>
              <th class="sortable" onclick="sortBy('area')">地区<span class="arrow" id="arrow-area"></span></th>
              <th class="sortable" onclick="sortBy('speed')">速度<span class="arrow" id="arrow-speed"></span></th>
              <th class="sortable" onclick="sortBy('security')">安全<span class="arrow" id="arrow-security"></span></th>
              <th style="width:250px">操作</th>
            </tr></thead>
            <tbody id="node-tbody"></tbody>
          </table>
        </div>

        <h2 style="font-size:15px;margin-top:24px">追加节点</h2>
        <p class="sub" style="margin-bottom:8px">粘贴一条或多条节点链接,一行一个。会自动跳过与已有列表重复、或格式无法识别的行。新节点会插到启用组<strong>最前面</strong>,末尾的"自我节点"(时间戳)会自动刷新成现在的时间并加上"updated from web"提示;如果总数超过 ${POOL_CAP} 个,会从末尾自动移除多出来的(点下方"保存节点"才会真正生效)。</p>
        <textarea id="add-input" rows="4" style="width:100%" placeholder="vless://...&#10;anytls://...&#10;trojan://...&#10;vmess://...&#10;ss://..."></textarea>
        <div style="display:flex;gap:8px;margin-top:8px;align-items:center">
          <button type="button" class="ghost" onclick="appendNodes()">追加到列表</button>
          <span id="add-msg" class="sub"></span>
        </div>

        <div class="hr"></div>

        <form id="save-form" method="post" onsubmit="return prepareSaveNodes(this)" style="display:flex;gap:8px;align-items:center">
          <input type="hidden" name="action" value="savenodes">
          <input type="hidden" name="nodes" id="save-nodes-input">
          <button>保存节点</button>
          ${hasHistory ? `<button type="button" class="ghost" onclick="if(confirm('恢复到上一版节点?当前内容会被替换。'))document.getElementById('restoreForm').submit()">恢复上一版</button>` : ""}
        </form>
        ${hasHistory ? `<form id="restoreForm" method="post" style="display:none"><input type="hidden" name="action" value="restorenodes"></form>` : ""}
      </section>

      <section class="pane active" id="pane-status">
        <h2>状态</h2>

        <h3 style="font-size:14px;margin:18px 0 8px">本批次(Mac mini 推送)</h3>
        <div class="tablewrap"><table>
          <tr><th style="width:180px">批次标签</th><td>${nodeStats.batchLabel ? escapeHtml(nodeStats.batchLabel) : "<span style='color:var(--muted)'>暂无(还没推送过)</span>"}</td></tr>
          <tr><th>Deno 收到时间</th><td>${
            nodesUpdated
              ? `<span style="color:${Date.now() - nodesUpdated > 24 * 3600 * 1000 ? "var(--accent)" : "var(--ok)"};font-weight:600">${timeAgo(nodesUpdated)}</span> · ${new Date(nodesUpdated).toLocaleString("zh-CN")}${Date.now() - nodesUpdated > 24 * 3600 * 1000 ? ' <span class="tag" style="background:var(--accent);color:#fff;border-color:var(--accent)">超过24小时未更新</span>' : ""}`
              : "—"
          }</td></tr>
          <tr><th>节点数(不含时间戳假节点)</th><td>
            <strong>${nodeStats.total}</strong> 个 — ${ALL_PROTOS.map((p) => `${p} <strong>${nodeStats.byProto[p]}</strong>`).join(" · ")}
            ${nodeStats.total > 0 ? `
            <div class="proto-stack">${ALL_PROTOS.map((p, i) => ({ n: nodeStats.byProto[p], color: PROTO_COLORS[i] }))
              .filter((x) => x.n > 0)
              .map((x) => `<div class="proto-stack-seg" style="width:${(x.n / nodeStats.total * 100).toFixed(1)}%;background:${x.color}"></div>`).join("")}</div>
            <div class="proto-legend">${ALL_PROTOS.map((p, i) => nodeStats.byProto[p] > 0
              ? `<span><i style="background:${PROTO_COLORS[i]}"></i>${p} ${Math.round(nodeStats.byProto[p] / nodeStats.total * 100)}%</span>`
              : "").join("")}</div>` : ""}
          </td></tr>
        </table></div>
        ${nodeStats.batchLabel && nodeStats.batchLabel.includes("⚠") ? `<div class="notice bad" style="margin-top:12px">这批节点里有协议在吃缓存兜底(标签里带 ⚠),说明 Mac mini 上一轮该协议没测出新节点。</div>` : ""}

        <h3 style="font-size:14px;margin:24px 0 8px">服务器</h3>
        <div class="tablewrap"><table>
          <tr><th style="width:180px">部署地址</th><td class="url" style="max-width:none">${escapeHtml(origin)}</td></tr>
          <tr><th>当前服务器时间</th><td>${new Date().toLocaleString("zh-CN")}</td></tr>
          <tr><th>设备总数</th><td>${devices.length} 个(启用 ${devices.filter((d) => d.enabled).length} 个)</td></tr>
        </table></div>

        <h3 style="font-size:14px;margin:24px 0 8px">设备访问一览</h3>
        <div class="tablewrap"><table><tr><th>用户名</th><th>设备码</th><th>状态</th><th>累计次数</th><th>最近访问</th></tr>
          ${devices.length ? devices.map((d) => `<tr>
            <td><strong>${escapeHtml(d.username)}</strong></td>
            <td style="color:var(--muted)">${escapeHtml(d.note)}</td>
            <td><span class="status ${d.enabled ? "on" : "off"}">${d.enabled ? "启用" : "停用"}</span></td>
            <td>${d.hits ?? 0}</td>
            <td class="hits">${timeAgo(d.lastSeen)}</td>
          </tr>`).join("") : `<tr><td colspan="5" style="color:var(--muted)">暂无设备</td></tr>`}
        </table></div>
      </section>

      <section class="pane" id="pane-backup">
        <h2>备份</h2>
        <p class="sub">导出:把全部设备和节点存成一段文本,妥善保管,重建时可恢复。</p>
        <div class="row"><a href="?export=1"><button type="button" class="ghost">导出备份</button></a></div>
        <p class="sub" style="margin-top:18px;color:var(--accent)">恢复会覆盖现有全部设备和节点,谨慎使用。</p>
        <form method="post" class="row" onsubmit="return confirm('恢复将覆盖现有全部设备和节点!确定?')">
          <input type="hidden" name="action" value="importbackup">
          <input name="backup" placeholder="粘贴备份文本以恢复" style="flex:1;min-width:240px">
          <button class="danger">恢复备份</button>
        </form>
      </section>

      <section class="pane" id="pane-system">
        <h2>邮件测试</h2>
        <form method="post"><input type="hidden" name="action" value="testmail">
          <div class="row"><button class="ghost">发送测试邮件</button>
            <span class="sub">发送到 ${escapeHtml(ADMIN_EMAIL || "(未设置 ADMIN_EMAIL)")}</span></div></form>
        <h2 style="margin-top:18px">季度 Access Code 邮件</h2>
        <form method="post"><input type="hidden" name="action" value="resendquarter">
          <div class="row"><button class="ghost">重发本季度 Access Code</button>
            <span class="sub">重新发送当前季度 10 个 8 位码到 ${escapeHtml(ADMIN_EMAIL || "(未设置 ADMIN_EMAIL)")}</span></div></form>
        <h2 style="margin-top:18px">KV 迁移到 Neon</h2>
        <form method="post"><input type="hidden" name="action" value="importkv">
          <div class="row"><button class="ghost">导入 KV → Neon</button>
            <span class="sub">复制设备/节点/服务状态/邮件标记/日志缓冲到 Neon，不删除 KV</span></div></form>
        <form method="post" style="margin-top:8px"><input type="hidden" name="action" value="kvstatus">
          <div class="row"><button class="ghost">查看 Neon 状态</button></div></form>
      </section>

  </div>

  <div class="qr-mask" id="qrmask" onclick="if(event.target===this)this.classList.remove('show')">
    <div class="qr-card"><div id="qrbox"></div><p id="qrtext"></p>
      <button class="ghost" style="margin-top:14px" onclick="document.getElementById('qrmask').classList.remove('show')">关闭</button></div>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js"></script>
  <script>
  function showPane(name, el){
    document.querySelectorAll('.pane').forEach(p=>p.classList.remove('active'));
    document.getElementById('pane-'+name).classList.add('active');
    document.querySelectorAll('.nav a[data-pane]').forEach(a=>a.classList.remove('active'));
    el.classList.add('active');
    try{ history.replaceState(null,'','#'+name); }catch(e){}
  }
  // 进页面时按 URL hash 恢复上次所在分类
  (function(){
    const h=(location.hash||'').replace('#','');
    if(h){ const el=document.querySelector('.nav a[data-pane="'+h+'"]'); if(el) showPane(h,el); }
  })();

  function toggleDeviceDetail(id){
    const target = document.getElementById(id);
    const isOpen = target.style.display !== 'none';
    document.querySelectorAll('.device-detail-tr').forEach(tr=>{ tr.style.display='none'; });
    target.style.display = isOpen ? 'none' : 'table-row';
  }
  async function copyLink(text, btn){
    try{ await navigator.clipboard.writeText(text); }
    catch(e){ const t=document.createElement('textarea');t.value=text;document.body.appendChild(t);t.select();try{document.execCommand('copy');}catch(_){}document.body.removeChild(t); }
    const old=btn.textContent;btn.textContent='已复制';btn.disabled=true;setTimeout(()=>{btn.textContent=old;btn.disabled=false;},1200);
  }
  function showQR(text){
    const box=document.getElementById('qrbox');box.innerHTML='';
    new QRCode(box,{text:text,width:220,height:220,correctLevel:QRCode.CorrectLevel.M});
    document.getElementById('qrtext').textContent=text;
    document.getElementById('qrmask').classList.add('show');
  }

  // ===== 节点列表管理 =====
  // 重要:KV 里存的 nodes 是 Mac mini 推送时的原样格式——整段 base64(标准订阅格式),
  // 不是按行的明文列表。要拆成一条条节点显示,得先 base64 解码;保存回去时再编码回 base64,
  // 不然 base64 订阅格式的客户端(v2rayN/V2Box 等)直接读这个值时会解析失败。
  //
  // 每个节点在内存里是 {uri, disabled} 对象。停用的节点存回去时会加上 OFF_PREFIX 前缀,
  // 服务端(protocol-filter.ts 的 stripDisabled)会在返回给任何客户端之前把这些行整个剔除——
  // 不是只在这个页面看不见,是真的不会出现在任何格式/标签的订阅内容里。
  const b64enc = new TextEncoder(), b64dec = new TextDecoder();
  const OFF_PREFIX = '#OFF# ';
  // 时间戳"自我节点"固定前缀(跟 nodepipe/select_and_push.py 的 marker_uri、node-stats.ts
  // 的 MARKER_PREFIX 保持一致)。手动添加节点时要认出它、更新它,不能把它当成普通节点处理。
  const MARKER_PREFIX = 'vless://00000000-0000-0000-0000-000000000000@127.0.0.1:1';
  // 手动添加节点后的总量上限,跟 config.ts 的 NODE_CAP、Mac 端 select_and_push.py 的 MAX_NODES 保持一致——
  // 超过了就从末尾砍,不然池子会无限膨胀到下一次 Mac mini 自动推送才被整体覆盖掉。
  const POOL_CAP = ${POOL_CAP};
  function fmtStamp(d){
    const p = n => String(n).padStart(2,'0');
    return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes());
  }
  function toB64(bytes){let s='';for(const b of bytes)s+=String.fromCharCode(b);return btoa(s);}
  function fromB64(b64){ try{ const s=atob(b64.trim()); const a=new Uint8Array(s.length); for(let i=0;i<s.length;i++)a[i]=s.charCodeAt(i); return a; }catch(e){ return null; } }

  function decodeNodesBlob(raw){
    const trimmed = (raw||'').trim();
    if(!trimmed) return [];
    let text = trimmed;
    // 已经是明文列表(以协议前缀或停用标记开头)就不用解码,直接按行拆
    if(!/^(vmess|vless|trojan|anytls|ss|ssr):\\/\\//i.test(trimmed) && !trimmed.startsWith(OFF_PREFIX)){
      const bytes = fromB64(trimmed);
      if(bytes) text = b64dec.decode(bytes);
    }
    return text.split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean).map(line=>{
      if(line.startsWith(OFF_PREFIX)) return { uri: line.slice(OFF_PREFIX.length), disabled: true };
      return { uri: line, disabled: false };
    });
  }

  // 把"US_1"这种带国家代码的文字前面补上对应国旗emoji;已经带旗子的原样返回(不重复加)。
  function flagOf(text){
    if(/[\\u{1F1E6}-\\u{1F1FF}]{2}/u.test(text)) return text;
    const m = text.match(/^([A-Z]{2})(?:[_\\-]|$)/);
    if(!m) return text;
    const cc = m[1];
    const flag = String.fromCodePoint(...[...cc].map(c=>0x1F1E6 + c.charCodeAt(0) - 65));
    return flag + ' ' + text;
  }

  // 协议图标(Claude Design 出的 mono 版,currentColor 描边,配合 CSS 里各协议的颜色)
  const PROTO_ICONS = {
    vless: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5l9 14 9-14"></path><path d="M8 5l4 6"></path></svg>',
    anytls: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9"></rect><path d="M8 11V7a4 4 0 0 1 8 0"></path><path d="M12 15v2"></path></svg>',
    trojan: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2l8 3v6c0 5-3.5 8.5-8 11-4.5-2.5-8-6-8-11V5l8-3z"></path><path d="M9 12l2 2 4-4"></path></svg>',
    vmess: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14"></rect><path d="M3 6l9 7 9-7"></path></svg>',
    ss: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12a8 8 0 0 1 8-8"></path><path d="M20 12a8 8 0 0 1-8 8"></path><circle cx="12" cy="12" r="2.5"></circle></svg>',
  };
  const PROTO_COLOR_HEX = { vless:'#ec3013', anytls:'#9d5fc9', trojan:'#2f9e5b', vmess:'#3a6fd8', ss:'#c98a1f' };

  function parseNodeDisplay(uri){
    const m = uri.match(/^([a-zA-Z0-9]+):\\/\\//);
    const proto = m ? m[1] : '?';
    const h = uri.indexOf('#');
    let name = h>=0 ? uri.slice(h+1) : '';
    try{ name = decodeURIComponent(name); }catch(e){}
    return { proto, name };
  }

  // 从 URI 里抠出 server/port/security,以及从名字里抠出地区/速度,给表格列和排序用。
  // vmess:// 整段是 base64 JSON,不是标准 URL,单独处理;vless/trojan/anytls 都是标准 URL 能直接解析。
  function parseNodeFields(item){
    const uri = item.uri;
    const { proto, name } = parseNodeDisplay(uri);
    const badges = name.split('|').map(s=>s.trim()).filter(Boolean);
    const area = badges[0] || '-';
    const speedBadge = badges.find(b=>/\\d+(\\.\\d+)?\\s*[KMGT]?B\\/s/i.test(b)) || '-';
    let server='-', port='', security='-';
    if(proto==='vmess'){
      try{
        const j = JSON.parse(b64dec.decode(fromB64(uri.slice(8))));
        server = j.add||'-'; port = j.port||''; security = j.tls==='tls'?'tls':'none';
      }catch(e){}
    }else{
      try{
        const u = new URL(uri);
        server = u.hostname||'-'; port = u.port||'';
        if(proto==='vless') security = u.searchParams.get('security')||'none';
        else if(proto==='trojan'||proto==='anytls') security = 'tls';
        else if(proto==='ss') security = '-';
      }catch(e){}
    }
    return { proto, server, port: port?Number(port):0, area, speed: speedBadge, security, name };
  }
  function speedSortValue(s){
    const m = String(s).match(/(\\d+(?:\\.\\d+)?)\\s*([KMGT]?)B\\/s/i);
    if(!m) return -1;
    const n = parseFloat(m[1]); const unit = m[2].toUpperCase();
    const mult = unit==='G'?1024*1024 : unit==='M'?1024 : unit==='K'?1 : 1/1024;
    return n*mult;
  }

  const INITIAL_NODES = ${jsonForScript(nodes)};
  let nodeLines = decodeNodesBlob(INITIAL_NODES);
  let dirty = false;
  let sortCol = null, sortDir = 1;
  let dragSrc = null;

  function markDirty(){ dirty = true; document.getElementById('dirty-badge').style.display='inline-block'; }

  // 保证不变量:启用的节点都排在停用的节点前面(组内相对顺序不变——JS sort 是稳定排序)
  function settleGroups(){ nodeLines.sort((a,b)=>(a.disabled?1:0)-(b.disabled?1:0)); }

  function sortBy(col){
    if(sortCol===col) sortDir = -sortDir; else { sortCol = col; sortDir = 1; }
    nodeLines.sort((a,b)=>{
      const fa = parseNodeFields(a), fb = parseNodeFields(b);
      let va = fa[col], vb = fb[col];
      if(col==='speed'){ va = speedSortValue(fa.speed); vb = speedSortValue(fb.speed); }
      if(typeof va==='number' && typeof vb==='number') return (va-vb)*sortDir;
      return String(va).localeCompare(String(vb))*sortDir;
    });
    markDirty();
    renderNodeList();
  }

  function escAttr(s){ return String(s).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;'); }

  function renderNodeList(){
    settleGroups();
    document.querySelectorAll('#node-table .arrow').forEach(a=>a.textContent='');
    if(sortCol){ const a=document.getElementById('arrow-'+sortCol); if(a) a.textContent = sortDir>0?'▲':'▼'; }

    const tbody = document.getElementById('node-tbody');
    tbody.innerHTML = nodeLines.map((item,i)=>{
      const f = parseNodeFields(item);
      const upDisabled = i===0 || nodeLines[i-1].disabled !== item.disabled;
      const downDisabled = i===nodeLines.length-1 || nodeLines[i+1].disabled !== item.disabled;
      return '<tr class="'+(item.disabled?'off':'')+'" draggable="false" data-i="'+i+'" data-uri="'+escAttr(item.uri)+'"'
        + ' ondragover="event.preventDefault();this.classList.add(\\'drag-over\\')"'
        + ' ondragleave="this.classList.remove(\\'drag-over\\')"'
        + ' ondragstart="handleDragStart(event)" ondrop="handleDrop(event)" ondragend="handleDragEnd(event)">'
        + '<td><input type="checkbox" data-i="'+i+'" onchange="updateSelCount()"></td>'
        + '<td><span class="proto-badge p-'+f.proto+'">'+(PROTO_ICONS[f.proto]||'')+f.proto+'</span></td>'
        + '<td class="mono">'+escAttr(f.server)+'</td>'
        + '<td class="mono">'+(f.port||'-')+'</td>'
        + '<td class="area-badge">'+escAttr(flagOf(f.area))+'</td>'
        + '<td><div class="speed-cell"><span>'+escAttr(f.speed)+'</span><div class="speed-bar"><div class="speed-fill" style="width:'+(speedSortValue(f.speed)<0?0:Math.min(100,speedSortValue(f.speed)/2000*100))+'%"></div></div></div></td>'
        + '<td>'+escAttr(f.security)+'</td>'
        + '<td><div class="row-actions">'
        +   '<button type="button" class="ghost" onclick="copyLink(this.closest(\\'tr\\').dataset.uri,this)">复制</button>'
        +   '<button type="button" class="ghost" onclick="goParse(this.closest(\\'tr\\').dataset.uri)">解析</button>'
        +   '<button type="button" class="ghost" '+(upDisabled?'disabled':'')+' onclick="moveNode('+i+',-1)">▲</button>'
        +   '<button type="button" class="ghost" '+(downDisabled?'disabled':'')+' onclick="moveNode('+i+',1)">▼</button>'
        +   '<span class="drag-handle" onmousedown="this.closest(\\'tr\\').draggable=true" onmouseup="this.closest(\\'tr\\').draggable=false"><span></span><span></span><span></span></span>'
        +   '<button type="button" class="ghost" onclick="toggleDisableNode('+i+')">'+(item.disabled?'启用':'停用')+'</button>'
        + '</div></td>'
        + '</tr>';
    }).join('');
    document.getElementById('node-count').textContent = nodeLines.length;
    updateSelCount();
  }
  function moveNode(i, dir){
    const j = i + dir;
    if(j<0 || j>=nodeLines.length) return;
    if(nodeLines[i].disabled !== nodeLines[j].disabled) return; // 只在同一组(启用/停用)内挪动
    const tmp = nodeLines[i]; nodeLines[i] = nodeLines[j]; nodeLines[j] = tmp;
    markDirty();
    renderNodeList();
  }
  function handleDragStart(e){ dragSrc = Number(e.currentTarget.dataset.i); e.dataTransfer.effectAllowed='move'; }
  function handleDrop(e){
    e.preventDefault();
    e.currentTarget.classList.remove('drag-over');
    const dst = Number(e.currentTarget.dataset.i);
    if(dragSrc===null || dragSrc===dst){ dragSrc=null; return; }
    if(nodeLines[dragSrc].disabled !== nodeLines[dst].disabled){ dragSrc=null; return; } // 只在同一组内拖
    const [item] = nodeLines.splice(dragSrc,1);
    nodeLines.splice(dst,0,item);
    dragSrc = null;
    markDirty();
    renderNodeList();
  }
  function handleDragEnd(e){ e.currentTarget.draggable=false; dragSrc=null; }
  function goParse(uri){
    if(dirty && !confirm('还有未保存的改动,离开这页会丢失。确定要去解析这个节点吗?')) return;
    location.href = '${ADMIN_PATH}/tools?parse='+encodeURIComponent(uri)+'&back='+encodeURIComponent(location.href);
  }
  function updateSelCount(){
    const n = document.querySelectorAll('#node-tbody input[type=checkbox]:checked').length;
    document.getElementById('sel-count').textContent = n;
  }
  function selectAllNodes(v){
    document.querySelectorAll('#node-tbody input[type=checkbox]').forEach(cb=>cb.checked=v);
    updateSelCount();
  }
  function deleteSelectedNodes(){
    const idxs = Array.from(document.querySelectorAll('#node-tbody input[type=checkbox]:checked')).map(cb=>Number(cb.dataset.i));
    if(idxs.length===0) return;
    if(!confirm('删除选中的 '+idxs.length+' 个节点?(点下方"保存节点"才会真正生效)')) return;
    const idxSet = new Set(idxs);
    nodeLines = nodeLines.filter((_,i)=>!idxSet.has(i));
    markDirty();
    renderNodeList();
  }
  function toggleDisableNode(i){
    nodeLines[i].disabled = !nodeLines[i].disabled;
    markDirty();
    renderNodeList(); // 内部会调用 settleGroups(),停用的自动沉到最后
  }
  function appendNodes(){
    const raw = document.getElementById('add-input').value;
    const lines = raw.split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean);
    const existing = new Set(nodeLines.map(n=>n.uri));
    const toAdd = [];
    let skipped = 0, invalid = 0;
    for(const l of lines){
      // 必须是认识的协议 URI,且不能是伪装成"自我节点"的行——那个位置只能由这里自动生成。
      if(!/^(vmess|vless|trojan|anytls|ss|ssr):\\/\\//i.test(l) || l.startsWith(MARKER_PREFIX)){ invalid++; continue; }
      if(existing.has(l)){ skipped++; continue; }
      toAdd.push(l); existing.add(l);
    }
    document.getElementById('add-input').value='';
    if(toAdd.length===0){
      document.getElementById('add-msg').textContent = '没有可添加的节点'+(skipped?(','+skipped+' 条重复'):'')+(invalid?(','+invalid+' 条格式无效已跳过'):'');
      return;
    }

    // 插到最前面(不是原来的追加到末尾),这样所有链接下一次拉取时这批新节点排最靠前。
    const newItems = toAdd.map(uri=>({ uri, disabled:false }));
    nodeLines = [...newItems, ...nodeLines];

    // 找到(或没有就视为不存在)现有的"自我节点",挪出来,刷新时间戳+加提示,重新放到末尾。
    const markerIdx = nodeLines.findIndex(n=>n.uri.startsWith(MARKER_PREFIX));
    if(markerIdx>=0) nodeLines.splice(markerIdx,1);
    const stamp = '更新于 ' + fmtStamp(new Date()) + ' updated from web';
    const markerUri = MARKER_PREFIX + '?encryption=none&security=none&type=tcp#' + encodeURIComponent(stamp);
    nodeLines.push({ uri: markerUri, disabled:false });

    // 超过总量上限(不含自我节点、不含已停用的)就从末尾砍掉多出来的,保持跟 Mac mini 那边同一个上限。
    const realEnabledIdxs = () => nodeLines
      .map((n,i)=>({n,i}))
      .filter(({n})=>!n.disabled && !n.uri.startsWith(MARKER_PREFIX))
      .map(({i})=>i);
    let dropped = 0;
    let idxs = realEnabledIdxs();
    while(idxs.length > POOL_CAP){
      nodeLines.splice(idxs[idxs.length-1], 1);
      dropped++;
      idxs = realEnabledIdxs();
    }

    document.getElementById('add-msg').textContent =
      toAdd.length+' 条已添加到最前面,自我节点已更新'
      +(dropped?(','+dropped+' 条从末尾移除(超出上限 '+POOL_CAP+')'):'')
      +(skipped?(','+skipped+' 条重复已跳过'):'')
      +(invalid?(','+invalid+' 条格式无效已跳过'):'');
    markDirty();
    renderNodeList();
  }
  function prepareSaveNodes(form){
    settleGroups();
    const joined = nodeLines.map(n=> n.disabled ? (OFF_PREFIX+n.uri) : n.uri).join('\\n');
    if(nodeLines.every(n=>n.disabled) || nodeLines.length===0){
      if(!confirm('保存后所有设备将拿不到任何可用节点(节点是空的,或全部被停用了)。确定要保存?')) return false;
    }
    // 存回 KV 时编码回 base64,跟 Mac mini 推送时的格式保持一致(base64 订阅链接直接依赖这个格式)
    document.getElementById('save-nodes-input').value = joined ? toB64(b64enc.encode(joined + '\\n')) : '';
    return true;
  }
  renderNodeList();
  </script>`;
}

// ========== 用户活跃度看板 ==========
import type { LogEntry } from "./kv.ts";
import type { UserStats } from "./db.ts";
import { ADMIN_PATH } from "./config.ts";

export function userDashboardPage(
  username: string,
  stats: UserStats | null,
  recent: LogEntry[],
  dbEnabled: boolean,
): string {
  // 近7天柱状(按天)
  let activity = "";
  if (stats) {
    const map = new Map(stats.days.map((d) => [d.day, d.n]));
    const today = new Date();
    const bars: string[] = [];
    let max = 1;
    const seq: Array<{ label: string; n: number }> = [];
    for (let i = 6; i >= 0; i--) {
      const dt = new Date(today.getTime() - i * 86400000);
      const label = `${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
      const n = map.get(label) ?? 0;
      if (n > max) max = n;
      seq.push({ label, n });
    }
    for (const s of seq) {
      const h = Math.round((s.n / max) * 80);
      bars.push(`<div style="display:flex;flex-direction:column;align-items:center;gap:4px;flex:1">
        <div style="font-size:11px;color:var(--muted)">${s.n}</div>
        <div style="width:60%;height:${h || 2}px;background:${s.n ? "var(--accent)" : "var(--bd2)"}"></div>
        <div style="font-size:11px;color:var(--muted)">${s.label}</div>
      </div>`);
    }
    activity = `<div style="display:flex;align-items:flex-end;gap:6px;height:120px;padding:12px;border:2px solid var(--bd)">${bars.join("")}</div>`;
  }

  // IP 表
  const ipRows = stats?.ips.map((r) =>
    `<tr><td class="url">${escapeHtml(r.ip)}</td><td>${r.n}</td><td style="color:var(--muted)">${escapeHtml(r.last)}</td></tr>`
  ).join("") ?? "";

  // 泄露风险粗判:不同 IP 数 + UA 种类
  let risk = "—";
  if (stats) {
    const ipCount = stats.ips.length;
    const uaCount = stats.uas.length;
    if (uaCount > 1 || ipCount > 8) risk = `<span style="color:var(--accent)">偏高</span>(${ipCount} 个IP / ${uaCount} 种客户端)`;
    else if (ipCount > 4) risk = `<span style="color:var(--warn)">中</span>(${ipCount} 个IP / ${uaCount} 种客户端)`;
    else risk = `<span style="color:var(--ok)">低</span>(${ipCount} 个IP / ${uaCount} 种客户端)`;
  }

  // 最近领取(来自 KV 缓冲)
  const recentRows = recent.map((r) => {
    const t = new Date(r.ts).toLocaleString("zh-CN");
    return `<tr><td style="color:var(--muted)">${escapeHtml(t)}</td><td class="url">${escapeHtml(r.ip)}</td><td class="url">${escapeHtml(r.ua)}</td></tr>`;
  }).join("");

  const dbNote = dbEnabled
    ? `<p class="sub">说明:这是"订阅领取"活跃度,不是翻墙使用量。下方统计基于已归档数据,最近不足50条领取以"最近领取"列表为准。IP 多不一定是泄露(家庭宽带IP会变),但出现陌生 client 类型或 IP 数异常多时需留意。</p>`
    : `<p class="sub" style="color:var(--accent)">未配置 DATABASE_URL,Neon 归档未启用,仅显示 KV 里最近的领取记录,无长期统计。</p>`;

  return `${HEAD}
  <div style="max-width:1120px;margin:24px auto 0">
  <p><a href="${ADMIN_PATH}" style="color:var(--accent);text-decoration:none;font-weight:600">← 返回设备列表</a></p>
  <h2>${escapeHtml(username)} · 领取活跃度</h2>
  ${dbNote}
  ${stats ? `<p class="sub">累计领取 ${stats.total} 次 · 泄露风险:${risk}</p>` : ""}

  ${stats ? `<h2>近 7 天领取</h2>${activity}` : ""}

  ${stats && stats.ips.length ? `<h2>IP 记录(近30天)</h2>
  <table><tr><th>IP</th><th>次数</th><th>最近</th></tr>${ipRows}</table>` : ""}

  ${stats && stats.uas.length ? `<h2>客户端类型(近30天)</h2>
  <ul>${stats.uas.map((u) => `<li class="url">${escapeHtml(u)}</li>`).join("")}</ul>
  ${stats.uas.length > 1 ? `<p class="sub" style="color:var(--accent)">⚠ 出现多于一种 client,可能这条链接被用在了不止一台设备/被转发。</p>` : ""}` : ""}

  <h2>最近领取(实时)</h2>
  ${recentRows ? `<table><tr><th>时间</th><th>IP</th><th>客户端 UA</th></tr>${recentRows}</table>` : `<p class="sub">暂无最近领取记录。</p>`}
  </div>`;
}
