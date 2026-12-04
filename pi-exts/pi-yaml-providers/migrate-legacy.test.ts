import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { migrateLegacyConfig } from "./migrate-legacy";
import { normalizeV2Instances, normalizeV2Providers } from "../../ts-lib/v2-config";
import { writeCache } from "./cache";

test("legacy migration preserves grouping, primary IDs, endpoints, and official aliases", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-live-legacy-migrate-"));
  const providersPath = path.join(dir, "providers.yaml");
  const instancesPath = path.join(dir, "instances.yaml");
  const cacheDir = path.join(dir, "cache");
  writeFileSync(providersPath, `defaults:
  max_context_ref: https://models.dev/api.json
example:
  name: Example
  base_url: https://api.example.com/anthropic
  models_url: https://api.example.com/v1/models
  secret_use_as_auth_token: true
  models:
    fast: vendor/gpt
`);
  writeFileSync(instancesPath, `mixed:
  provider_name: example
  secret_key_name: mixed-secret
chat:
  provider_name: example
  secret_key_name: chat-secret
`);
  writeCache(cacheDir, "mixed", [{ id: "gpt-5" }, { id: "claude-sonnet" }]);
  writeCache(cacheDir, "chat", [{ id: "codex-mini" }]);
  const result = migrateLegacyConfig(providersPath, instancesPath, cacheDir);
  const providers = normalizeV2Providers(result.providers);
  const instances = normalizeV2Instances(result.instances, providers.providers);
  expect(providers.providers.example).toMatchObject({
    name: "Example",
    supported_wires: ["anthropic", "chat"],
    wire_selection: "legacy-model-name",
    models_url: "https://api.example.com/v1/models",
    catalog_url: "https://models.dev/api.json",
    wires: {
      anthropic: { base_url: "https://api.example.com/anthropic", auth: "bearer" },
      chat: { base_url: "https://api.example.com/anthropic", auth: "bearer" },
    },
  });
  expect(providers.providers.example.models[0]).toMatchObject({
    publicId: "fast",
    upstream: "vendor/gpt",
    expose_upstream: true,
  });
  expect(instances.instances.mixed).toMatchObject({
    wires: ["anthropic", "chat"],
    primary_wire: "anthropic",
  });
  expect(instances.instances.chat).toMatchObject({
    wires: ["chat"],
    primary_wire: "chat",
  });
  expect(result.providers.providers.example.supported_wires).not.toContain("responses");
});
