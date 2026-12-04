import { readFileSync } from "fs";
import { parse } from "yaml";
import { resolveProviderDefault } from "../../ts-lib/lib";

export interface ProviderEntry {
  name?: string;
  base_url: string;
  base_url_v1?: string;
  models_url?: string;
  secret_use_as_auth_token?: boolean;
  models?: Record<string, string>;
  // URL to a models.dev-shaped catalog (`{ [vendor]: { models: { [id]: { limit
  // : { context, output } } } } }`) used to correct context/output-token
  // limits for models whose own /models listing doesn't publish them - see
  // cld-ts/lib.ts's parseContextRefCatalog/lookupContextRef and index.ts's
  // toModelConfigs.
  max_context_ref?: string;
  // Which vendor subtree of that catalog to trust for this provider
  // ("tencent-token-plan"). The same id is listed by dozens of resellers with
  // slightly different numbers; the platform's own subtree is authoritative.
  // Falls back to the mode across all vendors when unset. See ts-lib/limits.ts.
  max_context_vendor?: string;
  // Make `alias` entries in model_limits.yaml beat the live /models value for
  // this provider. Off by default: an alias is a lookup aid, and the live
  // listing is the platform's report for this very key.
  prefer_alias?: boolean;
}

export interface InstanceEntry {
  provider_name: string;
  secret_key_name: string;
  pi_profile?: string[];
  // Regex patterns matched against model ids; matching models are excluded
  // from pi's model list at registration time (applies to live fetch, cache
  // and the static providers.yaml fallback alike, since filtering happens
  // after getModelIds). Invalid patterns are ignored with a warning.
  pi_models_exclude?: string[];
}

export function compileModelExcludes(patterns?: string[]): { regexes: RegExp[]; invalid: string[] } {
  const regexes: RegExp[] = [];
  const invalid: string[] = [];
  for (const pattern of patterns ?? []) {
    try {
      regexes.push(new RegExp(pattern));
    } catch {
      invalid.push(pattern);
    }
  }
  return { regexes, invalid };
}

export function isModelExcluded(id: string, regexes: RegExp[]): boolean {
  return regexes.some((re) => re.test(id));
}

// config.yaml (optional, lives next to the extension): a global
// `exclude_models` list of exact model ids (generated from `pi
// --list-models`) applied to every instance on top of any per-instance
// pi_models_exclude regexes. Missing file = no excludes (unlike
// providers.yaml, which must exist).
export function loadExcludeModels(filePath: string): string[] {
  try {
    const parsed: { exclude_models?: unknown } = parse(readFileSync(filePath, "utf8")) ?? {};
    return Array.isArray(parsed.exclude_models)
      ? parsed.exclude_models.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

// Exact-match semantics for exclude_models entries. Ids were copied from
// `pi --list-models`, so some entries carry api/vendor prefixes (e.g.
// "anthropic/deepseek/deepseek-v4.1-flash-1017[1m]") while others are bare
// ids: a model matches when id === entry, the id ends with "/"+entry, or
// the entry ends with "/"+id. Deliberately NOT regex - entries contain
// regex-significant characters like `[1m]`.
export function isExactExcluded(id: string, entries: string[]): boolean {
  return entries.some((entry) => entry === id || id.endsWith(`/${entry}`) || entry.endsWith(`/${id}`));
}

export function isInstanceInProfile(
  inst: InstanceEntry,
  activeProfile = process.env.PI_PROFILE?.trim() || "default",
): boolean {
  let profiles: string[];
  if (Array.isArray(inst.pi_profile)) {
    profiles = inst.pi_profile;
  } else if (typeof inst.pi_profile === "string") {
    profiles = [inst.pi_profile];
  } else {
    profiles = ["default"];
  }
  return profiles.includes(activeProfile) || profiles.includes("*");
}

// providers.yaml top-level `defaults:` block. Exactly one key is recognised -
// see resolveProviderDefault in ts-lib/lib.ts for why this is not a general
// inheritance mechanism.
export interface ProviderDefaults {
  max_context_ref?: string;
}

export interface ProvidersConfig {
  defaults: ProviderDefaults;
  providers: Record<string, ProviderEntry>;
}

// `defaults` is a reserved top-level key, not a provider, so it is stripped
// out here: everything downstream (including `/modelcontext`) treats
// loadProviders' result as "provider name -> entry", and a provider literally
// named `defaults` would otherwise be registered as an instance target.
export function loadProvidersConfig(filePath: string): ProvidersConfig {
  const raw: Record<string, any> = parse(readFileSync(filePath, "utf8")) ?? {};
  const defaults: ProviderDefaults = {};
  const providers: Record<string, ProviderEntry> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "defaults") {
      if (typeof value?.max_context_ref === "string") defaults.max_context_ref = value.max_context_ref;
    } else {
      providers[key] = value as ProviderEntry;
    }
  }
  return { defaults, providers };
}

// Convenience view that applies `defaults` to every provider, so callers keep
// reading `provider.max_context_ref` and do not need to know where the value
// came from. An explicit `max_context_ref: ""` survives as "" (opted out);
// resolveProviderDefault's hasOwnProperty check is what makes that possible.
export function loadProviders(filePath: string): Record<string, ProviderEntry> {
  const { defaults, providers } = loadProvidersConfig(filePath);
  for (const entry of Object.values(providers)) {
    const resolved = resolveProviderDefault(defaults as Record<string, unknown>, entry as unknown as Record<string, unknown>);
    if (resolved !== undefined) entry.max_context_ref = resolved;
  }
  return providers;
}

export function loadInstances(filePath: string): Record<string, InstanceEntry> {
  return parse(readFileSync(filePath, "utf8")) ?? {};
}

// Ported 1:1 from pi.sh's pi_infer_api() bash case statement.
export function inferApi(baseUrl: string): "anthropic-messages" | "openai-completions" {
  const anthropicSuffixes = ["/anthropic", "/apps/anthropic", "/coding", "/coding/"];
  const openaiSuffixes = ["/v1", "/api/v1", "/compatible", "/completions", "/openai/v1"];
  if (anthropicSuffixes.some((s) => baseUrl.endsWith(s)) || baseUrl.includes("minimaxi.com/anthropic")) {
    return "anthropic-messages";
  }
  if (openaiSuffixes.some((s) => baseUrl.endsWith(s)) || baseUrl.includes("openrouter.ai")) {
    return "openai-completions";
  }
  return "anthropic-messages";
}

// Cross-machine yaml path resolvers live in ts-lib/lib.ts; re-exported here
// so index.ts (pi's extension entry point) never runtime-imports from
// ../../ts-lib/lib directly - see the comment in contextRef.ts.
export {
  resolveInstancesConfig,
  resolveInstancesYaml,
  resolveModelLimitsConfig,
  resolveModelLimitsYaml,
  resolveProvidersConfig,
  resolveProvidersYaml,
} from "../../ts-lib/lib";

// The `defaults:` resolution rule is shared with cld (which expresses it in yq
// instead), so it lives in ts-lib and is re-exported from here for the same
// reason as the path resolvers above.
export { resolveProviderDefault } from "../../ts-lib/lib";
