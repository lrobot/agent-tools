import { test, expect } from "bun:test";
import { writeFileSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { loadProviders, loadProvidersConfig, loadInstances, inferApi, isInstanceInProfile, compileModelExcludes, isModelExcluded, loadExcludeModels, isExactExcluded } from "./config";

test("loadProviders parses a providers yaml file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-ext-"));
  const file = path.join(dir, "providers.yaml");
  writeFileSync(
    file,
    "deepseek:\n  base_url: https://api.deepseek.com/anthropic\n  models:\n    deepseek-chat: deepseek-chat\n",
  );
  const providers = loadProviders(file);
  expect(providers.deepseek.base_url).toBe("https://api.deepseek.com/anthropic");
  expect(providers.deepseek.models).toEqual({ "deepseek-chat": "deepseek-chat" });
});

test("inferApi matches anthropic-style base urls", () => {
  expect(inferApi("https://api.deepseek.com/anthropic")).toBe("anthropic-messages");
  expect(inferApi("https://api.kimi.com/coding/")).toBe("anthropic-messages");
  expect(inferApi("https://api.minimaxi.com/anthropic")).toBe("anthropic-messages");
});

test("inferApi matches openai-style base urls", () => {
  expect(inferApi("https://openrouter.ai/api/v1")).toBe("openai-completions");
  expect(inferApi("https://ark.cn-beijing.volces.com/api/compatible")).toBe("openai-completions");
});

test("inferApi falls back to anthropic-messages", () => {
  expect(inferApi("https://llm-proxy.jasm.top")).toBe("anthropic-messages");
});

test("loadProviders parses max_context_ref when present", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-ext-"));
  const file = path.join(dir, "providers.yaml");
  writeFileSync(
    file,
    "globalai:\n  base_url: https://globalai.vip\n  max_context_ref: https://models.dev/api.json\n",
  );
  expect(loadProviders(file).globalai.max_context_ref).toBe("https://models.dev/api.json");
});

test("loadProviders leaves max_context_ref undefined when absent", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-ext-"));
  const file = path.join(dir, "providers.yaml");
  writeFileSync(file, "deepseek:\n  base_url: https://api.deepseek.com\n");
  expect(loadProviders(file).deepseek.max_context_ref).toBeUndefined();
});

test("loadInstances parses pi_profile array when present", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-ext-"));
  const file = path.join(dir, "instances.yaml");
  writeFileSync(
    file,
    'inst1:\n  pi_profile: ["default"]\n  provider_name: p1\n  secret_key_name: s1\n' +
    'inst2:\n  pi_profile: []\n  provider_name: p2\n  secret_key_name: s2\n',
  );
  const instances = loadInstances(file);
  expect(instances.inst1.pi_profile).toEqual(["default"]);
  expect(instances.inst2.pi_profile).toEqual([]);
});

test("isInstanceInProfile handles default, custom, empty and wildcard profiles", () => {
  expect(isInstanceInProfile({ provider_name: "p", secret_key_name: "s", pi_profile: ["default"] })).toBe(true);
  expect(isInstanceInProfile({ provider_name: "p", secret_key_name: "s", pi_profile: [] })).toBe(false);
  expect(isInstanceInProfile({ provider_name: "p", secret_key_name: "s" })).toBe(true);
  expect(isInstanceInProfile({ provider_name: "p", secret_key_name: "s", pi_profile: ["work"] }, "default")).toBe(false);
  expect(isInstanceInProfile({ provider_name: "p", secret_key_name: "s", pi_profile: ["work"] }, "work")).toBe(true);
  expect(isInstanceInProfile({ provider_name: "p", secret_key_name: "s", pi_profile: ["*"] }, "custom")).toBe(true);
});

test("loadInstances parses pi_models_exclude when present", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-ext-"));
  const file = path.join(dir, "instances.yaml");
  writeFileSync(
    file,
    'globalaijc:\n  pi_models_exclude: ["claude-.*","gemini-.*"]\n  provider_name: globalai\n  secret_key_name: globalaijc\n',
  );
  const instances = loadInstances(file);
  expect(instances.globalaijc.pi_models_exclude).toEqual(["claude-.*", "gemini-.*"]);
});

test("compileModelExcludes compiles valid patterns and collects invalid ones", () => {
  const { regexes, invalid } = compileModelExcludes(["claude-.*", "gemini-.*", "[unclosed"]);
  expect(regexes).toHaveLength(2);
  expect(invalid).toEqual(["[unclosed"]);
});

test("compileModelExcludes handles undefined and empty input", () => {
  expect(compileModelExcludes(undefined)).toEqual({ regexes: [], invalid: [] });
  expect(compileModelExcludes([])).toEqual({ regexes: [], invalid: [] });
});

test("isModelExcluded matches regexes against model ids", () => {
  const { regexes } = compileModelExcludes(["claude-.*", "gemini-.*", "kimi-.*", "glm-.*"]);
  expect(isModelExcluded("claude-sonnet-4-5", regexes)).toBe(true);
  expect(isModelExcluded("gemini-3-pro", regexes)).toBe(true);
  expect(isModelExcluded("glm-4.6", regexes)).toBe(true);
  expect(isModelExcluded("deepseek-chat", regexes)).toBe(false);
  expect(isModelExcluded("anything", [])).toBe(false);
});

test("loadExcludeModels parses exclude_models and tolerates a missing file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-ext-"));
  const file = path.join(dir, "config.yaml");
  writeFileSync(file, "exclude_models:\n  - gpt-5\n  - glm-4.6\n  - 42\n");
  // non-string entries are dropped, strings kept
  expect(loadExcludeModels(file)).toEqual(["gpt-5", "glm-4.6"]);
  expect(loadExcludeModels(path.join(dir, "missing.yaml"))).toEqual([]);
});

test("isExactExcluded matches exact ids and prefixed variants, not regex", () => {
  const entries = ["glm-4.6", "anthropic/deepseek/deepseek-v4.1-flash-1017[1m]"];
  expect(isExactExcluded("glm-4.6", entries)).toBe(true);
  expect(isExactExcluded("anthropic/deepseek/deepseek-v4.1-flash-1017[1m]", entries)).toBe(true);
  // id carries an extra prefix (e.g. dotc-registration/model id)
  expect(isExactExcluded("dotc-x/anthropic/deepseek/deepseek-v4.1-flash-1017[1m]", entries)).toBe(true);
  // entry carries a prefix the raw id lacks
  expect(isExactExcluded("deepseek/deepseek-v4.1-flash-1017[1m]", entries)).toBe(true);
  // exact semantics: no regex, no substring leaks
  expect(isExactExcluded("glm-5", entries)).toBe(false);
  expect(isExactExcluded("gpt-5-chat", ["gpt-5"])).toBe(false);
  expect(isExactExcluded("anything", [])).toBe(false);
});

// ── providers.yaml `defaults:` (see resolveProviderDefault in ts-lib/lib.ts) ─
test("loadProviders fills max_context_ref from top-level defaults", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-ext-"));
  const file = path.join(dir, "providers.yaml");
  writeFileSync(
    file,
    "defaults:\n  max_context_ref: https://models.dev/api.json\n" +
      "a:\n  base_url: https://a\n" +
      'b:\n  base_url: https://b\n  max_context_ref: ""\n' +
      "c:\n  base_url: https://c\n  max_context_ref: https://own\n",
  );
  const providers = loadProviders(file);
  expect(providers.a.max_context_ref).toBe("https://models.dev/api.json");
  // An empty string is a real value: it opts that provider out of the shared
  // catalog. A truthiness check here would silently re-inherit the default.
  expect(providers.b.max_context_ref).toBe("");
  expect(providers.c.max_context_ref).toBe("https://own");
});

test("loadProviders does not expose `defaults` as a provider", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-ext-"));
  const file = path.join(dir, "providers.yaml");
  writeFileSync(file, "defaults:\n  max_context_ref: https://x\nreal:\n  base_url: https://r\n");
  // Registering a provider named `defaults` would collide with the block
  // itself, so the key is reserved and stripped.
  expect(Object.keys(loadProviders(file))).toEqual(["real"]);
  expect(loadProvidersConfig(file).defaults).toEqual({ max_context_ref: "https://x" });
});

test("loadProviders leaves max_context_ref undefined when neither defaults nor the provider sets it", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-ext-"));
  const file = path.join(dir, "providers.yaml");
  writeFileSync(file, "a:\n  base_url: https://a\n");
  expect(loadProviders(file).a.max_context_ref).toBeUndefined();
});
