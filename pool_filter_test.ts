import {
  filterItemsByUrlRules,
  filterUrisByUrlRules,
  hasActiveUrlFilterRules,
  matchUrlFilterPattern,
  normalizeFilterRules,
  normalizeUrlFilterRules,
  shouldKeepUriByUrlFilter,
  validatePoolFilterPatch,
} from "./pool_filter.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function eq(got: unknown, want: unknown, msg: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${msg}\n  want: ${JSON.stringify(want)}\n  got:  ${JSON.stringify(got)}`);
  }
}

Deno.test("normalizeFilterRules: trims, drops blanks/non-strings, preserves order", () => {
  eq(normalizeFilterRules(["  *example.com*  ", "", "   ", 123, null, "ss://*"]), ["*example.com*", "ss://*"], "normalize");
  eq(normalizeFilterRules(undefined), [], "undefined -> empty");
  eq(normalizeFilterRules("ss://*"), [], "non-array -> empty");
});

Deno.test("normalizeUrlFilterRules/hasActive: default off when no active rules", () => {
  eq(normalizeUrlFilterRules(undefined), { filterInclude: [], filterExclude: [] }, "undefined");
  eq(normalizeUrlFilterRules({ filterInclude: ["", "  "], filterExclude: [null as unknown as string] }), { filterInclude: [], filterExclude: [] }, "blank rules ignored");
  assert(!hasActiveUrlFilterRules(undefined), "undefined inactive");
  assert(!hasActiveUrlFilterRules({ filterInclude: [], filterExclude: [] }), "empty inactive");
  assert(!hasActiveUrlFilterRules({ filterInclude: ["  "] }), "blank inactive");
  assert(hasActiveUrlFilterRules({ filterExclude: ["ss://*"] }), "exclude active");
});

Deno.test("matchUrlFilterPattern: substring when no wildcard, case-insensitive, matches full URI", () => {
  assert(matchUrlFilterPattern("vless://a@example.com:443?x=1#Name", "EXAMPLE.COM"), "substring case-insensitive");
  assert(matchUrlFilterPattern("vless://a@example.com:443", "vless://"), "scheme substring");
  assert(!matchUrlFilterPattern("vless://a@example.com:443", "trojan://"), "non-match");
  assert(!matchUrlFilterPattern("vless://a@example.com:443", "   "), "blank pattern");
});

Deno.test("matchUrlFilterPattern: * wildcard zero+ chars", () => {
  assert(matchUrlFilterPattern("ss://abc@example.com:80#x", "ss://*"), "prefix wildcard");
  assert(matchUrlFilterPattern("vless://a@bad-host.example:443/path", "*bad-host.example*"), "contains wildcard");
  assert(matchUrlFilterPattern("vless://a@example.com:443", "*"), "star matches anything");
  assert(matchUrlFilterPattern("vless://a@example.com:443", "VLESS://*EXAMPLE.COM*"), "wildcard case-insensitive");
  assert(!matchUrlFilterPattern("vless://a@example.com:443", "ss://*"), "wildcard non-match");
  assert(matchUrlFilterPattern("https://example.com/a/b", "https://example.com/*/b"), "middle wildcard");
  assert(!matchUrlFilterPattern("https://example.com/a/b", "https://example.com/*/c"), "middle wildcard non-match");
});

Deno.test("shouldKeepUriByUrlFilter: default off when no rules", () => {
  const uri = "vless://uuid@host:443?type=ws#node";
  assert(shouldKeepUriByUrlFilter(uri, undefined), "undefined keeps");
  assert(shouldKeepUriByUrlFilter(uri, {}), "empty keeps");
  assert(shouldKeepUriByUrlFilter(uri, { filterInclude: [], filterExclude: [] }), "empty arrays keep");
  assert(shouldKeepUriByUrlFilter(uri, { filterInclude: ["", " "], filterExclude: [""] }), "blank rules keep");
});

Deno.test("shouldKeepUriByUrlFilter: exclude-only", () => {
  const rules = { filterExclude: ["ss://*"] };
  assert(!shouldKeepUriByUrlFilter("ss://abc@1.2.3.4:80#s", rules), "excluded by scheme");
  assert(shouldKeepUriByUrlFilter("vless://abc@1.2.3.4:443#v", rules), "other kept");
});

Deno.test("shouldKeepUriByUrlFilter: include-only", () => {
  const rules = { filterInclude: ["*example.com*"] };
  assert(shouldKeepUriByUrlFilter("vless://a@sub.example.com:443#ok", rules), "included");
  assert(!shouldKeepUriByUrlFilter("vless://a@other.net:443#no", rules), "not included");
});

Deno.test("shouldKeepUriByUrlFilter: include + exclude (exclude wins after include)", () => {
  const rules = { filterInclude: ["*example.com*"], filterExclude: ["*bad-host.example.com*"] };
  assert(shouldKeepUriByUrlFilter("vless://a@good.example.com:443#ok", rules), "included and not excluded");
  assert(!shouldKeepUriByUrlFilter("vless://a@bad-host.example.com:443#no", rules), "included but excluded");
  assert(!shouldKeepUriByUrlFilter("vless://a@other.net:443#no", rules), "not included");
});

Deno.test("filterUrisByUrlRules: returns kept/removed counts; no-op when inactive", () => {
  const uris = ["vless://a@ok.com:443#a", "ss://bad@x:80#b", "trojan://c@ok.com:443#c"];
  const inactive = filterUrisByUrlRules(uris, { filterInclude: [], filterExclude: [] });
  eq(inactive.kept, uris, "default off keeps all");
  eq(inactive.removed, [], "no removed");
  eq(inactive.active, false, "inactive");
  eq(inactive.received, 3, "received");

  const active = filterUrisByUrlRules(uris, { filterInclude: ["*ok.com*"], filterExclude: ["trojan://*"] });
  eq(active.kept, ["vless://a@ok.com:443#a"], "kept");
  eq(active.removed, ["ss://bad@x:80#b", "trojan://c@ok.com:443#c"], "removed");
  eq(active.keptCount, 1, "keptCount");
  eq(active.removedCount, 2, "removedCount");
  assert(active.active, "active");
});

Deno.test("filterItemsByUrlRules: generic extractor works", () => {
  const items = [{ uri: "ss://a#1", id: 1 }, { uri: "vless://b#2", id: 2 }];
  const r = filterItemsByUrlRules(items, { filterExclude: ["ss://*"] }, (x) => x.uri);
  eq(r.kept.map((x) => x.id), [2], "kept item");
  eq(r.removed.map((x) => x.id), [1], "removed item");
});

// ========== Issue #41: validatePoolFilterPatch ==========

Deno.test("validatePoolFilterPatch:只给一侧时另一侧不出现在 patch 里", () => {
  const v = validatePoolFilterPatch({ filterInclude: [" a ", "", "b"] });
  if (!v.ok) throw new Error(v.error);
  if (JSON.stringify(v.patch) !== JSON.stringify({ filterInclude: ["a", "b"] })) {
    throw new Error(`patch 不对: ${JSON.stringify(v.patch)}`);
  }
});

Deno.test("validatePoolFilterPatch:非字符串元素拒绝而不是静默丢掉", () => {
  const v = validatePoolFilterPatch({ filterExclude: ["a", 1] });
  if (v.ok) throw new Error("应拒绝");
});
