import { test, expect } from "bun:test";
import { parse as parseYaml } from "yaml";
import { groupModelsByApi, providerRegistrationId, resolveBaseUrlV1, toModelConfigs } from "./index";
import { parseModelLimitsTable } from "../../ts-lib/limits";

const EMPTY_TABLE = { global: {}, byProvider: {}, warnings: [] };

test("providerRegistrationId uses the instance name; suffixes only when needed", () => {
  expect(providerRegistrationId("kimiqq", "anthropic-messages", 1)).toBe("kimiqq");
  expect(providerRegistrationId("kimitoken", "openai-completions", 1)).toBe("kimitoken");
  expect(providerRegistrationId("globalaijc", "anthropic-messages", 2)).toBe("globalaijc");
  expect(providerRegistrationId("globalaijc", "openai-completions", 2)).toBe("globalaijc-openai");
  // Reserved names keep the legacy prefixed id so they never shadow builtins.
  expect(providerRegistrationId("openai", "anthropic-messages", 1)).toBe("dotc-openai-anthropic-messages");
});

// base_url_v1 exists in providers.yaml but resolveBaseUrlV1 deliberately ignores
// it today (the fallback expression is commented out in index.ts) - some
// providers serve the anthropic path off a base that must not get "/v1"
// appended. Pinned as-is so a future change to that line is a visible decision
// rather than a quiet one.
test("resolveBaseUrlV1 returns base_url verbatim (base_url_v1 is intentionally unused)", () => {
  expect(resolveBaseUrlV1({ base_url: "https://api.example.com", base_url_v1: "https://api.example.com/v1" })).toBe(
    "https://api.example.com",
  );
  expect(resolveBaseUrlV1({ base_url: "https://api.example.com" })).toBe("https://api.example.com");
  expect(resolveBaseUrlV1({ base_url: "https://api.example.com/" })).toBe("https://api.example.com/");
});
test("groupModelsByApi sends gpt/codex models to openai-completions and others to anthropic-messages", () => {
  const groups = groupModelsByApi([
    { id: "gpt-5", name: "gpt-5" },
    { id: "codex-mini", name: "codex-mini" },
    { id: "claude-sonnet-4", name: "claude-sonnet-4" },
    { id: "deepseek-chat", name: "deepseek-chat" },
  ]);

  expect(groups.get("openai-completions")?.map((model) => model.id)).toEqual(["gpt-5", "codex-mini"]);
  expect(groups.get("anthropic-messages")?.map((model) => model.id)).toEqual([
    "claude-sonnet-4",
    "deepseek-chat",
  ]);
});

test("toModelConfigs: live values win, then max_context_ref, then placeholder defaults", () => {
  const table = parseModelLimitsTable(
    JSON.stringify({
      p: { alias: { "needs-ref": "catalog-needs-ref" } },
    }),
    JSON.parse,
  );
  const catalog = new Map([
    ["catalog-needs-ref", [{ vendor: "v", context: 1000000, output: 393216 }]],
  ]);
  const configs = toModelConfigs(
    [
      { id: "has-live", contextWindow: 200000, maxTokens: 8000 },
      { id: "needs-ref" },
      { id: "no-ref-no-live" },
    ],
    { table, provider: "p", catalog },
  );
  expect(configs.map((c) => ({ id: c.id, contextWindow: c.contextWindow, maxTokens: c.maxTokens }))).toEqual([
    { id: "has-live", contextWindow: 200000, maxTokens: 8000 },
    { id: "needs-ref", contextWindow: 1000000, maxTokens: 393216 },
    { id: "no-ref-no-live", contextWindow: 128000, maxTokens: 8192 },
  ]);
});

test("toModelConfigs marks a guessed window on the display name only, never on the id", () => {
  const table = parseModelLimitsTable(
    JSON.stringify({ p: { alias: { stated: "t" } } }),
    JSON.parse,
  );
  const catalog = new Map([["t", [{ vendor: "v", context: 1000, output: 10 }]]]);
  const configs = toModelConfigs([{ id: "stated" }, { id: "nobody-knows" }], { table, provider: "p", catalog });
  // The `~` says "no stage stated this number verbatim"; the wire id is clean.
  expect(configs[0].name).toBe("stated");
  expect(configs[0].id).toBe("stated");
  expect(configs[1].name).toBe("nobody-knows ~");
  expect(configs[1].id).toBe("nobody-knows");
});

test("toModelConfigs: with no limits opts at all, falls straight to placeholder defaults", () => {
  const configs = toModelConfigs([{ id: "x" }], { table: EMPTY_TABLE, provider: "p" } as any);
  expect(configs[0].contextWindow).toBe(128000);
  expect(configs[0].maxTokens).toBe(8192);
});
