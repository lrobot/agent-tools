import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import {
  DEFAULT_CATALOG_URL,
  loadV2Instances,
  loadV2Providers,
  normalizeV2Instances,
  normalizeV2Providers,
} from "./v2-config";

test("minimal v2 provider derives conventional URLs, auth, catalog, and model defaults", () => {
  const doc = normalizeV2Providers({
    version: 2,
    providers: {
      example: {
        super_base_url: "https://api.example.com/",
        models: {
          short: "official-id",
          fast: { upstream: "vendor/gpt", wires: ["chat", "responses"] },
        },
      },
    },
  });
  const provider = doc.providers.example;
  expect(provider).toMatchObject({
    name: "example",
    super_base_url: "https://api.example.com",
    models_url: "https://api.example.com/v1/models",
    supported_wires: ["anthropic", "chat", "responses"],
    catalog_url: DEFAULT_CATALOG_URL,
    prefer_catalog_id: false,
    wire_selection: "inherit",
    wires: {
      anthropic: { base_url: "https://api.example.com", auth: "x-api-key" },
      chat: { base_url: "https://api.example.com/v1", auth: "bearer" },
      responses: { base_url: "https://api.example.com/v1", auth: "bearer" },
    },
  });
  expect(provider.models).toEqual([
    {
      publicId: "short",
      upstream: "official-id",
      name: "short",
      wires: undefined,
      catalog_id: undefined,
      context_window: undefined,
      max_output_tokens: undefined,
      reasoning: undefined,
      image_input: undefined,
      visible: true,
      expose_upstream: false,
    },
    expect.objectContaining({
      publicId: "fast",
      upstream: "vendor/gpt",
      name: "fast",
      wires: ["chat", "responses"],
      visible: true,
      expose_upstream: false,
    }),
  ]);
});

test("explicit endpoint overrides change only their own fields", () => {
  const provider = normalizeV2Providers({
    version: 2,
    defaults: { catalog_url: "https://catalog.example/api.json" },
    providers: {
      special: {
        super_base_url: "https://special.example.com",
        models_url: "https://special.example.com/custom/models",
        supported_wires: ["anthropic", "chat"],
        default_wires: ["chat"],
        wires: { anthropic: { base_url: "https://special.example.com/anthropic", auth: "bearer" } },
      },
    },
  }).providers.special;
  expect(provider.models_url).toBe("https://special.example.com/custom/models");
  expect(provider.wires.anthropic).toEqual({ base_url: "https://special.example.com/anthropic", auth: "bearer" });
  expect(provider.wires.chat).toEqual({ base_url: "https://special.example.com/v1", auth: "bearer" });
  expect(provider.supported_wires).toEqual(["anthropic", "chat"]);
  expect(provider.catalog_url).toBe("https://catalog.example/api.json");
  expect(provider.default_wires).toEqual(["chat"]);
});

test("instances normalize arrays, defaults, profiles, and boolean wire syntax identically", () => {
  const providers = normalizeV2Providers({
    version: 2,
    providers: { example: { super_base_url: "https://api.example.com" } },
  }).providers;
  const arrayDoc = normalizeV2Instances({
    version: 2,
    instances: {
      work: {
        provider_name: "example",
        secret_key_name: "work-secret",
        wires: ["chat", "responses"],
      },
    },
  }, providers);
  const booleanDoc = normalizeV2Instances({
    version: 2,
    instances: {
      work: {
        provider_name: "example",
        secret_key_name: "work-secret",
        wire_enabled: { anthropic: false, chat: true, responses: true },
      },
    },
  }, providers);
  expect(booleanDoc.instances.work).toEqual(arrayDoc.instances.work);
  expect(arrayDoc.instances.work).toMatchObject({
    wires: ["chat", "responses"],
    primary_wire: "chat",
    pi_profile: ["default"],
    models: { include: [], exclude: [] },
  });
});

test("single-wire instances can omit wires and multi-wire omissions fail safely", () => {
  const providers = normalizeV2Providers({
    version: 2,
    providers: {
      chat: { supported_wires: ["chat"], wires: { chat: { base_url: "https://chat.example/v1" } } },
      multi: { super_base_url: "https://multi.example.com" },
    },
  }).providers;
  const doc = normalizeV2Instances({
    version: 2,
    instances: {
      one: { provider_name: "chat", secret_key_name: "one" },
    },
  }, providers);
  expect(doc.instances.one.wires).toEqual(["chat"]);
  expect(doc.instances.one.primary_wire).toBe("chat");
  expect(() => normalizeV2Instances({
    version: 2,
    instances: {
      ambiguous: { provider_name: "multi", secret_key_name: "ambiguous" },
    },
  }, providers)).toThrow(/required for a multi-wire provider/);
});

test("wire_selection can be inherited from defaults and overridden per provider", () => {
  const providers = normalizeV2Providers({
    version: 2,
    defaults: { wire_selection: "legacy-model-name" },
    providers: {
      migrated: { super_base_url: "https://migrated.example.com" },
      modern: { super_base_url: "https://modern.example.com", wire_selection: "inherit" },
    },
  }).providers;
  expect(providers.migrated.wire_selection).toBe("legacy-model-name");
  expect(providers.modern.wire_selection).toBe("inherit");
});

test("strict validation catches unknown fields and unsupported model wires", () => {
  expect(() => normalizeV2Providers({
    version: 2,
    providers: { example: { super_base_url: "https://x", base_url: "https://legacy" } },
  })).toThrow(/unknown key "base_url"/);
  expect(() => normalizeV2Providers({
    version: 2,
    providers: {
      example: {
        supported_wires: ["chat"],
        wires: { chat: { base_url: "https://x/v1" } },
        models: { gpt: { wires: ["responses"] } },
      },
    },
  })).toThrow(/not in provider supported_wires/);
});

test("TOML and versioned YAML normalize to identical providers and instances", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-provider-v2-"));
  const providersToml = path.join(dir, "providers.toml");
  const providersYaml = path.join(dir, "providers.yaml");
  const instancesToml = path.join(dir, "instances.toml");
  const instancesYaml = path.join(dir, "instances.yaml");
  writeFileSync(providersToml, `version = 2
[providers.example]
super_base_url = "https://api.example.com"
[providers.example.models]
short = "official-id"
[providers.example.models.fast]
upstream = "vendor/gpt"
wires = ["chat", "responses"]
`);
  writeFileSync(providersYaml, `version: 2
providers:
  example:
    super_base_url: https://api.example.com
    models:
      short: official-id
      fast:
        upstream: vendor/gpt
        wires: [chat, responses]
`);
  writeFileSync(instancesToml, `version = 2
[instances.work]
provider_name = "example"
secret_key_name = "work-secret"
wires = ["anthropic", "chat"]
[instances.work.models]
exclude = ["*-old"]
`);
  writeFileSync(instancesYaml, `version: 2
instances:
  work:
    provider_name: example
    secret_key_name: work-secret
    wires: [anthropic, chat]
    models:
      exclude: ["*-old"]
`);
  const tomlProviders = loadV2Providers(providersToml);
  const yamlProviders = loadV2Providers(providersYaml);
  expect(tomlProviders).toEqual(yamlProviders);
  expect(loadV2Instances(instancesToml, tomlProviders.providers)).toEqual(
    loadV2Instances(instancesYaml, yamlProviders.providers),
  );
});
