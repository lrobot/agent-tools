import { existsSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { isDeepStrictEqual } from "util";
import { stringify as stringifyToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import {
  compileModelExcludes,
  isExactExcluded,
  isModelExcluded,
  loadExcludeModels,
  loadInstances,
  loadProviders,
  loadProvidersConfig,
  type InstanceEntry,
  type ProviderEntry,
} from "./config";
import { readCache } from "./cache";
import { parseModelLimitsTable } from "../../ts-lib/limits";
import { normalizeV2Instances, normalizeV2Providers, type WireName } from "../../ts-lib/v2-config";

export interface LegacyMigrationResult {
  providers: any;
  instances: any;
  summary: Array<{ instance: string; provider: string; wires: WireName[]; primary: WireName }>;
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function instanceModels(
  name: string,
  inst: InstanceEntry,
  provider: ProviderEntry,
  cacheDir: string,
  globalExcludes: string[],
): string[] {
  const cached = readCache(cacheDir, name);
  const ids = cached?.models.map((model) => model.id)
    ?? (provider.models ? Object.values(provider.models) : []);
  const { regexes } = compileModelExcludes(inst.pi_models_exclude);
  return ids.filter((id) => !isModelExcluded(id, regexes) && !isExactExcluded(id, globalExcludes));
}

export function migrateLegacyConfig(
  providersPath: string,
  instancesPath: string,
  cacheDir: string,
): LegacyMigrationResult {
  const raw = loadProvidersConfig(providersPath);
  const providers = loadProviders(providersPath);
  const instances = loadInstances(instancesPath);
  const globalExcludes = loadExcludeModels(path.join(path.dirname(providersPath), "config.yaml"));
  const summary: LegacyMigrationResult["summary"] = [];
  const usedWires = new Map<string, Set<WireName>>();
  const outputInstances: Record<string, any> = {};

  for (const [name, inst] of Object.entries(instances)) {
    const provider = providers[inst.provider_name];
    if (!provider) throw new Error(`instance ${name}: unknown provider ${inst.provider_name}`);
    const groups = new Set<WireName>();
    for (const id of instanceModels(name, inst, provider, cacheDir, globalExcludes)) {
      groups.add(/^(gpt|codex)/i.test(id) ? "chat" : "anthropic");
    }
    // No cached/static models means no current registration to partition. Keep
    // both legacy possibilities so future live discovery behaves as before.
    if (groups.size === 0) {
      groups.add("anthropic");
      groups.add("chat");
    }
    const wires = (["anthropic", "chat"] as WireName[]).filter((wire) => groups.has(wire));
    const primary: WireName = wires.length === 1 && wires[0] === "chat" ? "chat" : "anthropic";
    usedWires.set(inst.provider_name, new Set([...(usedWires.get(inst.provider_name) ?? []), ...wires]));
    outputInstances[name] = {
      provider_name: inst.provider_name,
      secret_key_name: inst.secret_key_name,
      ...(inst.pi_profile !== undefined ? { pi_profile: inst.pi_profile } : {}),
      ...(inst.pi_models_exclude !== undefined ? { pi_models_exclude: inst.pi_models_exclude } : {}),
      wires,
      primary_wire: primary,
    };
    summary.push({ instance: name, provider: inst.provider_name, wires, primary });
  }

  const outputProviders: Record<string, any> = {};
  for (const [name, provider] of Object.entries(providers)) {
    const rawProvider = raw.providers[name];
    const supported = (["anthropic", "chat"] as WireName[]).filter((wire) =>
      usedWires.get(name)?.has(wire) ?? true,
    );
    const models = Object.fromEntries(
      Object.entries(provider.models ?? {}).map(([publicId, upstream]) => [
        publicId,
        // Preserve the official ID while making the old custom mapping useful
        // as an additive alias rather than renaming an existing saved model.
        { upstream, expose_upstream: true },
      ]),
    );
    outputProviders[name] = {
      ...(provider.name !== undefined ? { name: provider.name } : {}),
      supported_wires: supported,
      wire_selection: "legacy-model-name",
      ...(provider.models_url !== undefined ? { models_url: provider.models_url } : {}),
      wires: Object.fromEntries(supported.map((wire) => [wire, {
        base_url: provider.base_url,
        auth: wire === "anthropic"
          ? (provider.secret_use_as_auth_token ? "bearer" : "x-api-key")
          : "bearer",
      }])),
      ...(hasOwn(rawProvider, "max_context_ref")
        ? { catalog_url: provider.max_context_ref ?? "" }
        : raw.defaults.max_context_ref === undefined
          ? { catalog_url: "" }
          : {}),
      ...(provider.max_context_vendor !== undefined ? { catalog_vendor: provider.max_context_vendor } : {}),
      ...(provider.prefer_alias !== undefined ? { prefer_catalog_id: provider.prefer_alias } : {}),
      ...(Object.keys(models).length > 0 ? { models } : {}),
    };
  }

  const providersDoc = {
    version: 2,
    ...(raw.defaults.max_context_ref !== undefined
      ? { defaults: { catalog_url: raw.defaults.max_context_ref } }
      : {}),
    providers: outputProviders,
  };
  const instancesDoc = { version: 2, instances: outputInstances };
  const normalizedProviders = normalizeV2Providers(providersDoc);
  normalizeV2Instances(instancesDoc, normalizedProviders.providers);
  return { providers: providersDoc, instances: instancesDoc, summary };
}

export function convertLegacyModelLimits(inputPath: string): string {
  const text = readFileSync(inputPath, "utf8");
  const before = parseModelLimitsTable(text, parseYaml);
  if (before.warnings.length > 0) {
    throw new Error(`model_limits validation failed: ${before.warnings.join("; ")}`);
  }
  return stringifyToml(parseYaml(text) ?? {});
}

async function main(argv: string[]): Promise<void> {
  const args = [...argv];
  const write = args.includes("--write");
  const value = (flag: string, fallback?: string) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : fallback;
  };
  const providersPath = value("--providers", path.join(import.meta.dir, "providers.yaml"))!;
  const instancesPath = value("--instances", path.join(process.env.HOME ?? "", ".agent_instances.yaml"))!;
  const cacheDir = value("--cache-dir", path.join(process.env.HOME ?? "", ".cache", "yaml-providers"))!;
  const limitsPath = value("--model-limits", path.join(path.dirname(providersPath), "model_limits.yaml"))!;
  const providersOut = path.join(path.dirname(providersPath), "providers.toml");
  const instancesOut = path.join(
    path.dirname(instancesPath),
    `${path.basename(instancesPath, path.extname(instancesPath))}.toml`,
  );
  const limitsOut = path.join(path.dirname(limitsPath), "model_limits.toml");

  try {
    const result = migrateLegacyConfig(providersPath, instancesPath, cacheDir);
    const providerText = stringifyToml(result.providers);
    const instanceText = stringifyToml(result.instances);
    const limitsText = existsSync(limitsPath) ? convertLegacyModelLimits(limitsPath) : undefined;
    const { parse: parseToml } = await import("smol-toml");
    const normalizedProviders = normalizeV2Providers(parseToml(providerText));
    normalizeV2Instances(parseToml(instanceText), normalizedProviders.providers);
    if (limitsText) {
      const before = parseModelLimitsTable(readFileSync(limitsPath, "utf8"), parseYaml);
      const after = parseModelLimitsTable(limitsText, (text) => parseToml(text));
      if (!isDeepStrictEqual(before, after)) throw new Error("model_limits normalized data changed during TOML conversion");
    }

    for (const row of result.summary) {
      console.log(`${row.instance}: provider=${row.provider} wires=${row.wires.join(",")} primary=${row.primary}`);
    }
    console.log("Responses is not enabled by this compatibility migration.");
    if (!write) {
      console.log("Dry run only; rerun with --write to create TOML files. Existing YAML remains active.");
      return;
    }
    for (const [file, text] of [[providersOut, providerText], [instancesOut, instanceText], [limitsOut, limitsText]] as const) {
      if (!text) continue;
      if (existsSync(file)) throw new Error(`${file}: refusing to overwrite an existing file`);
      writeFileSync(file, text, { flag: "wx" });
      console.log(`wrote ${file}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
