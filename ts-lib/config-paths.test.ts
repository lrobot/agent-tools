import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import {
  resolveInstancesConfig,
  resolveModelLimitsConfig,
  resolveProvidersConfig,
  yqToJson,
} from "./lib";

test("generic config env overrides retain explicit TOML paths", () => {
  const previous = {
    providers: process.env.AGENT_PROVIDERS_CONFIG,
    providersLegacy: process.env.AGENT_PROVIDERS_YAML,
    instances: process.env.AGENT_INSTANCES_CONFIG,
    instancesLegacy: process.env.AGENT_INSTANCES_YAML,
  };
  try {
    process.env.AGENT_PROVIDERS_CONFIG = "/tmp/explicit-providers.toml";
    process.env.AGENT_PROVIDERS_YAML = "/tmp/legacy-providers.yaml";
    process.env.AGENT_INSTANCES_CONFIG = "/tmp/explicit-instances.toml";
    process.env.AGENT_INSTANCES_YAML = "/tmp/legacy-instances.yaml";
    expect(resolveProvidersConfig()).toBe("/tmp/explicit-providers.toml");
    expect(resolveInstancesConfig()).toBe("/tmp/explicit-instances.toml");
    delete process.env.AGENT_PROVIDERS_CONFIG;
    delete process.env.AGENT_INSTANCES_CONFIG;
    expect(resolveProvidersConfig()).toBe("/tmp/legacy-providers.yaml");
    expect(resolveInstancesConfig()).toBe("/tmp/legacy-instances.yaml");
  } finally {
    for (const [key, value] of Object.entries({
      AGENT_PROVIDERS_CONFIG: previous.providers,
      AGENT_PROVIDERS_YAML: previous.providersLegacy,
      AGENT_INSTANCES_CONFIG: previous.instances,
      AGENT_INSTANCES_YAML: previous.instancesLegacy,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("model limits discover TOML and reject ambiguous YAML/TOML pairs", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agent-config-paths-")));
  const providers = path.join(dir, "providers.toml");
  const yaml = path.join(dir, "model_limits.yaml");
  const toml = path.join(dir, "model_limits.toml");
  writeFileSync(providers, "version = 2\n");
  // The resolver takes the provider package directory, not the provider file:
  // model_limits sits beside it and is package data.
  expect(resolveModelLimitsConfig(dir)).toBe(yaml);
  writeFileSync(toml, "global = {}\n");
  expect(resolveModelLimitsConfig(dir)).toBe(toml);
  writeFileSync(yaml, "global: {}\n");
  expect(() => resolveModelLimitsConfig(dir)).toThrow(/ambiguous configuration/);
});

test("yq converts TOML documents to JSON for dependency-free cld parsing", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agent-yq-toml-"));
  const file = path.join(dir, "providers.toml");
  writeFileSync(file, `version = 2
[providers.example]
super_base_url = "https://api.example.com"
wires = ["anthropic"]
`);
  expect(JSON.parse(yqToJson(file))).toEqual({
    version: 2,
    providers: { example: { super_base_url: "https://api.example.com", wires: ["anthropic"] } },
  });
});
