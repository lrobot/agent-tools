// Proves the type abstraction reproduces the live providers.toml exactly.
// Every case below was read from the real file; if a type rule drifts, the
// derived base_url stops matching and this fails.
import { expect, test } from "bun:test";
import { deriveProvider, normalizeProviderTypes } from "./provider-types";

const TYPES = normalizeProviderTypes({
  version: 3,
  provider_types: {
    // base is the domain; Pi appends /chat/completions, /responses, /v1/messages
    openrouter: {
      chat: "{base}/v1",
      responses: "{base}/v1",
      anthropic: "{base}{anthropic_base}",
      models: "{base}/v1/models",
      supported_wires: ["anthropic", "chat", "responses"],
    },
    // tokenmov: /api/v3 for openai wires, /api/anthropic for anthropic
    tm: {
      chat: "{base}/api/v3",
      responses: "{base}/api/v3",
      anthropic: "{base}/api/anthropic",
      models: "{base}/api/v3/models",
      supported_wires: ["anthropic", "chat", "responses"],
    },
    // anthropic HTTP mirror: chat reuses the /anthropic base
    "anthropic-mirror": {
      anthropic: "{base}/anthropic",
      chat: "{base}/anthropic",
      models: "{base}/v1/models",
      supported_wires: ["anthropic", "chat"],
    },
    // Alibaba token plan: /apps/anthropic and compatible-mode discovery
    "anthropic-apps": {
      anthropic: "{base}/apps/anthropic",
      chat: "{base}/apps/anthropic",
      models: "{base}/compatible-mode/v1/models",
      supported_wires: ["anthropic", "chat"],
    },
  },
}).types;

/** Live value pairs taken from providers.toml, used as the contract. */
const LIVE: Array<{
  label: string;
  type: string;
  baseUrl: string;
  anthropicBase?: string;
  expect: { anthropic?: string; chat?: string; responses?: string; models?: string };
}> = [
  {
    label: "globalai",
    type: "openrouter",
    baseUrl: "https://globalai.vip",
    expect: { chat: "https://globalai.vip/v1", anthropic: "https://globalai.vip" },
  },
  {
    label: "cliproxyapi",
    type: "openrouter",
    baseUrl: "https://llm-proxy.jasm.top",
    expect: { chat: "https://llm-proxy.jasm.top/v1" },
  },
  {
    label: "cmcc",
    type: "openrouter",
    baseUrl: "https://vip.moma.cmecloud.cn",
    expect: { chat: "https://vip.moma.cmecloud.cn/v1" },
  },
  {
    label: "xiaomi",
    type: "openrouter",
    baseUrl: "https://api.xiaomimimo.com",
    expect: { chat: "https://api.xiaomimimo.com/v1" },
  },
  {
    label: "xmplan",
    type: "openrouter",
    baseUrl: "https://token-plan-cn.xiaomimimo.com",
    anthropicBase: "/anthropic",
    expect: {
      anthropic: "https://token-plan-cn.xiaomimimo.com/anthropic",
      chat: "https://token-plan-cn.xiaomimimo.com/v1",
      models: "https://token-plan-cn.xiaomimimo.com/v1/models",
    },
  },
  {
    label: "gzlangze",
    type: "tm",
    baseUrl: "https://token.gzlangze.cn",
    expect: {
      anthropic: "https://token.gzlangze.cn/api/anthropic",
      chat: "https://token.gzlangze.cn/api/v3",
      responses: "https://token.gzlangze.cn/api/v3",
      models: "https://token.gzlangze.cn/api/v3/models",
    },
  },
  {
    label: "wodelou",
    type: "tm",
    baseUrl: "https://token.wodelou.cn",
    expect: {
      anthropic: "https://token.wodelou.cn/api/anthropic",
      chat: "https://token.wodelou.cn/api/v3",
      responses: "https://token.wodelou.cn/api/v3",
      models: "https://token.wodelou.cn/api/v3/models",
    },
  },
  {
    label: "deepseek",
    type: "anthropic-mirror",
    baseUrl: "https://api.deepseek.com",
    expect: {
      anthropic: "https://api.deepseek.com/anthropic",
      chat: "https://api.deepseek.com/anthropic",
    },
  },
  {
    label: "kimi",
    type: "anthropic-mirror",
    baseUrl: "https://api.moonshot.cn",
    expect: {
      anthropic: "https://api.moonshot.cn/anthropic",
      chat: "https://api.moonshot.cn/anthropic",
    },
  },
  {
    label: "mmpg",
    type: "anthropic-mirror",
    baseUrl: "https://api.minimaxi.com",
    expect: {
      anthropic: "https://api.minimaxi.com/anthropic",
      chat: "https://api.minimaxi.com/anthropic",
    },
  },
  {
    label: "aliplan",
    type: "anthropic-apps",
    baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode",
    expect: {
      anthropic: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/apps/anthropic",
    },
  },
];

for (const current of LIVE) {
  test(`${current.label} derives the same endpoints as providers.toml`, () => {
    const type = TYPES[current.type];
    expect(type).toBeDefined();
    const derived = deriveProvider(type, {
      baseUrl: current.baseUrl,
      anthropicBase: current.anthropicBase,
    });
    for (const [wire, expected] of Object.entries(current.expect)) {
      if (wire === "models") {
        expect(derived.modelsUrl).toBe(expected);
      } else {
        const actual = derived.wires[wire as "anthropic" | "chat" | "responses"];
        expect(actual?.base_url).toBe(expected);
      }
    }
  });
}

test("anthropic_base defaults to empty so newapi keeps the bare domain", () => {
  const derived = deriveProvider(TYPES.openrouter, { baseUrl: "https://api.example.com/" });
  expect(derived.wires.anthropic?.base_url).toBe("https://api.example.com");
  expect(derived.wires.chat?.base_url).toBe("https://api.example.com/v1");
  // Trailing slash on base_url must not produce "//v1".
  expect(derived.wires.chat?.base_url).not.toContain("//v1");
});

test("a type only declares the wires it templates", () => {
  const derived = deriveProvider(TYPES["anthropic-mirror"], { baseUrl: "https://api.example.com" });
  expect(derived.supportedWires).toEqual(["anthropic", "chat"]);
  expect(derived.wires.responses).toBeUndefined();
});

test("unknown keys and unknown wires are rejected", () => {
  expect(() => normalizeProviderTypes({
    version: 3,
    provider_types: { t: { chat: "{base}", bogus: 1 } },
  })).toThrow(/unknown key "bogus"/);
  expect(() => normalizeProviderTypes({
    version: 3,
    provider_types: { t: { chat: "{base}", supported_wires: ["grpc"] } },
  })).toThrow(/unknown wire "grpc"/);
  expect(() => normalizeProviderTypes({
    version: 3,
    provider_types: { t: { chat: "{base}", supported_wires: ["responses"] } },
  })).toThrow(/responses has no template/);
});

test("empty base_url is rejected rather than silently producing bad URLs", () => {
  expect(() => deriveProvider(TYPES.openrouter, { baseUrl: "   " })).toThrow(/base_url must not be empty/);
});
