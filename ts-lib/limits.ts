// limits.ts: model context/output limit resolution with a human-owned alias table.
// See docs/design_model_limits_resolution.md for the ladder's rationale and the
// measurements behind each stage. Split out of lib.ts because it is a whole
// subsystem (parse + resolve) and both consumers - pi-exts/pi-yaml-providers and
// cld-ts/core.ts - import it from here so there is exactly one implementation.
//
// The shape of the problem: platforms rename models. `deepseek-v4-pro` is sold
// as `deepseek/deepseek-v4-pro`, `deepseek-v4-pro-0813` and `DeepSeek-V4-Pro`
// depending on the reseller, and a catalog lookup keyed on the exact string the
// platform chose misses on every respelling. Missing means falling back to a
// placeholder (128000), which for a 1M-window model makes the agent compact ~8x
// too early. So the ladder below tries the human table first (which can pin a
// value or a catalog entry), then the platform's own live report, then the
// catalog at increasing levels of forgiveness.
import { existsSync, readFileSync } from "fs";
import type { ContextRefCatalog, ContextRefRow } from "./lib";

// ── types ────────────────────────────────────────────────────────────────

export interface Limits {
  context?: number;
  output?: number;
}

// Which rung of the ladder produced the value. Carried out to the UI so a
// fuzzy hit is visible rather than silently trusted - see `fuzzy` below.
export type LimitsSource =
  | "override" // model_limits.yaml overrides - a human stated this exact number
  | "live" // the platform's own /models listing
  | "alias" // model_limits.yaml alias -> catalog entry
  | "catalog" // catalog, exact id
  | "rewritten" // catalog, after model_limits.yaml rewrite rules
  | "default" // provider default_limits - a floor for unknown ids, still a guess
  | "fallback"; // DEFAULT_CONTEXT_WINDOW / DEFAULT_MAX_TOKENS

export interface ResolvedLimits extends Limits {
  source: LimitsSource;
  // True when the id was not found verbatim and something more forgiving
  // matched. Overrides, live values and exact catalog hits are not fuzzy.
  fuzzy: boolean;
  // What actually matched, when it differs from the queried id (alias target or
  // rewritten spelling). Diagnostic only - never sent on the wire.
  matched?: string;
}

export interface RewriteRule {
  pattern: string;
  to: string;
}

// One provider's section (or the `global:` section) of model_limits.yaml.
export interface LimitsEntry {
  overrides?: Record<string, Limits>;
  alias?: Record<string, string>;
  rewrite?: RewriteRule[];
  defaultLimits?: Limits;
}

export interface ModelLimitsTable {
  global: LimitsEntry;
  byProvider: Record<string, LimitsEntry>;
  // compile failures, surfaced as a session warning rather than thrown - a bad
  // regex in the table must not take every provider down with it.
  warnings: string[];
}

export const DEFAULT_CONTEXT_WINDOW = 128000;
export const DEFAULT_MAX_TOKENS = 8192;

// ── yaml loading ─────────────────────────────────────────────────────────
// resolveModelLimitsYaml() lives in lib.ts because it needs the same
// realpath-over-symlink logic as resolveProvidersYaml.

function toLimits(v: any): Limits | undefined {
  if (!v || typeof v !== "object") return undefined;
  const context = toNonNegative(v.context);
  const output = toNonNegative(v.output);
  if (context === undefined && output === undefined) return undefined;
  return { context, output };
}

function toNonNegative(v: any): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  // context: 0 is meaningful - it marks a non-chat model (image/video/3d) so it
  // is recorded as "no window", not as "unknown window".
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

const KNOWN_KEYS = new Set(["overrides", "alias", "rewrite", "default_limits"]);

function parseEntry(raw: any, where: string, warnings: string[]): LimitsEntry {
  const entry: LimitsEntry = {};
  if (!raw || typeof raw !== "object") return entry;

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) warnings.push(`model_limits.yaml ${where}: unknown key "${key}" ignored`);
  }

  if (raw.overrides && typeof raw.overrides === "object") {
    const overrides: Record<string, Limits> = {};
    for (const [id, value] of Object.entries(raw.overrides as Record<string, any>)) {
      const limits = toLimits(value);
      if (limits) overrides[id] = limits;
      else warnings.push(`model_limits.yaml ${where}.overrides["${id}"]: no numeric context/output, ignored`);
    }
    entry.overrides = overrides;
  }

  if (raw.alias && typeof raw.alias === "object") {
    const alias: Record<string, string> = {};
    for (const [from, to] of Object.entries(raw.alias as Record<string, any>)) {
      if (typeof to === "string" && to.trim()) alias[from] = to.trim();
      else warnings.push(`model_limits.yaml ${where}.alias["${from}"]: target must be a non-empty string, ignored`);
    }
    entry.alias = alias;
  }

  if (Array.isArray(raw.rewrite)) {
    const rewrite: RewriteRule[] = [];
    for (const [i, rule] of (raw.rewrite as any[]).entries()) {
      const pattern = typeof rule === "string" ? rule : typeof rule?.pattern === "string" ? rule.pattern : "";
      const to = typeof rule === "string" ? "" : typeof rule?.to === "string" ? rule.to : "";
      if (!pattern) {
        warnings.push(`model_limits.yaml ${where}.rewrite[${i}]: missing pattern, ignored`);
        continue;
      }
      rewrite.push({ pattern, to });
    }
    entry.rewrite = rewrite;
  }

  if (raw.default_limits !== undefined) {
    const limits = toLimits(raw.default_limits);
    if (limits) entry.defaultLimits = limits;
    else warnings.push(`model_limits.yaml ${where}.default_limits: no numeric context/output, ignored`);
  }

  return entry;
}

export function parseModelLimitsTable(text: string, parse: (s: string) => any): ModelLimitsTable {
  const warnings: string[] = [];
  let data: any = {};
  try {
    data = parse(text) ?? {};
  } catch (e: any) {
    return {
      global: {},
      byProvider: {},
      warnings: [`model_limits.yaml: parse error: ${e?.message ?? String(e)} - using no overrides`],
    };
  }

  const table: ModelLimitsTable = { global: {}, byProvider: {}, warnings };
  if (typeof data !== "object" || data === null) return table;

  for (const [key, raw] of Object.entries(data as Record<string, any>)) {
    if (key === "global") table.global = parseEntry(raw, "global", warnings);
    else table.byProvider[key] = parseEntry(raw, key, warnings);
  }
  return table;
}

// Missing/unreadable file is the normal case (the table is optional): no
// warning, empty table, everything falls through to live + catalog.
export function loadModelLimitsTable(
  filePath: string,
  parse: (s: string) => any,
): ModelLimitsTable {
  if (!existsSync(filePath)) return { global: {}, byProvider: {}, warnings: [] };
  try {
    return parseModelLimitsTable(readFileSync(filePath, "utf8"), parse);
  } catch (e: any) {
    return { global: {}, byProvider: {}, warnings: [`model_limits.yaml: read error: ${e?.message ?? String(e)}`] };
  }
}

export function emptyModelLimitsTable(): ModelLimitsTable {
  return { global: {}, byProvider: {}, warnings: [] };
}

// ── rewrite rules ────────────────────────────────────────────────────────

export interface CompiledRewrite {
  regexes: Array<{ re: RegExp; to: string }>;
  invalid: string[];
}

export function compileRewrite(rules: RewriteRule[] | undefined): CompiledRewrite {
  const regexes: Array<{ re: RegExp; to: string }> = [];
  const invalid: string[] = [];
  for (const rule of rules ?? []) {
    try {
      regexes.push({ re: new RegExp(rule.pattern), to: rule.to });
    } catch {
      invalid.push(rule.pattern);
    }
  }
  return { regexes, invalid };
}

// Single-pass, non-recursive on purpose: an id that rewrites to something still
// unknown must not be rewritten again, or a loose rule can walk it into an
// unrelated model. Each rule is applied once, in table order.
export function rewriteId(id: string, compiled: CompiledRewrite): string {
  let cur = id;
  for (const { re, to } of compiled.regexes) cur = cur.replace(re, to);
  cur = cur.replace(/-+$/, "");
  return cur;
}

// ── catalog lookup ───────────────────────────────────────────────────────

function modeOf(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: number | undefined;
  let bestCount = -1;
  for (const [v, c] of counts) {
    // Tie -> smaller: overestimating a coding agent's window risks a real
    // context-length-exceeded error mid-task; underestimating only compacts a
    // bit early. Same rationale as lookupContextRef in lib.ts.
    if (c > bestCount || (c === bestCount && best !== undefined && v < best)) {
      best = v;
      bestCount = c;
    }
  }
  return best;
}

export interface CatalogQuery {
  catalog: ContextRefCatalog;
  // Restrict to one vendor subtree ("tencent-token-plan"). Unset = all vendors.
  vendor?: string;
}

function findRows(query: CatalogQuery, id: string): ContextRefRow[] {
  const rows = query.catalog.get(id) ?? [];
  return query.vendor ? rows.filter((r) => r.vendor === query.vendor) : rows;
}

// Collapses a set of vendor rows to one number per field: mode across them, tie
// toward the smaller value. No unanimity requirement - see fuzzyStage for why
// demanding one was measured to be counterproductive.
function limitFromRows(rows: ContextRefRow[]): Limits | undefined {
  if (rows.length === 0) return undefined;
  const context = modeOf(rows.map((r) => r.context).filter((v): v is number => v !== undefined));
  const output = modeOf(rows.map((r) => r.output).filter((v): v is number => v !== undefined));
  if (context === undefined && output === undefined) return undefined;
  return { context, output };
}

// ── the ladder ───────────────────────────────────────────────────────────

export interface ResolveOptions {
  table: ModelLimitsTable;
  provider: string;
  catalog?: ContextRefCatalog;
  // Vendor subtree to consult first ("tencent-token-plan"). Stage 3.
  catalogVendor?: string;
  // The platform's own live /models values, already parsed.
  live?: Limits;
  // When true the alias beats the live value instead of the other way round.
  preferAlias?: boolean;
  // V2 direct model rules. These are deliberately separate from the shared
  // provider table because two public aliases may refer to the same upstream
  // model while carrying different local presentation rules.
  directOverride?: Limits;
  catalogId?: string;
}

function mergeEntries(a: LimitsEntry, b: LimitsEntry): LimitsEntry {
  // Per-provider entries win over global ones on key conflict.
  return {
    overrides: { ...(a.overrides ?? {}), ...(b.overrides ?? {}) },
    alias: { ...(a.alias ?? {}), ...(b.alias ?? {}) },
    rewrite: [...(a.rewrite ?? []), ...(b.rewrite ?? [])],
    defaultLimits: b.defaultLimits ?? a.defaultLimits,
  };
}

export function resolveModelLimits(id: string, opts: ResolveOptions): ResolvedLimits {
  const entry = mergeEntries(opts.table.global, opts.table.byProvider[opts.provider] ?? {});
  const rules = compileRewrite(entry.rewrite);

  // ── stage 1: literal override. Beats everything, live included: a human
  // writing this line is answering exactly the case where the platform's own
  // number is wrong or absent.
  const override = entry.overrides?.[id];
  if (override) return { ...override, source: "override", fuzzy: false };

  // ── stage 2/3: live vs alias. Live is the platform's report for this very
  // key, so it wins over an alias by default - an alias is a lookup aid, not a
  // claim about what this endpoint serves. prefer_alias flips that per provider.
  const aliasHit = entry.alias?.[id];
  const aliasResolved = aliasHit ? resolveAlias(aliasHit, opts) : undefined;

  if (!opts.preferAlias) {
    const live = pickLive(opts.live, aliasResolved);
    if (live) {
      return {
        ...live.limits,
        source: live.fromLive ? "live" : "alias",
        fuzzy: false,
        matched: live.fromLive ? undefined : aliasResolved?.matched,
      };
    }
  } else {
    if (aliasResolved) {
      return { ...aliasResolved.limits, source: "alias", fuzzy: false, matched: aliasResolved.matched };
    }
    const live = pickLive(opts.live, undefined);
    if (live) return { ...live.limits, source: "live", fuzzy: false };
  }

  // ── stage 4: catalog, exact id. Vendor-pinned lookup first (the platform's
  // own subtree uses its own spelling), then all vendors with the mode.
  const exact = exactStage(id, opts);
  if (exact) return exact;

  // ── stage 5: rewrite rules, then alias + catalog again on the rewritten id.
  const rewritten = rewriteId(id, rules);
  if (rewritten !== id) {
    const aliasAfter = entry.alias?.[rewritten];
    if (aliasAfter) {
      const r = resolveAlias(aliasAfter, opts);
      if (r) return { ...r.limits, source: "rewritten", fuzzy: true, matched: r.matched };
    }
    const afterRewrite = fuzzyStage(rewritten, opts);
    if (afterRewrite) return afterRewrite;
  }

  // ── stage 6/7: provider default, then the global placeholder.
  // Both are guesses, so both stay fuzzy - only `overrides` claims a fact. The
  // provider default is a better-informed guess (someone chose it for this
  // platform) but it still was not stated for this id.
  if (entry.defaultLimits) {
    return {
      context: entry.defaultLimits.context ?? DEFAULT_CONTEXT_WINDOW,
      output: entry.defaultLimits.output ?? DEFAULT_MAX_TOKENS,
      source: "default",
      fuzzy: true,
    };
  }

  return {
    context: DEFAULT_CONTEXT_WINDOW,
    output: DEFAULT_MAX_TOKENS,
    source: "fallback",
    fuzzy: true,
  };
}

// Per-field merge: the live listing often publishes one of the two limits and
// not the other, so a partial live answer must not discard an alias value.
// Returns which of the two actually contributed, so the caller labels the
// result honestly - an alias-supplied number is not a "live" number.
function pickLive(
  live: Limits | undefined,
  alias: { limits: Limits } | undefined,
): { limits: Limits; fromLive: boolean } | undefined {
  const context = live?.context ?? alias?.limits.context;
  const output = live?.output ?? alias?.limits.output;
  if (context === undefined && output === undefined) return undefined;
  const fromLive = live?.context !== undefined || live?.output !== undefined;
  return { limits: { context, output }, fromLive };
}

function exactStage(id: string, opts: ResolveOptions): ResolvedLimits | undefined {
  if (!opts.catalog) return undefined;

  // Vendor-pinned first: a platform's own subtree is the closest thing to an
  // authoritative number for that platform.
  if (opts.catalogVendor) {
    const pinned = limitFromRows(findRows({ catalog: opts.catalog, vendor: opts.catalogVendor }, id));
    if (pinned) {
      return { ...pinned, source: "catalog", fuzzy: false, matched: id };
    }
  }

  // All vendors, mode across them. Cross-vendor spread is expected for an exact
  // id (one model resold by dozens of vendors), so mode-over-outliers is the
  // answer here rather than "ambiguous, give up" - that rule belongs to the
  // fuzzy stages below, where we have already taken a liberty with the string.
  const all = limitFromRows(findRows({ catalog: opts.catalog }, id));
  if (all) {
    return { ...all, source: "catalog", fuzzy: false, matched: id };
  }
  return undefined;
}

// Deliberately NOT stricter than exactStage, which is a reversal of this
// stage's first draft: requiring the catalog to be unanimous here abandoned 82
// real ids (every `vanchin/deepseek-v4.1-flash` -> `deepseek-v4.1-flash` case,
// where vendors differ by a few thousand tokens) to recover only 46. The
// tie-break-to-smaller rule exactStage already relies on is the safe answer to
// that kind of spread: under-estimating costs a little headroom, over-estimating
// risks a context-length-exceeded error mid-task. What this stage does add is
// honesty - the result is flagged fuzzy, so /modelcontext shows it.
function fuzzyStage(id: string, opts: ResolveOptions): ResolvedLimits | undefined {
  if (!opts.catalog) return undefined;

  if (opts.catalogVendor) {
    const pinned = limitFromRows(findRows({ catalog: opts.catalog, vendor: opts.catalogVendor }, id));
    if (pinned) {
      return { ...pinned, source: "rewritten", fuzzy: true, matched: id };
    }
  }

  const all = limitFromRows(findRows({ catalog: opts.catalog }, id));
  if (all) {
    return { ...all, source: "rewritten", fuzzy: true, matched: id };
  }
  return undefined;
}

function resolveAlias(
  target: string,
  opts: ResolveOptions,
): { limits: Limits; matched: string } | undefined {
  if (!opts.catalog) return undefined;
  const slash = target.indexOf("/");

  // A catalog id can itself contain a slash (models.dev's openrouter tree lists
  // "deepseek/deepseek-v4-pro"), so "first segment is a vendor" is not reliable
  // on its own. Try the interpretations in order and take the first that hits:
  //   1. "<vendor>/<id>" pin - only if that vendor has that id under it
  //   2. the whole string as an id - keeps slash-bearing catalog ids working
  //   3. the part after the first slash, across all vendors
  if (slash > 0) {
    const pinned = limitFromRows(
      findRows({ catalog: opts.catalog, vendor: target.slice(0, slash) }, target.slice(slash + 1)),
    );
    if (pinned) return { limits: pinned, matched: target };
  }

  const whole = limitFromRows(findRows({ catalog: opts.catalog }, target));
  if (whole) return { limits: whole, matched: target };

  if (slash > 0) {
    const bare = limitFromRows(findRows({ catalog: opts.catalog }, target.slice(slash + 1)));
    // An alias is an explicit human claim, so a disagreement across vendors
    // here is answered by the mode rather than abandoned - unlike the automatic
    // stages, where an ambiguous match falls through instead of guessing.
    if (bare) return { limits: bare, matched: target.slice(slash + 1) };
  }
  return undefined;
}

export interface ResolveAllResult {
  id: string;
  context: number;
  maxTokens: number;
  source: LimitsSource;
  fuzzy: boolean;
  matched?: string;
}

// Bulk form used by both consumers to build their model lists.
export function resolveAll(
  models: Array<{ id: string; contextWindow?: number; maxTokens?: number }>,
  opts: ResolveOptions,
): ResolveAllResult[] {
  return models.map((m) => {
    const r = resolveModelLimits(m.id, {
      ...opts,
      live: { context: m.contextWindow, output: m.maxTokens },
    });
    return {
      id: m.id,
      context: r.context ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: r.output ?? DEFAULT_MAX_TOKENS,
      source: r.source,
      fuzzy: r.fuzzy,
      matched: r.matched,
    };
  });
}

// ── v2 independent per-field resolution ─────────────────────────────────
// The legacy resolver above intentionally keeps its combined source/fuzzy
// contract for existing consumers. V2 uses this detailed form so a partial
// live response, override, or catalog row never prevents the other field from
// continuing through the complete ladder.

export interface ResolvedLimitField {
  value: number;
  source: LimitsSource;
  fuzzy: boolean;
  matched?: string;
}

export interface DetailedResolvedLimits {
  context: ResolvedLimitField;
  output: ResolvedLimitField;
}

type LimitField = "context" | "output";

function fieldResult(
  value: number,
  source: LimitsSource,
  fuzzy: boolean,
  matched?: string,
): ResolvedLimitField {
  return { value, source, fuzzy, matched };
}

function resolveAliasField(
  target: string,
  field: LimitField,
  opts: ResolveOptions,
): { value: number; matched: string } | undefined {
  const resolved = resolveAlias(target, opts);
  const value = resolved?.limits[field];
  return value === undefined || !resolved ? undefined : { value, matched: resolved.matched };
}

function resolveLimitField(
  id: string,
  field: LimitField,
  opts: ResolveOptions,
  entry: LimitsEntry,
  rules: CompiledRewrite,
): ResolvedLimitField {
  // 1. A direct v2 model rule wins over the legacy provider table; both are
  // human-stated exact-model overrides and are not fuzzy.
  const direct = opts.directOverride?.[field];
  if (direct !== undefined) return fieldResult(direct, "override", false);
  const override = entry.overrides?.[id]?.[field];
  if (override !== undefined) return fieldResult(override, "override", false);

  // 2/3. Live and explicitly selected catalog values are independent per
  // field. A live context does not suppress an alias/catalog output value.
  const aliasTarget = opts.catalogId ?? entry.alias?.[id];
  const alias = aliasTarget ? resolveAliasField(aliasTarget, field, opts) : undefined;
  const live = opts.live?.[field];
  const liveResult = live === undefined ? undefined : fieldResult(live, "live", false);
  const aliasResult = alias
    ? fieldResult(alias.value, "alias", false, alias.matched)
    : undefined;
  const early = opts.preferAlias
    ? [aliasResult, liveResult]
    : [liveResult, aliasResult];
  for (const result of early) if (result) return result;

  // 4. Exact upstream ID lookup. exactStage may have only one of the two
  // fields, so select the requested field and continue if it is absent.
  const exact = exactStage(id, opts);
  const exactValue = exact?.[field];
  if (exactValue !== undefined) {
    return fieldResult(exactValue, "catalog", false, exact?.matched);
  }

  // 5. Non-recursive rewrite, followed by alias and catalog lookup. A direct
  // catalogId applies to the original exact ID only and is not reapplied here.
  const rewritten = rewriteId(id, rules);
  if (rewritten !== id) {
    const rewrittenAliasTarget = entry.alias?.[rewritten];
    const rewrittenAlias = rewrittenAliasTarget
      ? resolveAliasField(rewrittenAliasTarget, field, opts)
      : undefined;
    if (rewrittenAlias) {
      return fieldResult(rewrittenAlias.value, "rewritten", true, rewrittenAlias.matched);
    }
    const fuzzy = fuzzyStage(rewritten, opts);
    const fuzzyValue = fuzzy?.[field];
    if (fuzzyValue !== undefined) {
      return fieldResult(fuzzyValue, "rewritten", true, fuzzy?.matched);
    }
  }

  // 6/7. Defaults are also field-specific. If the provider default omitted
  // this field, its source is the global fallback, not the provider default.
  const providerDefault = entry.defaultLimits?.[field];
  if (providerDefault !== undefined) return fieldResult(providerDefault, "default", true);
  return fieldResult(field === "context" ? DEFAULT_CONTEXT_WINDOW : DEFAULT_MAX_TOKENS, "fallback", true);
}

export function resolveModelLimitsDetailed(id: string, opts: ResolveOptions): DetailedResolvedLimits {
  const entry = mergeEntries(opts.table.global, opts.table.byProvider[opts.provider] ?? {});
  const rules = compileRewrite(entry.rewrite);
  return {
    context: resolveLimitField(id, "context", opts, entry, rules),
    output: resolveLimitField(id, "output", opts, entry, rules),
  };
}