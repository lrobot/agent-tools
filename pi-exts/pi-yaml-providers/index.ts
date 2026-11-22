import os from "os";
import path from "path";
import { realpathSync } from "fs";
import { parse as parseYaml } from "yaml";
import {
  isInstanceInProfile,
  loadInstances,
  loadProviders,
  loadSecrets,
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

// Cross-machine config locations (see ts-lib/lib.ts resolve*Yaml for the full
// rationale): instances is a home-dir dotfile synced via dotfiles; providers
// lives in this repo and is reached through a per-machine symlink
// ~/.local/bin/providers.yaml -> <repo>/pi-exts/yaml-providers/providers.yaml
// created by the setup-providers-link mise task.
const CACHE_DIR = path.join(os.homedir(), ".cache", "yaml-providers");
// realpathSync: providers.yaml is reached through a per-machine symlink
// (~/.local/bin/providers.yaml -> <repo>/pi-exts/yaml-providers/providers.yaml);
// dirname() of the unresolved symlink path would point CONFIG_YAML at
// ~/.local/bin/config.yaml instead of the repo dir. Falls back to the raw
// path when the symlink target is missing.
const PROVIDERS_YAML = (() => {
  const p = resolveProvidersYaml();
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
})();
// Global optional exclude list (exclude_models: exact ids), resolved relative
// to providers.yaml so it lands in the same repo dir on every machine.
const CONFIG_YAML = path.join(path.dirname(PROVIDERS_YAML), "config.yaml");
const INSTANCES_YAML = resolveInstancesYaml();
const SECRETS_YAML = path.join(os.homedir(), ".ssh", "secret.yaml");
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
  resolved?: Array<ResolveAllResult & { instance: string }>;
}

async function buildProviderConfig(
  instanceName: string,
  inst: InstanceEntry,
  providers: Record<string, ProviderEntry>,
  secrets: Record<string, { secret: string }>,
  opts?: { force?: boolean; globalExcludes?: string[]; limitsTable?: ModelLimitsTable },
): Promise<BuildResult> {
  const provider = providers[inst.provider_name];
  if (!provider) return { warning: `instance ${instanceName}: unknown provider ${inst.provider_name}` };

  const secretEntry = secrets[inst.secret_key_name];
  if (!secretEntry?.secret) return { warning: `instance ${instanceName}: no secret for ${inst.secret_key_name}` };

  // Detect first, static models: block (if any) is only the fallback when
  // live detection (fresh cache or fetch) comes back empty - mirrors
  // cld-ts/core.ts's runModelSelect. See design_pi_extension.md §4.
  const r = await getModelIds(instanceName, provider.base_url, provider.models_url, secretEntry.secret, {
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
      apiKey: secretEntry.secret,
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
  const providers = loadProviders(PROVIDERS_YAML);
  const instances = loadInstances(INSTANCES_YAML);
  const secrets = loadSecrets(SECRETS_YAML);
  const globalExcludes = loadExcludeModels(CONFIG_YAML);
  const limitsTable = loadModelLimitsTable(resolveModelLimitsYaml(), parseYaml);
  const warnings: string[] = [...limitsTable.warnings];

  // Kept so `modelcontext` can reprint the last resolution without another
  // round of fetches (the numbers are already decided by registration time).
  const lastResolved = new Map<string, ResolveAllResult[]>();
  const record = (name: string, result: BuildResult) => {
    if (result.resolved) lastResolved.set(name, result.resolved);
  };

  await Promise.all(
    Object.entries(instances).map(async ([name, inst]) => {
      if (!isInstanceInProfile(inst)) return;
      const result = await buildProviderConfig(name, inst, providers, secrets, { globalExcludes, limitsTable });
      if (result.warning) warnings.push(result.warning);
      record(name, result);
      registerResult(pi, result);
    }),
  );

  if (warnings.length) {
    pi.on("session_start", (_event: unknown, ctx: any) => {
      for (const w of warnings) ctx.ui.notify(w, "warning");
    });
  }

  pi.registerCommand("modelreload", {
    description: "Force-refresh live model lists for yaml providers, bypassing the cache",
    handler: async (args: string, ctx: any) => {
      const activeTargets = Object.keys(instances).filter((name) => isInstanceInProfile(instances[name]));
      const targets = args.trim() ? [args.trim()] : activeTargets;
      for (const name of targets) {
        if (!instances[name] || !isInstanceInProfile(instances[name])) {
          ctx.ui.notify(`modelreload: unknown or inactive instance ${name}`, "warning");
          continue;
        }
        const result = await buildProviderConfig(name, instances[name], providers, secrets, {
          force: true,
          globalExcludes,
          limitsTable,
        });
        if (result.warning) {
          ctx.ui.notify(`modelreload ${name}: ${result.warning}`, "warning");
        }
        record(name, result);
        if (result.registrations?.length) {
          registerResult(pi, result);
          const count = result.registrations.reduce((sum, registration) => {
            return sum + ((registration.config.models as unknown[] | undefined)?.length ?? 0);
          }, 0);
          ctx.ui.notify(`modelreload ${name}: ok (${count} models)`, "info");
        }
      }
    },
  });

  // `modelcontext [--missing] [instance]` - audit surface for the limit ladder.
  // Without it the only way to see a wrong window is to notice that compaction
  // feels off, which is exactly the failure mode this whole subsystem exists to
  // remove. A row printed with `~` got its number from a stage that had to take
  // a liberty with the id; `fallback` means nobody knows and 128000 is a guess.
  pi.registerCommand("modelcontext", {
    description: "Show resolved context/output limits per model, with the source of each value",
    handler: async (args: string, ctx: any) => {
      const flags = args.trim().split(/\s+/).filter(Boolean);
      const missingOnly = flags.includes("--missing");
      const only = flags.find((f) => !f.startsWith("--"));

      const instancesToShow = Object.keys(instances).filter(
        (name) => isInstanceInProfile(instances[name]) && (!only || name === only),
      );
      if (only && instancesToShow.length === 0) {
        ctx.ui.notify(`modelcontext: unknown or inactive instance ${only}`, "warning");
        return;
      }

      const lines: string[] = [];
      let shown = 0;
      let guessed = 0;
      for (const name of instancesToShow) {
        let rows = lastResolved.get(name);
        if (!rows) {
          // Not built yet (instance inactive at registration, or `--missing`
          // right after a profile switch): build it once, without touching the
          // caches, so the report is never a lie about what pi would register.
          const inst = instances[name];
          const result = inst ? await buildProviderConfig(name, inst, providers, secrets, { globalExcludes, limitsTable }) : undefined;
          rows = result?.resolved ?? [];
        }
        for (const row of rows ?? []) {
          if (missingOnly && row.source !== "fallback") continue;
          shown++;
          if (row.source === "fallback") guessed++;
          const mark = row.source === "fallback" ? "!" : row.fuzzy ? "~" : " ";
          const via = row.matched && row.matched !== row.id ? ` (${row.matched})` : "";
          lines.push(
            `${mark} ${name.padEnd(12)} ${row.id.padEnd(44)} ${String(row.context).padStart(8)} ${String(row.maxTokens).padStart(7)}  ${row.source}${via}`,
          );
        }
      }

      if (lines.length === 0) {
        ctx.ui.notify(missingOnly ? "modelcontext: nothing is falling back to the placeholder" : "modelcontext: no models registered", "info");
        return;
      }
      const header =
        `${shown} model(s), ${guessed} on the 128000 placeholder. ` +
        `Legend: (space)=stated, ~=guessed from the id, !=nobody knows.`;
      // One notify per line keeps it readable in pi's UI and copy-pasteable.
      ctx.ui.notify(header, "info");
      for (const line of lines) ctx.ui.notify(line, "info");
    },
  });
}
