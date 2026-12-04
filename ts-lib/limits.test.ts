// Tests for the model-limits ladder (ts-lib/limits.ts). The alias direction is
// the easy thing to get backwards, so several cases exist only to pin it:
//   alias<SOURCE SPELLING> = <TARGET catalog id>
// i.e. the KEY is the id the platform reports, the VALUE is what the catalog
// knows. See the header of model_limits.example.yaml.
import { test, expect } from "bun:test";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  compileRewrite,
  loadModelLimitsTable,
  parseModelLimitsTable,
  resolveAll,
  resolveModelLimits,
  resolveModelLimitsDetailed,
  rewriteId,
  type ModelLimitsTable,
} from "./limits";
import type { ContextRefCatalog, ContextRefRow } from "./lib";

function catalogOf(entries: Record<string, ContextRefRow[]>): ContextRefCatalog {
  return new Map(Object.entries(entries));
}

// ts-lib stays dependency-free (cld compiles to a standalone binary), so these
// tests drive the table through JSON rather than a yaml parser - YAML is a
// superset of JSON, so it exercises the same parseEntry path. The real
// model_limits.example.yaml is validated with the actual `yaml` package in
// pi-exts/pi-yaml-providers/limits.test.ts, where that dependency lives.
function table(raw: Record<string, unknown>): ModelLimitsTable {
  return parseModelLimitsTable(JSON.stringify(raw), JSON.parse);
}

function resolve(id: string, opts: Partial<Parameters<typeof resolveModelLimits>[1]> = {}) {
  return resolveModelLimits(id, { table: { global: {}, byProvider: {}, warnings: [] }, provider: "p", ...opts });
}

// ── alias direction ──────────────────────────────────────────────────────

test("alias maps the platform's spelling (key) to the catalog's id (value)", () => {
  const t = table({
    p: { alias: { "deepseek-v4-pro-0813": "deepseek/deepseek-v4-pro" } },
  });
  const catalog = catalogOf({
    "deepseek/deepseek-v4-pro": [{ vendor: "deepseek", context: 1048576, output: 393216 }],
  });
  const r = resolve("deepseek-v4-pro-0813", { table: t, catalog });
  expect(r).toMatchObject({ context: 1048576, output: 393216, source: "alias", fuzzy: false });
  // The reverse direction must NOT be honoured: the catalog id is not an alias
  // for the platform spelling.
  expect(resolve("deepseek/deepseek-v4-pro", { table: t, catalog }).source).toBe("catalog");
});

test("alias target pins a vendor subtree with <vendor>/<id>", () => {
  const t = table({ p: { alias: { "glm-5": "zhipuai/glm-5" } } });
  const catalog = catalogOf({
    "glm-5": [
      { vendor: "reseller-a", context: 202752, output: 131072 },
      { vendor: "reseller-b", context: 202752, output: 131072 },
      { vendor: "zhipuai", context: 204800, output: 131072 },
    ],
  });
  // The cross-vendor mode is 202752; the pin overrides it with zhipuai's value.
  expect(resolve("glm-5", { table: t, catalog })).toMatchObject({ context: 204800, source: "alias" });
});

test("alias with a vendor prefix falls back to the bare id when that vendor is gone", () => {
  const t = table({ p: { alias: { m: "retired-vendor/m" } } });
  const catalog = catalogOf({ m: [{ vendor: "someone-else", context: 500000 }] });
  expect(resolve("m", { table: t, catalog })).toMatchObject({ context: 500000, source: "alias", matched: "m" });
});

test("alias to an id the catalog doesn't have falls through to the next stage", () => {
  const t = table({ p: { alias: { m: "nowhere/m" } } });
  const r = resolve("m", { table: t, catalog: catalogOf({}) });
  expect(r.source).toBe("fallback");
});

// ── ladder precedence ────────────────────────────────────────────────────

test("override beats live, live beats alias, alias beats catalog", () => {
  const t = table({
    p: {
      overrides: { m: { context: 111, output: 11 } },
      alias: { m: "target", "live-only": "target" },
    },
  });
  const catalog = catalogOf({
    m: [{ vendor: "v", context: 999, output: 99 }],
    target: [{ vendor: "v", context: 222, output: 22 }],
  });
  expect(resolve("m", { table: t, catalog, live: { context: 555, output: 55 } }).context).toBe(111);
  expect(resolve("live-only", { table: t, catalog, live: { context: 555, output: 55 } }).context).toBe(555);
  expect(resolve("live-only", { table: t, catalog }).context).toBe(222);
});

test("preferAlias flips alias above live for that provider", () => {
  const t = table({ p: { alias: { m: "target" } } });
  const catalog = catalogOf({ target: [{ vendor: "v", context: 222, output: 22 }] });
  const r = resolve("m", { table: t, catalog, live: { context: 555, output: 55 }, preferAlias: true });
  expect(r).toMatchObject({ context: 222, source: "alias" });
});

test("a live listing exposing only one limit keeps the alias value for the other", () => {
  const t = table({ p: { alias: { m: "target" } } });
  const catalog = catalogOf({ target: [{ vendor: "v", context: 222, output: 22 }] });
  const r = resolve("m", { table: t, catalog, live: { context: 555 } });
  expect(r).toMatchObject({ context: 555, output: 22, source: "live" });
});

test("provider default_limits replaces the global placeholder, and its missing field keeps the old default", () => {
  const t = table({ p: { default_limits: { context: 262144 } } });
  const r = resolve("unknown-model", { table: t, catalog: catalogOf({}) });
  // `default`, not `override`: someone chose this number, but not for THIS id,
  // so it stays flagged fuzzy and shows as a guess in /modelcontext.
  expect(r).toMatchObject({ context: 262144, output: DEFAULT_MAX_TOKENS, source: "default", fuzzy: true });
});

test("global: entries apply to every provider, per-provider wins on conflict", () => {
  const t = table({
    global: {
      alias: { shared: "target", clash: "target" },
      rewrite: [{ pattern: "\\[1m\\]$", to: "" }],
    },
    p: { alias: { clash: "other" } },
  });
  const catalog = catalogOf({
    target: [{ vendor: "v", context: 1000 }],
    other: [{ vendor: "v", context: 2000 }],
  });
  expect(resolve("shared", { table: t, catalog, provider: "anything" }).context).toBe(1000);
  expect(resolve("clash", { table: t, catalog, provider: "p" }).context).toBe(2000);
  // The global rewrite rule still applies to provider p.
  const rewritten = resolve("m[1m]", { table: t, catalog: catalogOf({ m: [{ vendor: "v", context: 7 }] }) });
  expect(rewritten).toMatchObject({ context: 7, source: "rewritten", fuzzy: true });
});

// ── rewrite rules ────────────────────────────────────────────────────────

test("rewrite is single-pass, in table order, and never recurses", () => {
  const compiled = compileRewrite([
    { pattern: "-a$", to: "" },
    { pattern: "-b$", to: "" },
  ]);
  // "-b" is stripped; "-a" is no longer trailing afterwards and the result is
  // NOT re-processed, so a loose rule cannot walk an id into another model.
  expect(rewriteId("x-a-b", compiled)).toBe("x-a");
  expect(rewriteId("x-a", compiled)).toBe("x");
});

test("a rewritten id is marked fuzzy, an exact catalog hit is not", () => {
  const t = table({ p: { rewrite: [{ pattern: "-thinking$", to: "" }] } });
  const catalog = catalogOf({
    m: [
      { vendor: "a", context: 100 },
      { vendor: "b", context: 100 },
    ],
  });
  expect(resolve("m", { table: t, catalog })).toMatchObject({ source: "catalog", fuzzy: false });
  expect(resolve("m-thinking", { table: t, catalog })).toMatchObject({
    source: "rewritten",
    fuzzy: true,
    matched: "m",
    context: 100,
  });
});

test("a rewritten match takes the cross-vendor mode rather than demanding unanimity", () => {
  const t = table({
    p: {
      rewrite: [{ pattern: "-x$", to: "" }],
      default_limits: { context: 4096, output: 512 },
    },
  });
  const catalog = catalogOf({
    m: [
      { vendor: "a", context: 100 },
      { vendor: "a2", context: 100 },
      { vendor: "b", context: 200 },
    ],
  });
  // Vendors disagree (100 vs 200) but 100 is the mode, and erring small is the
  // safe direction, so the value is used and flagged fuzzy instead of the whole
  // stage being abandoned. Abandoning cost 82 real ids to recover 46.
  expect(resolve("m-x", { table: t, catalog })).toMatchObject({
    context: 100,
    source: "rewritten",
    fuzzy: true,
    matched: "m",
  });
});

// ── malformed table ──────────────────────────────────────────────────────

test("unknown keys, bad alias targets and bad regexes warn without throwing", () => {
  const t = table({
    p: {
      typo_key: 1,
      overrides: { m: { context: "not-a-number" } },
      alias: { a: "" },
      rewrite: [{ pattern: "(", to: "" }],
    },
  });
  expect(t.warnings.some((w) => w.includes('unknown key "typo_key"'))).toBe(true);
  expect(t.warnings.some((w) => w.includes('overrides["m"]'))).toBe(true);
  expect(t.warnings.some((w) => w.includes('alias["a"]'))).toBe(true);
  expect(compileRewrite(t.byProvider.p.rewrite).invalid).toEqual(["("]);
  // A broken rule is dropped, the rest of the table still works.
  const catalog = catalogOf({ m: [{ vendor: "v", context: 1000 }] });
  expect(resolve("m", { table: t, catalog }).context).toBe(1000);
});

test("a missing model_limits.yaml is the normal case: empty table, no warning", () => {
  const t = loadModelLimitsTable("/definitely/not/here/model_limits.yaml", JSON.parse);
  expect(t).toEqual({ global: {}, byProvider: {}, warnings: [] });
});

test("unparseable yaml degrades to an empty table with one warning", () => {
  const t = parseModelLimitsTable("p: [unclosed", () => {
    throw new Error("bad indentation");
  });
  expect(t.warnings).toHaveLength(1);
  expect(t.warnings[0]).toContain("parse error");
});

// ── bulk form ────────────────────────────────────────────────────────────

test("resolveAll fills both limits for every model, defaulting the missing field", () => {
  const rows = resolveAll([{ id: "known", contextWindow: 200000 }, { id: "unknown" }], {
    table: { global: {}, byProvider: {}, warnings: [] },
    provider: "p",
  });
  expect(rows).toEqual([
    { id: "known", context: 200000, maxTokens: DEFAULT_MAX_TOKENS, source: "live", fuzzy: false, matched: undefined },
    {
      id: "unknown",
      context: DEFAULT_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MAX_TOKENS,
      source: "fallback",
      fuzzy: true,
      matched: undefined,
    },
  ]);
});

test("context: 0 in an override marks a non-chat model instead of being dropped", () => {
  const t = table({ p: { overrides: { "hy-3d-express": { context: 0, output: 0 } } } });
  expect(resolve("hy-3d-express", { table: t })).toMatchObject({ context: 0, output: 0, source: "override" });
});

// ── v2 detailed per-field resolution ─────────────────────────────────────

test("detailed resolution continues from live context to exact catalog output", () => {
  const catalog = catalogOf({ m: [{ vendor: "v", context: 999999, output: 22 }] });
  const r = resolveModelLimitsDetailed("m", {
    table: { global: {}, byProvider: {}, warnings: [] },
    provider: "p",
    catalog,
    live: { context: 555 },
  });
  expect(r.context).toEqual({ value: 555, source: "live", fuzzy: false, matched: undefined });
  expect(r.output).toEqual({ value: 22, source: "catalog", fuzzy: false, matched: "m" });
});

test("detailed direct overrides and catalog IDs fill different fields independently", () => {
  const catalog = catalogOf({ target: [{ vendor: "v", context: 111, output: 22 }] });
  const r = resolveModelLimitsDetailed("public-upstream", {
    table: { global: {}, byProvider: {}, warnings: [] },
    provider: "p",
    catalog,
    live: { context: 555 },
    directOverride: { context: 444 },
    catalogId: "target",
  });
  expect(r.context).toMatchObject({ value: 444, source: "override" });
  expect(r.output).toMatchObject({ value: 22, source: "alias", matched: "target" });
});

test("detailed provider defaults and global fallback have separate provenance", () => {
  const t = table({ p: { default_limits: { context: 262144 } } });
  const r = resolveModelLimitsDetailed("unknown", { table: t, provider: "p" });
  expect(r.context).toMatchObject({ value: 262144, source: "default", fuzzy: true });
  expect(r.output).toMatchObject({ value: DEFAULT_MAX_TOKENS, source: "fallback", fuzzy: true });
});

test("detailed preferAlias applies per field without discarding a live-only other field", () => {
  const t = table({ p: { alias: { m: "target" } } });
  const catalog = catalogOf({ target: [{ vendor: "v", context: 222 }] });
  const r = resolveModelLimitsDetailed("m", {
    table: t,
    provider: "p",
    catalog,
    live: { context: 555, output: 55 },
    preferAlias: true,
  });
  expect(r.context).toMatchObject({ value: 222, source: "alias" });
  expect(r.output).toMatchObject({ value: 55, source: "live" });
});