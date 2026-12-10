import os from "os";
import path from "path";
import { parse as parseYaml } from "yaml";
import {
  isInstanceInProfile,
  loadInstances,
  loadProviders,
  resolveInstancesYaml,
  resolveModelLimitsYaml,
  resolveProvidersYaml,
  compileModelExcludes,
  isModelExcluded,
  isExactExcluded,
  loadExcludeModels,
  type InstanceEntry,
  type ProviderEntry,
} from "./config";
import { getModelIds } from "./models";
import { getSecret } from "./secrets";
import { providerConfigDir } from "./provider-config-location";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  getContextRef,
  loadModelLimitsTable,
  resolveAll,
  resolveModelLimits,
  type ModelLimitsTable,
  type ResolveAllResult,
} from "./contextRef";
// Type-only import: erased at transpile time, so it never hits jiti's runtime
// resolver - safe even though index.ts must not RUNTIME-import from
// ../../ts-lib/lib directly (see the comment in contextRef.ts).
import type { ContextRefCatalog, LiveModel } from "../../ts-lib/lib";
import {
  loadV2Instances,
  loadV2Providers,
  normalizeProviderTypes,
  normalizeV3Instances,
  parseStructuredConfig,
  readConfigVersion,
  structuredParserForFile,
  typeToV2Provider,
  type V2Instance,
  type V2Provider,
} from "./v2-config";
import { resolveProviderTypesPath } from "./provider-types-location";
import {
  buildV2ProviderConfig,
  type V2CatalogRow,
  type V2ResolvedRow,
} from "./v2-provider";

// Provider config is package data: it is read from the directory of the
// extension Pi actually loaded, so the file that runs is the file that is
// parsed. Instance config remains a per-machine home-dir dotfile.
const CACHE_DIR = process.env.AGENT_PROVIDER_CACHE_DIR || path.join(os.homedir(), ".cache", "yaml-providers");
const PROVIDERS_CONFIG = resolveProvidersYaml(providerConfigDir());
// Legacy global excludes remain in config.yaml beside the provider config.
const CONFIG_YAML = path.join(path.dirname(PROVIDERS_CONFIG), "config.yaml");
const INSTANCES_CONFIG = resolveInstancesYaml();
const TTL_MS = 24 * 60 * 60 * 1000;

type ModelConfig = ReturnType<typeof toModelConfigs>[number];

// toModelConfigs turns a live /models listing into pi's model configs. Limit
// resolution is delegated to resolveAll (ts-lib/limits.ts), which walks the
// whole ladder: model_limits.yaml overrides -> live value -> alias -> catalog
// (exact, then rewritten) -> provider default -> 128000 placeholder.
//
// `limitsOpts` carries everything the ladder needs per provider. Omit it and
// every model falls straight through to the placeholder - the same behavior as
// before this existed.
//
// A model whose window came from a fuzzy stage gets a ` name` suffix marker,
// deliberately as `name` and never `id`: `id` is what goes on the wire, and
// rewriting it would break the request. `name` is display-only.
export function toModelConfigs(
  models: LiveModel[],
  limitsOpts?: { table: ModelLimitsTable; provider: string; catalog?: ContextRefCatalog; catalogVendor?: string; preferAlias?: boolean },
) {
  const resolved: ResolveAllResult[] = limitsOpts
    ? resolveAll(models, limitsOpts)
    : models.map((m) => ({
        id: m.id,
        context: m.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        maxTokens: m.maxTokens ?? DEFAULT_MAX_TOKENS,
        source: m.contextWindow !== undefined && m.maxTokens !== undefined ? ("live" as const) : ("fallback" as const),
        fuzzy: m.contextWindow === undefined || m.maxTokens === undefined,
      }));

  return models.map(({ id, reasoning, images }, i) => {
    const r = resolved[i];
    return {
      id,
      // The heuristic marker: `~` flags a window nobody stated for this id.
      name: r.fuzzy ? `${id} ~` : id,
      // Unknown (most providers don't expose this) defaults to false/text-only,
      // same conservative default as before - only flips to true when the
      // live listing says so explicitly.
      reasoning: reasoning ?? false,
      input: images ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: r.context,
      maxTokens: r.maxTokens,
    };
  });
}

export function groupModelsByApi(models: ModelConfig[]) {
  const groups = new Map<"openai-completions" | "anthropic-messages", ModelConfig[]>();
  for (const model of models) {
    const api = /^(gpt|codex)/i.test(model.name) ? "openai-completions" : "anthropic-messages";
    const group = groups.get(api) ?? [];
    group.push(model);
    groups.set(api, group);
  }
  return groups;
}

export function resolveBaseUrlV1(provider: Pick<ProviderEntry, "base_url" | "base_url_v1">) {
  //return provider.base_url_v1 ?? `${provider.base_url.replace(/\/$/, "")}/v1`;
  return provider.base_url;
}

// Provider ids use the yaml instance name directly (kimiqq, deepseektoken).
// A provider serving both APIs gets the bare name for anthropic-messages (the
// coding-agent transport) and a short -openai suffix for the extra group.
// Names colliding with pi builtin providers keep the legacy dotted id and a
// warning, so a stray "openai" instance cannot shadow the real builtin.
const RESERVED_PROVIDER_IDS = new Set([
  "anthropic",
  "antigravity",
  "github-copilot",
  "google",
  "kimi-coding",
  "openai",
  "openai-codex",
  "opencode",
  "opencode-go",
  "openrouter",
  "xai",
  "zai",
  "zai-coding-cn",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
]);

export function providerRegistrationId(instanceName: string, api: string, apiGroupCount: number): string {
  if (RESERVED_PROVIDER_IDS.has(instanceName)) return `dotc-${instanceName}-${api}`;
  if (apiGroupCount <= 1) return instanceName;
  return api === "anthropic-messages" ? instanceName : `${instanceName}-openai`;
}

interface BuildResult {
  warning?: string;
  registrations?: Array<{ id: string; config: Record<string, unknown> }>;
  // Per-model resolution detail for `modelcontext`; kept out of the registered
  // config (pi only needs the numbers).
  resolved?: Array<(ResolveAllResult & { instance: string }) | V2ResolvedRow>;
  catalog?: V2CatalogRow[];
}

type ResolvedRow = NonNullable<BuildResult["resolved"]>[number];

type RuntimeConfig = ({
  version: 1;
  providers: Record<string, ProviderEntry>;
  instances: Record<string, InstanceEntry>;
} | {
  version: 2;
  providers: Record<string, V2Provider>;
  instances: Record<string, V2Instance>;
}) & {
  globalExcludes: string[];
  limitsTable: ModelLimitsTable;
};

async function buildProviderConfig(
  instanceName: string,
  inst: InstanceEntry,
  providers: Record<string, ProviderEntry>,
  opts?: { force?: boolean; globalExcludes?: string[]; limitsTable?: ModelLimitsTable },
): Promise<BuildResult> {
  const provider = providers[inst.provider_name];
  if (!provider) return { warning: `instance ${instanceName}: unknown provider ${inst.provider_name}` };

  const secret = getSecret(inst.secret_key_name);
  if (!secret.ok) return { warning: `instance ${instanceName}: could not retrieve secret for ${inst.secret_key_name || "(unset)"}` };

  // Detect first, static models: block (if any) is only the fallback when
  // live detection (fresh cache or fetch) comes back empty - mirrors
  // cld-ts/core.ts's runModelSelect. See design_pi_extension.md §4.
  const r = await getModelIds(instanceName, provider.base_url, provider.models_url, secret.value, {
    cacheDir: CACHE_DIR,
    ttlMs: TTL_MS,
    force: opts?.force,
    staticIds: provider.models ? Object.values(provider.models) : undefined,
  });

  // Two-layer exclusion, both applied after getModelIds so they cover all
  // three sources (live fetch, cache, static fallback) uniformly:
  //   - per-instance pi_models_exclude regexes (instances yaml)
  //   - global config.yaml exclude_models exact ids (see isExactExcluded)
  const { regexes: excludes, invalid: invalidExcludes } = compileModelExcludes(inst.pi_models_exclude);
  const globalExcludes = opts?.globalExcludes ?? [];
  const excludeWarning = invalidExcludes.length
    ? `instance ${instanceName}: invalid pi_models_exclude patterns ignored: ${invalidExcludes.join(", ")}`
    : undefined;
  const models = r.models.filter(
    (m) => !isModelExcluded(m.id, excludes) && !isExactExcluded(m.id, globalExcludes),
  );

  // Only fetched when the provider opts in - most providers' /models listing
  // already publishes real limits and never needs this (see design_pi_extension.md).
  // The catalog is also what `alias` targets in model_limits.yaml are read
  // from, so a provider with aliases but no max_context_ref still gets this far
  // with catalog === undefined and simply skips those stages.
  let catalog: ContextRefCatalog | undefined;
  let contextRefWarning: string | undefined;
  if (provider.max_context_ref) {
    const ref = await getContextRef(provider.max_context_ref, {
      cacheDir: CACHE_DIR,
      ttlMs: TTL_MS,
      force: opts?.force,
    });
    contextRefWarning = ref.warning;
    catalog = ref.catalog;
  }

  const baseUrl = resolveBaseUrlV1(provider);
  const limitsTable = opts?.limitsTable ?? loadModelLimitsTable(resolveModelLimitsYaml(), parseYaml);
  const limitsOpts = {
    table: limitsTable,
    provider: inst.provider_name,
    catalog,
    catalogVendor: provider.max_context_vendor,
    preferAlias: provider.prefer_alias,
  };
  const configs = toModelConfigs(models, limitsOpts);
  // Resolved separately from `configs` only to keep the per-model provenance
  // (source/fuzzy/matched) for `modelcontext` - the numbers are the same ones
  // toModelConfigs just put into the config. Cheap: pure map lookups.
  const resolved = resolveAll(models, limitsOpts).map((row) => ({ ...row, instance: instanceName }));
  const groups = [...groupModelsByApi(configs)];
  const reservedWarning = RESERVED_PROVIDER_IDS.has(instanceName)
    ? `instance ${instanceName}: name collides with a builtin provider; registered with legacy dotc- id`
    : undefined;
  const registrations = groups.map(([api, groupModels]) => ({
    id: providerRegistrationId(instanceName, api, groups.length),
    config: {
      name: provider.name ?? instanceName,
      baseUrl,
      apiKey: secret.value,
      api,
      authHeader: !!provider.secret_use_as_auth_token && api === "anthropic-messages",
      models: groupModels,
    },
  }));

  return {
    warning: [r.warning, contextRefWarning, excludeWarning, reservedWarning].filter(Boolean).join("; ") || undefined,
    registrations,
    resolved,
  };
}

function registerResult(pi: any, result: BuildResult) {
  for (const registration of result.registrations ?? []) {
    pi.registerProvider(registration.id, registration.config);
  }
}

export default async function (pi: any) {
  const lastResolved = new Map<string, ResolvedRow[]>();
  const lastCatalog = new Map<string, V2CatalogRow[]>();
  const ownedRegistrations = new Map<string, Set<string>>();
  let warnings: string[] = [];

  const loadRuntimeConfig = (): RuntimeConfig => {
    const instanceVersion = readConfigVersion(INSTANCES_CONFIG);
    // v3 drops providers.toml entirely: endpoints come from a shared type file.
    if (instanceVersion === 3) {
      const typesPath = resolveProviderTypesPath();
      if (!typesPath) {
        throw new Error(
          "v3 instances need provider types, but none was found; " +
            `looked for ${process.env.AGENT_PROVIDER_TYPES ?? "(AGENT_PROVIDER_TYPES unset)"} ` +
            "and the ai-info cache / bundled types.toml",
        );
      }
      const types = normalizeProviderTypes(parseStructuredConfig(typesPath)).types;
      const v3 = normalizeV3Instances(parseStructuredConfig(INSTANCES_CONFIG), types).instances;
      const limitsPath = resolveModelLimitsYaml(path.dirname(INSTANCES_CONFIG));
      const shared = {
        globalExcludes: loadExcludeModels(CONFIG_YAML),
        limitsTable: loadModelLimitsTable(limitsPath, structuredParserForFile(limitsPath)),
      };
      const providers: Record<string, V2Provider> = {};
      const instances: Record<string, V2Instance> = {};
      for (const [name, inst] of Object.entries(v3)) {
        const type = types[inst.type];
        // Key by INSTANCE, not type: several instances share one type (five use
        // anthropic-mirror), and keying by type made the last write win, so an
        // earlier instance inherited a later one's base URL.
        providers[name] = typeToV2Provider(inst, type);
        instances[name] = {
          provider_name: name,
          secret_key_name: inst.secretKeyName,
          pi_profile: inst.piProfile,
          wires: inst.wires,
          primary_wire: inst.primaryWire,
          models: { include: inst.modelsInclude, exclude: inst.modelsExclude },
          pi_models_exclude: inst.legacyExclude,
        };
      }
      return { version: 2, providers, instances, ...shared };
    }

    const providerVersion = readConfigVersion(PROVIDERS_CONFIG);
    if (providerVersion !== instanceVersion) {
      throw new Error(
        `provider/instance config versions must match (providers=v${providerVersion}, instances=v${instanceVersion})`,
      );
    }
    const limitsPath = resolveModelLimitsYaml(path.dirname(PROVIDERS_CONFIG));
    const shared = {
      globalExcludes: loadExcludeModels(CONFIG_YAML),
      limitsTable: loadModelLimitsTable(limitsPath, structuredParserForFile(limitsPath)),
    };
    if (providerVersion === 2) {
      const providers = loadV2Providers(PROVIDERS_CONFIG).providers;
      const instances = loadV2Instances(INSTANCES_CONFIG, providers).instances;
      return { version: 2, providers, instances, ...shared };
    }
    return {
      version: 1,
      providers: loadProviders(PROVIDERS_CONFIG),
      instances: loadInstances(INSTANCES_CONFIG),
      ...shared,
    };
  };

  const isActive = (config: RuntimeConfig, name: string) =>
    isInstanceInProfile(config.instances[name] as InstanceEntry);

  const buildRuntimeResult = async (
    config: RuntimeConfig,
    name: string,
    force = false,
  ): Promise<BuildResult> => {
    if (config.version === 2) {
      const inst = config.instances[name];
      const provider = config.providers[inst.provider_name];
      if (!provider) return { warning: `instance ${name}: unknown provider ${inst.provider_name}` };
      return buildV2ProviderConfig(name, inst, provider, {
        cacheDir: CACHE_DIR,
        force,
        globalExcludes: config.globalExcludes,
        limitsTable: config.limitsTable,
        reservedProviderId: RESERVED_PROVIDER_IDS.has(name),
      });
    }
    return buildProviderConfig(name, config.instances[name], config.providers, {
      force,
      globalExcludes: config.globalExcludes,
      limitsTable: config.limitsTable,
    });
  };

  const record = (name: string, result: BuildResult) => {
    if (result.resolved) lastResolved.set(name, result.resolved);
    else lastResolved.delete(name);
    if (result.catalog) lastCatalog.set(name, result.catalog);
    else lastCatalog.delete(name);
  };

  const unregister = (id: string) => {
    if (typeof pi.unregisterProvider === "function") pi.unregisterProvider(id);
  };

  const applyConfig = async (
    next: RuntimeConfig,
    opts: { force?: boolean; only?: string; initial?: boolean } = {},
  ) => {
    const activeNames = Object.keys(next.instances).filter((name) => isActive(next, name));
    if (opts.only && !activeNames.includes(opts.only)) {
      throw new Error(`unknown or inactive instance ${opts.only}`);
    }
    const targets = opts.only ? [opts.only] : activeNames;

    // Build every target before mutating the active registry. A reload failure
    // therefore leaves the last known-good providers and model list intact.
    const results = await Promise.all(
      targets.map(async (name) => ({ name, result: await buildRuntimeResult(next, name, opts.force) })),
    );
    if (!opts.initial) {
      const failed = results.find(({ result }) => result.registrations === undefined);
      if (failed) throw new Error(`${failed.name}: ${failed.result.warning ?? "provider build failed"}`);
    }

    if (!opts.only) {
      const targetSet = new Set(targets);
      for (const [name, ids] of ownedRegistrations) {
        if (targetSet.has(name)) continue;
        for (const id of ids) unregister(id);
        ownedRegistrations.delete(name);
        lastResolved.delete(name);
        lastCatalog.delete(name);
      }
    }

    const buildWarnings: string[] = [];
    let modelEntries = 0;
    let registrationCount = 0;
    for (const { name, result } of results) {
      if (result.warning) buildWarnings.push(result.warning);
      if (result.registrations === undefined) continue;
      const nextIds = new Set(result.registrations.map((registration) => registration.id));
      for (const id of ownedRegistrations.get(name) ?? []) {
        if (!nextIds.has(id)) unregister(id);
      }
      registerResult(pi, result);
      ownedRegistrations.set(name, nextIds);
      record(name, result);
      registrationCount += result.registrations.length;
      for (const registration of result.registrations) {
        modelEntries += (registration.config.models as unknown[] | undefined)?.length ?? 0;
      }
    }

    if (!opts.only) warnings = [...next.limitsTable.warnings];
    warnings.push(...buildWarnings);
    warnings = [...new Set(warnings)];
    return { registrationCount, modelEntries, warnings: buildWarnings };
  };

  let config = loadRuntimeConfig();
  warnings = [...config.limitsTable.warnings];
  await applyConfig(config, { initial: true });

  pi.on("session_start", (_event: unknown, ctx: any) => {
    for (const warning of warnings) ctx.ui.notify(warning, "warning");
  });

  pi.registerCommand("modelreload", {
    description: "Reload provider config and force-refresh models, removing stale owned registrations",
    handler: async (args: string, ctx: any) => {
      const only = args.trim() || undefined;
      try {
        const next = loadRuntimeConfig();
        const result = await applyConfig(next, { force: true, only });
        config = next;
        for (const warning of result.warnings) ctx.ui.notify(`modelreload: ${warning}`, "warning");
        ctx.ui.notify(
          `modelreload${only ? ` ${only}` : ""}: ok (${result.registrationCount} registrations, ${result.modelEntries} model entries)`,
          "info",
        );
      } catch (error) {
        ctx.ui.notify(
          `modelreload${only ? ` ${only}` : ""}: ${error instanceof Error ? error.message : String(error)}; kept last known-good registrations`,
          "warning",
        );
      }
    },
  });

  const ensureBuilt = async (name: string, ctx: any) => {
    if (lastResolved.has(name) || lastCatalog.has(name)) return;
    const result = await buildRuntimeResult(config, name);
    if (result.warning) ctx.ui.notify(result.warning, "warning");
    record(name, result);
  };

  pi.registerCommand("modelcontext", {
    description: "Show context/output limits with independent per-field provenance for v2 models",
    handler: async (args: string, ctx: any) => {
      const flags = args.trim().split(/\s+/).filter(Boolean);
      const missingOnly = flags.includes("--missing") || flags.includes("--unknown");
      const only = flags.find((flag) => !flag.startsWith("--"));
      const names = Object.keys(config.instances).filter(
        (name) => isActive(config, name) && (!only || name === only),
      );
      if (only && names.length === 0) {
        ctx.ui.notify(`modelcontext: unknown or inactive instance ${only}`, "warning");
        return;
      }

      const lines: string[] = [];
      let guessed = 0;
      for (const name of names) {
        await ensureBuilt(name, ctx);
        for (const row of lastResolved.get(name) ?? []) {
          if ("details" in row) {
            const { context, output } = row.details;
            const unknown = [context, output].some((field) => field.source === "fallback" || field.source === "default");
            if (missingOnly && !unknown) continue;
            if (unknown) guessed++;
            const format = (field: typeof context) => {
              const mark = field.source === "fallback" ? "!" : field.fuzzy ? "~" : "";
              const via = field.matched && field.matched !== row.upstream ? `:${field.matched}` : "";
              return `${field.value}${mark}(${field.source}${via})`;
            };
            const alias = row.upstream === row.id ? "" : ` -> ${row.upstream}`;
            lines.push(
              `${name.padEnd(12)} ${(row.id + alias).padEnd(48)} ctx=${format(context)} out=${format(output)} wires=${row.wires.join(",")}`,
            );
          } else {
            if (missingOnly && row.source !== "fallback") continue;
            if (row.source === "fallback") guessed++;
            const mark = row.source === "fallback" ? "!" : row.fuzzy ? "~" : " ";
            const via = row.matched && row.matched !== row.id ? ` (${row.matched})` : "";
            lines.push(
              `${mark} ${name.padEnd(12)} ${row.id.padEnd(44)} ${String(row.context).padStart(8)} ${String(row.maxTokens).padStart(7)}  ${row.source}${via}`,
            );
          }
        }
      }

      if (lines.length === 0) {
        ctx.ui.notify(
          missingOnly ? "modelcontext: no default/fallback fields" : "modelcontext: no models registered",
          "info",
        );
        return;
      }
      ctx.ui.notify(
        `${lines.length} model(s), ${guessed} with default/fallback fields. ~=derived, !=global fallback; v2 sources are per field.`,
        "info",
      );
      for (const line of lines) ctx.ui.notify(line, "info");
    },
  });

  pi.registerCommand("modelcatalog", {
    description: "Show v2 public/upstream IDs, effective wires, discovery, and visibility reasons",
    handler: async (args: string, ctx: any) => {
      if (config.version !== 2) {
        ctx.ui.notify("modelcatalog: visibility audit requires v2 provider/instance config", "info");
        return;
      }
      const only = args.trim() || undefined;
      const names = Object.keys(config.instances).filter(
        (name) => isActive(config, name) && (!only || name === only),
      );
      if (only && names.length === 0) {
        ctx.ui.notify(`modelcatalog: unknown or inactive instance ${only}`, "warning");
        return;
      }
      const lines: string[] = [];
      for (const name of names) {
        await ensureBuilt(name, ctx);
        for (const row of lastCatalog.get(name) ?? []) {
          const mark = row.visible ? "+" : "-";
          const alias = row.upstream === row.id ? "" : ` -> ${row.upstream}`;
          const wires = row.wires.length ? row.wires.join(",") : "none";
          lines.push(
            `${mark} ${name.padEnd(12)} ${(row.id + alias).padEnd(48)} wires=${wires.padEnd(24)} ${row.reason} (${row.discovery})`,
          );
        }
      }
      if (lines.length === 0) {
        ctx.ui.notify("modelcatalog: no discovered models", "info");
        return;
      }
      ctx.ui.notify(`${lines.length} catalog entr${lines.length === 1 ? "y" : "ies"}; +=registered, -=hidden`, "info");
      for (const line of lines) ctx.ui.notify(line, "info");
    },
  });
}
