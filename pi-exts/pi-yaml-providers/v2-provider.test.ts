import { expect, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { buildV2ProviderConfig, expandV2Model, matchesSimpleGlob, v2ProviderRegistrationId } from "./v2-provider";
import { normalizeV2Instances, normalizeV2Providers } from "./v2-config";

function cacheDir() {
  return mkdtempSync(path.join(tmpdir(), "pi-v2-provider-"));
}

function secretCounter() {
  let calls = 0;
  return {
    get calls() { return calls; },
    getSecretFn: (_name: string) => {
      calls++;
      return { ok: true as const, value: "test-secret" };
    },
  };
}

test("multi-wire registration keeps stable IDs, derives endpoints, and separates model aliases", async () => {
  const providers = normalizeV2Providers({
    version: 2,
    providers: {
      example: {
        super_base_url: "https://api.example.com",
        catalog_url: "",
        models: {
          fast: {
            upstream: "vendor/gpt",
            wires: ["chat", "responses"],
            context_window: 400000,
            max_output_tokens: 128000,
          },
          "claude-sonnet": { wires: ["anthropic"] },
        },
      },
    },
  }).providers;
  const inst = normalizeV2Instances({
    version: 2,
    instances: {
      work: {
        provider_name: "example",
        secret_key_name: "secret",
        wires: ["anthropic", "chat", "responses"],
      },
    },
  }, providers).instances.work;
  const secret = secretCounter();
  const result = await buildV2ProviderConfig("work", inst, providers.example, {
    cacheDir: cacheDir(),
    force: true,
    getSecretFn: secret.getSecretFn,
    fetchFn: async () => ({
      ok: true,
      ids: ["vendor/gpt", "claude-sonnet", "other-model"],
      models: [
        { id: "vendor/gpt", contextWindow: 999, maxTokens: 99 },
        { id: "claude-sonnet", contextWindow: 200000, maxTokens: 16000 },
        { id: "other-model", contextWindow: 128000, maxTokens: 8192 },
      ],
      source: "openai",
      url: "https://api.example.com/v1/models",
    }),
  });

  expect(secret.calls).toBe(1);
  expect(result.registrations?.map((registration) => registration.id)).toEqual([
    "work-anthropic",
    "work-openai",
    "work-responses",
  ]);
  const [anthropic, chat, responses] = result.registrations ?? [];
  expect(anthropic.config).toMatchObject({
    baseUrl: "https://api.example.com",
    api: "anthropic-messages",
    authHeader: false,
  });
  expect(chat.config).toMatchObject({
    baseUrl: "https://api.example.com/v1",
    api: "openai-completions",
    authHeader: true,
  });
  expect(responses.config).toMatchObject({ api: "openai-responses" });
  expect((anthropic.config.models as any[]).map((model) => model.id)).toEqual(["claude-sonnet", "other-model"]);
  expect((chat.config.models as any[]).map((model) => model.id)).toEqual(["fast", "other-model"]);
  expect((responses.config.models as any[]).map((model) => model.id)).toEqual(["fast", "other-model"]);
  expect(anthropic.config.streamSimple).toBeUndefined();
  expect(chat.config.streamSimple).toBeFunction();
  expect(responses.config.streamSimple).toBeFunction();

  const fast = result.resolved?.find((row) => row.id === "fast");
  expect(fast).toMatchObject({
    upstream: "vendor/gpt",
    context: 400000,
    maxTokens: 128000,
    wires: ["chat", "responses"],
  });
  expect(fast?.details.context.source).toBe("override");
  expect(result.catalog?.find((row) => row.id === "fast")).toMatchObject({
    visible: true,
    reason: "registered",
    discovery: "live",
  });
});

test("visibility rules explain include, exclude, provider hiding, and no enabled wire", async () => {
  const providers = normalizeV2Providers({
    version: 2,
    providers: {
      example: {
        super_base_url: "https://api.example.com",
        catalog_url: "",
        models: {
          fast: { upstream: "vendor/gpt", wires: ["chat"] },
          hidden: { visible: false },
          "responses-only": { wires: ["responses"] },
        },
      },
    },
  }).providers;
  const inst = normalizeV2Instances({
    version: 2,
    instances: {
      work: {
        provider_name: "example",
        secret_key_name: "secret",
        wires: ["chat"],
        models: { include: ["fast", "claude-*", "hidden", "responses-only"], exclude: ["*-old"] },
      },
    },
  }, providers).instances.work;
  const result = await buildV2ProviderConfig("work", inst, providers.example, {
    cacheDir: cacheDir(),
    force: true,
    getSecretFn: () => ({ ok: true, value: "test-secret" }),
    fetchFn: async () => ({
      ok: true,
      ids: ["vendor/gpt", "claude-old", "claude-new", "hidden", "responses-only", "not-included"],
      models: [
        { id: "vendor/gpt" },
        { id: "claude-old" },
        { id: "claude-new" },
        { id: "hidden" },
        { id: "responses-only" },
        { id: "not-included" },
      ],
      source: "openai",
      url: "https://api.example.com/v1/models",
    }),
  });
  const reasons = Object.fromEntries(result.catalog?.map((row) => [row.id, row.reason]));
  expect(reasons).toMatchObject({
    fast: "registered",
    "claude-old": "excluded:*-old",
    "claude-new": "registered",
    hidden: "provider-visible-false",
    "responses-only": "no-enabled-wire",
    "not-included": "not-included",
  });
  expect((result.registrations?.[0].config.models as any[]).map((model) => model.id)).toEqual(["fast", "claude-new"]);
});

test("static fallback applies the same aliases and reports its discovery source", async () => {
  const providers = normalizeV2Providers({
    version: 2,
    providers: {
      example: {
        super_base_url: "https://api.example.com",
        catalog_url: "",
        models: { fast: { upstream: "vendor/gpt", wires: ["chat"] } },
      },
    },
  }).providers;
  const inst = normalizeV2Instances({
    version: 2,
    instances: {
      work: { provider_name: "example", secret_key_name: "secret", wires: ["chat"] },
    },
  }, providers).instances.work;
  const result = await buildV2ProviderConfig("work", inst, providers.example, {
    cacheDir: cacheDir(),
    force: true,
    getSecretFn: () => ({ ok: true, value: "test-secret" }),
    fetchFn: async () => ({ ok: false, error: "offline-fixture", url: "https://api.example.com/v1/models" }),
  });
  expect(result.warning).toMatch(/offline-fixture/);
  expect(result.catalog).toEqual([
    expect.objectContaining({ id: "fast", upstream: "vendor/gpt", visible: true, discovery: "static" }),
  ]);
  expect((result.registrations?.[0].config.models as any[])[0].id).toBe("fast");
});

test("public ID collisions are hidden with a warning rather than silently remapped", async () => {
  const providers = normalizeV2Providers({
    version: 2,
    providers: {
      example: {
        super_base_url: "https://api.example.com",
        catalog_url: "",
        models: { collision: { upstream: "vendor/a", wires: ["chat"] } },
      },
    },
  }).providers;
  const inst = normalizeV2Instances({
    version: 2,
    instances: {
      work: { provider_name: "example", secret_key_name: "secret", wires: ["chat"] },
    },
  }, providers).instances.work;
  const result = await buildV2ProviderConfig("work", inst, providers.example, {
    cacheDir: cacheDir(),
    force: true,
    getSecretFn: () => ({ ok: true, value: "test-secret" }),
    fetchFn: async () => ({
      ok: true,
      ids: ["vendor/a", "collision"],
      models: [{ id: "vendor/a" }, { id: "collision" }],
      source: "openai",
      url: "https://api.example.com/v1/models",
    }),
  });
  expect(result.warning).toMatch(/public model id collision/);
  expect(result.catalog?.find((row) => row.upstream === "collision")).toMatchObject({
    visible: false,
    reason: "public-id-collision:vendor/a",
  });
  expect((result.registrations?.[0].config.models as any[]).map((model) => model.id)).toEqual(["collision"]);
});

test("alias expansion can optionally expose the upstream ID too", () => {
  const expanded = expandV2Model(
    { id: "official" },
    [{
      publicId: "fast",
      upstream: "official",
      name: "fast",
      visible: true,
      expose_upstream: true,
    }],
  );
  expect(expanded.map((candidate) => candidate.rule.publicId)).toEqual(["fast", "official"]);
});

test("provider-level models.exclude hides matching models from every enabled wire", async () => {
  const providers = normalizeV2Providers({
    version: 2,
    providers: {
      example: {
        super_base_url: "https://api.example.com",
        catalog_url: "",
        wire_selection: "inherit",
        models: { exclude: ["cosyvoice-*", "omnihuman-*"] },
      },
    },
  }).providers;
  const inst = normalizeV2Instances({
    version: 2,
    instances: {
      work: {
        provider_name: "example",
        secret_key_name: "secret",
        wires: ["anthropic", "chat", "responses"],
      },
    },
  }, providers).instances.work;
  const result = await buildV2ProviderConfig("work", inst, providers.example, {
    cacheDir: cacheDir(),
    force: true,
    getSecretFn: () => ({ ok: true, value: "test-secret" }),
    fetchFn: async () => ({
      ok: true,
      ids: ["text-model", "cosyvoice-v3", "omnihuman-1.5"],
      models: [{ id: "text-model" }, { id: "cosyvoice-v3" }, { id: "omnihuman-1.5" }],
      source: "openai",
      url: "https://api.example.com/v1/models",
    }),
  });
  expect(result.catalog?.filter((row) => !row.visible).map((row) => row.reason)).toEqual([
    "provider-excluded:cosyvoice-*",
    "provider-excluded:omnihuman-*",
  ]);
  for (const registration of result.registrations ?? []) {
    expect((registration.config.models as any[]).map((model) => model.id)).toEqual(["text-model"]);
  }
  expect(result.registrations?.map((registration) => registration.id)).toEqual([
    "work-anthropic",
    "work-openai",
    "work-responses",
  ]);
});

test("legacy-model-name selection partitions v2 models without per-model entries", async () => {
  const providers = normalizeV2Providers({
    version: 2,
    providers: {
      example: {
        super_base_url: "https://api.example.com",
        catalog_url: "",
        wire_selection: "legacy-model-name",
      },
    },
  }).providers;
  const inst = normalizeV2Instances({
    version: 2,
    instances: {
      work: {
        provider_name: "example",
        secret_key_name: "secret",
        wires: ["anthropic", "chat"],
        primary_wire: "anthropic",
      },
    },
  }, providers).instances.work;
  const result = await buildV2ProviderConfig("work", inst, providers.example, {
    cacheDir: cacheDir(),
    force: true,
    getSecretFn: () => ({ ok: true, value: "test-secret" }),
    fetchFn: async () => ({
      ok: true,
      ids: ["gpt-5", "codex-mini", "claude-sonnet", "deepseek-chat"],
      models: [
        { id: "gpt-5", contextWindow: 400000, maxTokens: 128000 },
        { id: "codex-mini", contextWindow: 400000, maxTokens: 128000 },
        { id: "claude-sonnet", contextWindow: 200000, maxTokens: 16000 },
        { id: "deepseek-chat", contextWindow: 128000, maxTokens: 8192 },
      ],
      source: "openai",
      url: "https://api.example.com/v1/models",
    }),
  });
  expect(result.registrations?.map((registration) => registration.id)).toEqual(["work", "work-openai"]);
  expect((result.registrations?.[0].config.models as any[]).map((model) => model.id)).toEqual([
    "claude-sonnet",
    "deepseek-chat",
  ]);
  expect((result.registrations?.[1].config.models as any[]).map((model) => model.id)).toEqual([
    "gpt-5",
    "codex-mini",
  ]);
});

test("simple globs treat regex punctuation literally and star crosses ID prefixes", () => {
  expect(matchesSimpleGlob("claude-*", "anthropic/claude-sonnet")).toBe(false);
  expect(matchesSimpleGlob("*claude-*", "anthropic/claude-sonnet")).toBe(true);
  expect(matchesSimpleGlob("model[1m]", "model[1m]")).toBe(true);
  expect(matchesSimpleGlob("model[1m]", "model1")).toBe(false);
});

test("v2 registration IDs suffix every wire when primary is omitted", () => {
  expect(v2ProviderRegistrationId("work", "anthropic", undefined)).toBe("work-anthropic");
  expect(v2ProviderRegistrationId("work", "chat", undefined)).toBe("work-openai");
  expect(v2ProviderRegistrationId("work", "responses", undefined)).toBe("work-responses");
});

test("v2 registration IDs keep primary stable and protect reserved names", () => {
  expect(v2ProviderRegistrationId("work", "anthropic", "anthropic")).toBe("work");
  expect(v2ProviderRegistrationId("work", "chat", "anthropic")).toBe("work-openai");
  expect(v2ProviderRegistrationId("work", "responses", "anthropic")).toBe("work-responses");
  expect(v2ProviderRegistrationId("openai", "chat", "chat", true)).toBe("dotc-openai-chat");
});
