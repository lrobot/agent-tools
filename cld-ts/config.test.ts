import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import {
  cldModelChoices,
  cldRuleForUpstream,
  listConfiguredInstances,
  loadCldProviderConfig,
} from "./config";

function fixture() {
  return mkdtempSync(path.join(tmpdir(), "cld-config-test-"));
}

test("cld reads derived v2 TOML endpoints and alias-aware model choices", () => {
  const dir = fixture();
  const providers = path.join(dir, "providers.toml");
  const instances = path.join(dir, "instances.toml");
  writeFileSync(providers, `version = 2
[providers.example]
super_base_url = "https://api.example.com"
catalog_url = ""
[providers.example.models]
exclude = ["provider-hidden"]
[providers.example.models.fast]
upstream = "vendor/gpt"
wires = ["anthropic", "chat"]
context_window = 400000
[providers.example.models.hidden]
visible = false
[providers.example.models.responses-only]
wires = ["responses"]
`);
  writeFileSync(instances, `version = 2
[instances.work]
provider_name = "example"
secret_key_name = "work-secret"
wires = ["anthropic"]
[instances.work.models]
include = ["fast", "plain", "hidden", "responses-only", "provider-hidden"]
`);
  expect(listConfiguredInstances(instances)).toEqual(["work"]);
  const config = loadCldProviderConfig(providers, instances, "work");
  expect(config).toMatchObject({
    version: 2,
    provider: "example",
    secretId: "work-secret",
    baseUrl: "https://api.example.com",
    modelsUrl: "https://api.example.com/v1/models",
    maxContextRefUrl: "",
    useAuthToken: false,
    staticModels: { fast: "vendor/gpt", hidden: "hidden", "responses-only": "responses-only" },
  });
  expect(cldModelChoices(["vendor/gpt", "plain", "hidden", "responses-only", "provider-hidden"], config!.policy!)).toEqual([
    { name: "fast", id: "vendor/gpt" },
    { name: "plain", id: "plain" },
  ]);
  expect(cldRuleForUpstream(config!.policy, "vendor/gpt")?.context_window).toBe(400000);
  expect(config!.policy?.exclude).toContain("provider-hidden");
});

test("cld preserves the legacy YAML provider view", () => {
  const dir = fixture();
  const providers = path.join(dir, "providers.yaml");
  const instances = path.join(dir, "instances.yaml");
  writeFileSync(providers, `defaults:
  max_context_ref: https://shared.example/api.json
example:
  base_url: https://api.example.com/anthropic
  models_url: https://api.example.com/v1/models
  secret_use_as_auth_token: true
  max_context_vendor: example-vendor
  prefer_alias: true
`);
  writeFileSync(instances, `work:
  provider_name: example
  secret_key_name: work-secret
`);
  expect(listConfiguredInstances(instances)).toEqual(["work"]);
  expect(loadCldProviderConfig(providers, instances, "work")).toEqual({
    version: 1,
    provider: "example",
    secretId: "work-secret",
    baseUrl: "https://api.example.com/anthropic",
    modelsUrl: "https://api.example.com/v1/models",
    maxContextRefUrl: "https://shared.example/api.json",
    catalogVendor: "example-vendor",
    preferAlias: true,
    useAuthToken: true,
    staticModels: {},
  });
});

test("cld rejects a v2 instance without Anthropic instead of silently using another wire", () => {
  const dir = fixture();
  const providers = path.join(dir, "providers.toml");
  const instances = path.join(dir, "instances.toml");
  writeFileSync(providers, `version = 2
[providers.example]
super_base_url = "https://api.example.com"
catalog_url = ""
`);
  writeFileSync(instances, `version = 2
[instances.work]
provider_name = "example"
secret_key_name = "work-secret"
wires = ["chat"]
`);
  expect(() => loadCldProviderConfig(providers, instances, "work")).toThrow(/cld requires the anthropic wire/);
});
