// Validates the shipped model_limits.example.yaml with the real `yaml` package
// (ts-lib's own tests drive the parser through JSON to stay dependency-free).
// The example is documentation that people copy, so a typo in it is a bug:
// these cases fail if the file stops parsing, if a key it uses is not one the
// loader knows, or if the alias direction in it is reversed.
import { test, expect } from "bun:test";
import { existsSync, readFileSync } from "fs";
import path from "path";
import { parse as parseYaml } from "yaml";
import {
  compileRewrite,
  loadModelLimitsTable,
  parseModelLimitsTable,
  resolveModelLimits,
  rewriteId,
} from "../../ts-lib/limits";
import { loadV2Providers } from "./v2-config";
import type { ContextRefCatalog } from "../../ts-lib/lib";

const EXAMPLE = path.join(import.meta.dir, "model_limits.example.yaml");

function exampleTable() {
  return loadModelLimitsTable(EXAMPLE, parseYaml);
}

test("the shipped example parses with no warnings", () => {
  const t = exampleTable();
  expect(t.warnings).toEqual([]);
  expect(Object.keys(t.byProvider).length).toBeGreaterThan(0);
  // The global section is where the cross-platform rewrite defaults live.
  expect(t.global.rewrite?.length).toBeGreaterThan(0);
});

test("every provider key in the example exists in the live provider config", () => {
  const t = exampleTable();
  const tomlPath = path.join(import.meta.dir, "providers.toml");
  const yamlPath = path.join(import.meta.dir, "providers.yaml");
  const providerNames = existsSync(tomlPath)
    ? Object.keys(loadV2Providers(tomlPath).providers)
    : Object.keys(parseYaml(readFileSync(yamlPath, "utf8")) ?? {});
  const unknown = Object.keys(t.byProvider).filter((provider) => !providerNames.includes(provider));
  // A typo'd provider name would silently do nothing at runtime, so it is
  // caught here instead.
  expect(unknown).toEqual([]);
});

test("every alias target in the example resolves against a models.dev-shaped catalog", () => {
  const t = exampleTable();
  // Minimal catalog covering the ids the example points at, in the shape
  // parseContextRefCatalog produces.
  const catalog: ContextRefCatalog = new Map([
    ["glm-5.3-flashx", [{ vendor: "zhipuai", context: 1000000, output: 131072 }]],
    ["deepseek/deepseek-v4.1-flash", [{ vendor: "deepseek", context: 1000000, output: 384000 }]],
    ["deepseek/deepseek-v4-pro", [{ vendor: "deepseek", context: 1048576, output: 393216 }]],
    ["MiniMax-M2.1", [{ vendor: "minimax", context: 1000000, output: 131072 }]],
  ]);

  // alias KEY = the platform's spelling (source), VALUE = catalog id (target).
  // Read `tencent.deepseek-v4-pro-202606` back through the ladder and confirm it
  // produced DeepSeek's numbers, which are also the ones `overrides` pins - so
  // this asserts the direction the example documents.
  const tencent = resolveModelLimits("deepseek-v4-pro-202606", {
    table: t,
    provider: "tencent",
    catalog,
  });
  expect(tencent).toMatchObject({ context: 1048576, output: 393216 });

  const aliyuncs = resolveModelLimits("vanchin/deepseek-v4.1-flash", {
    table: t,
    provider: "aliyuncs",
    catalog,
  });
  expect(aliyuncs).toMatchObject({ context: 1000000, source: "alias", fuzzy: false });

  const mmpg = resolveModelLimits("MiniMax-M2.1-highspeed", { table: t, provider: "mmpg", catalog });
  expect(mmpg).toMatchObject({ context: 1000000, source: "alias" });
});

test("the example's global rewrite defaults clean up the decorations they claim to", () => {
  const rules = compileRewrite(exampleTable().global.rewrite);
  expect(rules.invalid).toEqual([]);
  const cases: Array<[string, string]> = [
    ["deepseek-v4.1-flash-1017[1m]", "deepseek-v4.1-flash-1017"],
    ["deepseek-v4-flash:free", "deepseek-v4-flash"],
    ["claude-haiku-5.5:batch", "claude-haiku-5.5"],
    ["gpt-5-2025-08-07", "gpt-5"],
    ["claude-opus-4-6-thinking", "claude-opus-4-6"],
    ["claude-opus-4-6-c", "claude-opus-4-6"],
    ["ZHIPU/GLM-5.3", "GLM-5.3"],
  ];
  for (const [input, want] of cases) expect(rewriteId(input, rules)).toBe(want);

  // A bare 4-digit MMDD suffix (deepseek-v4-pro-0813) is deliberately NOT
  // stripped: 4 digits are indistinguishable from a real version marker, and
  // the rule would rewrite gpt-3.5-turbo-16k-0613 into gpt-3.5-turbo-16k, which
  // is a different model. Those ids need an explicit alias or override.
  expect(rewriteId("deepseek-v4-pro-0813", rules)).toBe("deepseek-v4-pro-0813");
});

test("the example's overrides and default_limits take effect", () => {
  const t = exampleTable();
  const marked = resolveModelLimits("hy-3d-express", { table: t, provider: "tencent" });
  expect(marked).toMatchObject({ context: 0, output: 0, source: "override" });

  const fallback = resolveModelLimits("some-unknown-tencent-model", {
    table: t,
    provider: "tencent",
  });
  // `default`, not `override`: the number was chosen for the platform, not for
  // this id, so it stays flagged as a guess.
  expect(fallback).toMatchObject({ context: 262144, output: 65536, source: "default", fuzzy: true });
});

test("a table copied from the example but with the alias reversed does NOT resolve", () => {
  // Guards the documentation claim: `catalog-id: platform-id` is the wrong way
  // round and must not work by accident.
  const reversed = parseModelLimitsTable(
    `p:\n  alias:\n    deepseek/deepseek-v4-pro: deepseek-v4-pro-202606\n`,
    parseYaml,
  );
  const catalog: ContextRefCatalog = new Map([
    ["deepseek/deepseek-v4-pro", [{ vendor: "deepseek", context: 1048576, output: 393216 }]],
  ]);
  // The platform's spelling has no entry in the reversed table, so it falls to
  // the placeholder rather than finding the catalog value through the wrong key.
  expect(resolveModelLimits("deepseek-v4-pro-202606", { table: reversed, provider: "p", catalog })).toMatchObject({
    source: "fallback",
  });
});