// pool_filter.ts - P-006 URL filter rule engine (spec 5).
//
// Pure, deterministic helpers. Default-off: no active rules => no filtering.
// No GeoIP/latency logic. Intended wiring points later (P-008): publish/merge
// defensive filtering; callers should skip filtering when rules are inactive.

export interface UrlFilterRules {
  filterInclude?: readonly unknown[] | null;
  filterExclude?: readonly unknown[] | null;
}

export interface NormalizedUrlFilterRules {
  filterInclude: string[];
  filterExclude: string[];
}

/** Normalize rule list: keep string rules, trim, drop blanks, preserve order. */
export function normalizeFilterRules(rules: unknown): string[] {
  if (!Array.isArray(rules)) return [];
  const out: string[] = [];
  for (const r of rules) {
    if (typeof r !== "string") continue;
    const v = r.trim();
    if (!v) continue;
    out.push(v);
  }
  return out;
}

export function normalizeUrlFilterRules(rules?: UrlFilterRules | null): NormalizedUrlFilterRules {
  return {
    filterInclude: normalizeFilterRules(rules?.filterInclude),
    filterExclude: normalizeFilterRules(rules?.filterExclude),
  };
}

export function hasActiveUrlFilterRules(rules?: UrlFilterRules | null): boolean {
  const n = normalizeUrlFilterRules(rules);
  return n.filterInclude.length > 0 || n.filterExclude.length > 0;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Match one pattern against a full URI (case-insensitive).
 * - `*` wildcard matches zero or more chars.
 * - pattern without `*` is treated as plain substring (contains).
 */
export function matchUrlFilterPattern(uri: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p) return false;
  const u = (uri ?? "").toLowerCase();
  if (!p.includes("*")) return u.includes(p);
  const re = new RegExp("^" + p.split("*").map(escapeRegExp).join(".*") + "$");
  return re.test(u);
}

export function matchesAnyUrlFilterPattern(uri: string, patterns: readonly string[]): boolean {
  for (const p of patterns) {
    if (matchUrlFilterPattern(uri, p)) return true;
  }
  return false;
}

/**
 * Spec 5 decision:
 * included = (no include rules) OR (matches any include rule)
 * excluded = (has exclude rules) AND (matches any exclude rule)
 * keep when included && !excluded
 */
export function shouldKeepUriByUrlFilter(uri: string, rules?: UrlFilterRules | null): boolean {
  const n = normalizeUrlFilterRules(rules);
  // Default off / no-op when no rules configured.
  if (n.filterInclude.length === 0 && n.filterExclude.length === 0) return true;

  const included = n.filterInclude.length === 0 || matchesAnyUrlFilterPattern(uri, n.filterInclude);
  if (!included) return false;
  const excluded = n.filterExclude.length > 0 && matchesAnyUrlFilterPattern(uri, n.filterExclude);
  return !excluded;
}

export interface UrlFilterResult<T> {
  kept: T[];
  removed: T[];
  /** Number of input items evaluated (after caller-side URI extraction). */
  received: number;
  keptCount: number;
  removedCount: number;
  active: boolean;
  rules: NormalizedUrlFilterRules;
}

/**
 * Filter items by URL rules. Default off when rules are inactive.
 * `getUri` extracts the full URI string to match against.
 */
export function filterItemsByUrlRules<T>(
  items: readonly T[],
  rules: UrlFilterRules | null | undefined,
  getUri: (item: T) => string,
): UrlFilterResult<T> {
  const normalized = normalizeUrlFilterRules(rules);
  const active = normalized.filterInclude.length > 0 || normalized.filterExclude.length > 0;
  if (!active) {
    const kept = [...items];
    return {
      kept,
      removed: [],
      received: items.length,
      keptCount: kept.length,
      removedCount: 0,
      active: false,
      rules: normalized,
    };
  }

  const kept: T[] = [];
  const removed: T[] = [];
  for (const item of items) {
    const uri = getUri(item);
    if (shouldKeepUriByUrlFilter(uri, normalized)) kept.push(item);
    else removed.push(item);
  }
  return {
    kept,
    removed,
    received: items.length,
    keptCount: kept.length,
    removedCount: removed.length,
    active: true,
    rules: normalized,
  };
}

/** Convenience for plain URI string arrays. */
export function filterUrisByUrlRules(
  uris: readonly string[],
  rules?: UrlFilterRules | null,
): UrlFilterResult<string> {
  return filterItemsByUrlRules(uris, rules, (u) => u);
}
