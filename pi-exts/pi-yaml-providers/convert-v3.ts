import { existsSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { stringify as stringifyToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { normalizeProviderTypes } from "../../ts-lib/provider-types";
import {
  loadV2Providers,
  parseStructuredConfig,
  parseStructuredText,
} from "./v2-config";

// convert-v3.ts: propose a v3 config from the current v2 files.
//
// This is a *proposal* generator: it prints what it would write and refuses to
// overwrite. Deriving a type from a set of URLs is a heuristic, so the output is
// reviewed rather than trusted - any provider whose URLs do not match a known
// type is reported instead of being forced into one.

interface TypeLike {
  wireTemplates: Partial<Record<string, string>>;
  modelsTemplate?: string;
}

/** Normalise a URL so comparison ignores scheme-less and trailing-slash drift. */
function norm(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Find a type + base_url + anthropic_base whose derivation reproduces `target`.
 *
 * The base is recovered by stripping the literal suffix that follows {base} in
 * each template, which is exact for the template shapes used here and fails
 * loudly (returns null) for anything else.
 */
function matchType(
  types: Record<string, TypeLike>,
  targets: Record<string, string | undefined>,
  modelsUrl?: string,
): { type: string; baseUrl: string; anthropicBase?: string } | null {
  for (const [name, type] of Object.entries(types)) {
    const wires = Object.keys(targets).filter((wire) => targets[wire] !== undefined);
    if (wires.length === 0) continue;

    // Derive candidates from each wire that has a template.
    const candidates: Array<{ base: string; anthropicBase?: string }> = [];
    for (const wire of wires) {
      const template = type.wireTemplates[wire];
      const actual = targets[wire];
      if (!template || !actual) continue;

      const replaced = template.replace("{base}", "\u0000").replace("{anthropic_base}", "");
      const [prefix, suffix = ""] = replaced.split("\u0000");
      if (!actual.startsWith(prefix)) continue;
      const tail = actual.slice(prefix.length);
      if (!tail.endsWith(norm(suffix))) continue;
      const base = tail.slice(0, tail.length - norm(suffix).length);
      if (base) candidates.push({ base: norm(base) });
    }

    // newapi: anthropic carries {anthropic_base}; recover it from the anthropic target.
    const anthTemplate = type.wireTemplates.anthropic;
    if (anthTemplate?.includes("{anthropic_base}")) {
      const anthTarget = targets.anthropic;
      if (anthTarget) {
        for (const candidate of candidates) {
          const absBase = candidate.base.startsWith("http") ? candidate.base : null;
          if (!absBase) continue;
          const rest = norm(anthTarget).slice(absBase.length);
          candidate.anthropicBase = rest === "" ? undefined : rest;
        }
      }
    }

    for (const candidate of candidates) {
      const ok = wires.every((wire) => {
        const template = type.wireTemplates[wire];
        if (!template) return false;
        const expected = norm(
          template
            .replace("{base}", candidate.base)
            .replace("{anthropic_base}", candidate.anthropicBase ?? ""),
        );
        return expected === norm(targets[wire]!);
      });
      if (!ok) continue;
      if (modelsUrl && type.modelsTemplate) {
        const expectedModels = norm(
          type.modelsTemplate
            .replace("{base}", candidate.base)
            .replace("{anthropic_base}", candidate.anthropicBase ?? ""),
        );
        if (expectedModels !== norm(modelsUrl)) continue;
      }
      return { type: name, baseUrl: candidate.base, anthropicBase: candidate.anthropicBase };
    }
  }
  return null;
}

export interface ConversionPlan {
  instances: Record<string, Record<string, unknown>>;
  matched: Array<{ instance: string; type: string; baseUrl: string; anthropicBase?: string }>;
  unmatched: Array<{ instance: string; reason: string }>;
}

export function planV3Conversion(
  providersPath: string,
  instancesPath: string,
  typesPath: string,
): ConversionPlan {
  const typesRaw = normalizeProviderTypes(parseStructuredConfig(typesPath)).types;
  const types = typesRaw as unknown as Record<string, TypeLike>;
  // loadV2Providers applies defaults and returns "provider name -> entry".
  const providers = loadV2Providers(providersPath).providers as unknown as Record<string, any>;
  const rawDoc = parseStructuredConfig(instancesPath) as Record<string, any>;
  // v2 instances are top-level keys; v3 nests them under `instances`.
  const rawInstances: Record<string, any> = rawDoc?.instances ?? rawDoc;
  const plan: ConversionPlan = { instances: {}, matched: [], unmatched: [] };

  for (const [name, raw] of Object.entries(rawInstances)) {
    if (!raw || typeof raw !== "object") continue;
    const providerName = raw.provider_name as string;
    const provider = providers[providerName];
    if (!provider) {
      plan.unmatched.push({ instance: name, reason: `unknown provider "${providerName}"` });
      continue;
    }

    // Only compare wires the instance actually enables. Deriving a wire the key
    // never uses would reject a type over a URL nobody calls.
    const enabled = Array.isArray(raw.wires)
      ? (raw.wires as string[])
      : provider.default_wires ?? provider.supported_wires ?? [];
    const targets: Record<string, string | undefined> = {};
    for (const wire of enabled) {
      targets[wire] = provider.wires?.[wire]?.base_url;
    }
    if (!targets.anthropic && provider.base_url) targets.anthropic = provider.base_url;
    if (!targets.chat && provider.base_url) targets.chat = provider.base_url;

    const match = matchType(types, targets, provider.models_url);
    if (!match) {
      plan.unmatched.push({
        instance: name,
        reason: `no type matches ${JSON.stringify(targets)}`,
      });
      continue;
    }

    const entry: Record<string, unknown> = {
      type: match.type,
      base_url: match.baseUrl,
      secret_key_name: raw.secret_key_name,
    };
    if (match.anthropicBase) entry.anthropic_base = match.anthropicBase;
    if (raw.pi_profile !== undefined) entry.pi_profile = raw.pi_profile;
    // Always materialise wires: the v2 value may have been an implicit default,
    // and v3 must not change which wires a key actually serves.
    entry.wires = Array.isArray(raw.wires)
      ? raw.wires
      : provider.default_wires ?? provider.supported_wires ?? enabled;
    if (raw.primary_wire !== undefined) entry.primary_wire = raw.primary_wire;
    if (raw.pi_models_exclude !== undefined) entry.pi_models_exclude = raw.pi_models_exclude;

    // Model metadata moves from provider scope to this instance.
    const models: Record<string, Record<string, unknown>> = {};
    for (const model of provider.models ?? []) {
      if (model.upstream !== model.publicId) continue; // rename maps are dropped by design
      const meta: Record<string, unknown> = {};
      if (model.catalog_id) meta.model_catalog = model.catalog_id;
      if (model.context_window !== undefined) meta.context_window = model.context_window;
      if (model.max_output_tokens !== undefined) meta.max_output_tokens = model.max_output_tokens;
      if (model.image_input !== undefined) meta.image_input = model.image_input;
      if (model.reasoning !== undefined) meta.reasoning = model.reasoning;
      if (model.visible === false) meta.visible = false;
      if (Object.keys(meta).length) models[model.publicId] = meta;
    }
    if (Object.keys(models).length) entry.models = models;
    if (provider.model_exclude?.length) entry.models_exclude = provider.model_exclude;

    plan.instances[name] = entry;
    plan.matched.push({
      instance: name,
      type: match.type,
      baseUrl: match.baseUrl,
      anthropicBase: match.anthropicBase,
    });
  }
  return plan;
}

function main(argv: string[]): void {
  const arg = (flag: string, fallback?: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  const providersPath = arg("--providers", path.join(import.meta.dir, "providers.toml"))!;
  const instancesPath = arg("--instances", path.join(process.env.HOME ?? "", ".agent_instances.toml"))!;
  const typesPath = arg("--types", path.join(import.meta.dir, "types.toml"))!;
  const write = argv.includes("--write");

  if (!existsSync(typesPath)) {
    console.error(`types file not found: ${typesPath}`);
    process.exitCode = 1;
    return;
  }

  const plan = planV3Conversion(providersPath, instancesPath, typesPath);
  for (const m of plan.matched) {
    console.log(`OK   ${m.instance.padEnd(16)} type=${m.type}${m.anthropicBase ? ` anthropic_base=${m.anthropicBase}` : ""} base=${m.baseUrl}`);
  }
  for (const u of plan.unmatched) {
    console.log(`GAP  ${u.instance.padEnd(16)} ${u.reason}`);
  }
  console.log(`\nmatched=${plan.matched.length} unmatched=${plan.unmatched.length}`);

  const out = stringifyToml({ version: 3, instances: plan.instances });
  if (!write) {
    console.log("\n--- proposed .agent_instances.toml (dry run) ---\n" + out);
    console.log("rerun with --write to create the file (refuses to overwrite)");
    return;
  }
  const dest = path.join(path.dirname(instancesPath), "agent_instances.v3.toml");
  if (existsSync(dest)) {
    console.error(`${dest} already exists; refusing to overwrite`);
    process.exitCode = 1;
    return;
  }
  writeFileSync(dest, out, { flag: "wx" });
  console.log(`wrote ${dest}`);
}

if (import.meta.main) main(process.argv.slice(2));
