import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { convertV2Config } from "./migrate-config";
import { loadV2Providers, normalizeV2Instances, normalizeV2Providers, parseStructuredText } from "./v2-config";

test("migration emits TOML and verifies normalized equivalence before writing", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-config-migrate-"));
  const providersPath = path.join(dir, "providers.yaml");
  const instancesPath = path.join(dir, "instances.yaml");
  const providersOut = path.join(dir, "providers.toml");
  const instancesOut = path.join(dir, "instances.toml");
  writeFileSync(providersPath, `version: 2
providers:
  example:
    super_base_url: https://api.example.com
    catalog_url: ""
    models:
      fast:
        upstream: vendor/gpt
        wires: [chat, responses]
`);
  writeFileSync(instancesPath, `version: 2
instances:
  work:
    provider_name: example
    secret_key_name: work-secret
    wires: [chat, responses]
`);
  const providersText = convertV2Config("providers", providersPath, providersOut);
  expect(providersText).toContain('super_base_url = "https://api.example.com"');
  const providerDoc = normalizeV2Providers(parseStructuredText(providersText, providersOut));
  expect(providerDoc).toEqual(loadV2Providers(providersPath));
  const instancesText = convertV2Config("instances", instancesPath, instancesOut, providerDoc.providers);
  expect(normalizeV2Instances(parseStructuredText(instancesText, instancesOut), providerDoc.providers)).toEqual(
    normalizeV2Instances(parseStructuredText(
      `version: 2
instances:
  work:
    provider_name: example
    secret_key_name: work-secret
    wires: [chat, responses]
`, instancesPath), providerDoc.providers),
  );
});

test("migration refuses to silently convert legacy unversioned YAML", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-config-migrate-"));
  const input = path.join(dir, "providers.yaml");
  writeFileSync(input, "example:\n  base_url: https://api.example.com\n");
  expect(() => convertV2Config("providers", input, path.join(dir, "providers.toml"))).toThrow(/legacy YAML is not rewritten automatically/);
});
