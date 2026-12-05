import { existsSync } from "fs";
import {
  matchesSimpleGlob,
  normalizeV2Instances,
  normalizeV2Providers,
  type V2ModelRule,
} from "../ts-lib/v2-config";
import { yqGet, yqProviderDefault, yqToJson } from "../ts-lib/lib";

export interface CldModelPolicy {
  rules: V2ModelRule[];
  include: string[];
  exclude: string[];
  legacyExclude: string[];
}

export interface CldProviderConfig {
  version: 1 | 2;
  provider: string;
  secretId: string;
  baseUrl: string;
  modelsUrl: string;
  maxContextRefUrl: string;
  catalogVendor?: string;
  preferAlias: boolean;
  useAuthToken: boolean;
  staticModels: Record<string, string>;
  policy?: CldModelPolicy;
}

export interface CldModelChoice {
  name: string;
  id: string;
}

function parseDocument(file: string): any {
  if (!existsSync(file)) return {};
  return JSON.parse(yqToJson(file));
}

export function listConfiguredInstances(instancesYaml: string): string[] {
  const raw = parseDocument(instancesYaml);
  if (raw?.version === 2) return Object.keys(raw.instances ?? {});
  return Object.keys(raw ?? {}).filter((key) => !key.startsWith("_"));
}

export function loadCldProviderConfig(
  providersYaml: string,
  instancesYaml: string,
  instance: string,
): CldProviderConfig | undefined {
  const rawProviders = parseDocument(providersYaml);
  const rawInstances = parseDocument(instancesYaml);
  const providerVersion = rawProviders?.version === 2 ? 2 : 1;
  const instanceVersion = rawInstances?.version === 2 ? 2 : 1;
  if (providerVersion !== instanceVersion) {
    throw new Error(`provider/instance config versions must match (providers=v${providerVersion}, instances=v${instanceVersion})`);
  }

  if (providerVersion === 2) {
    const providers = normalizeV2Providers(rawProviders).providers;
    const instances = normalizeV2Instances(rawInstances, providers).instances;
    const inst = instances[instance];
    if (!inst) return undefined;
    const provider = providers[inst.provider_name];
    if (!inst.wires.includes("anthropic")) {
      throw new Error(`instance ${instance}: cld requires the anthropic wire to be enabled`);
    }
    const endpoint = provider.wires.anthropic;
    if (!endpoint) throw new Error(`provider ${inst.provider_name}: anthropic has no resolvable base_url`);
    return {
      version: 2,
      provider: inst.provider_name,
      secretId: inst.secret_key_name,
      baseUrl: endpoint.base_url,
      modelsUrl: provider.models_url ?? "",
      maxContextRefUrl: provider.catalog_url,
      catalogVendor: provider.catalog_vendor,
      preferAlias: provider.prefer_catalog_id,
      useAuthToken: endpoint.auth === "bearer",
      staticModels: Object.fromEntries(provider.models.map((rule) => [rule.publicId, rule.upstream])),
      policy: {
        rules: provider.models,
        include: inst.models.include,
        exclude: [...provider.model_exclude, ...inst.models.exclude],
        legacyExclude: inst.pi_models_exclude ?? [],
      },
    };
  }

  if (!yqGet(instancesYaml, instance)) return undefined;
  const provider = yqGet(instancesYaml, instance, '.provider_name // ""');
  if (!yqGet(providersYaml, provider, '.base_url // ""')) return undefined;
  return {
    version: 1,
    provider,
    secretId: yqGet(instancesYaml, instance, '.secret_key_name // ""'),
    baseUrl: yqGet(providersYaml, provider, ".base_url"),
    modelsUrl: yqGet(providersYaml, provider, '.models_url // ""'),
    maxContextRefUrl: yqProviderDefault(providersYaml, provider),
    catalogVendor: yqGet(providersYaml, provider, '.max_context_vendor // ""') || undefined,
    preferAlias: yqGet(providersYaml, provider, ".prefer_alias // false") === "true",
    useAuthToken: yqGet(providersYaml, provider, ".secret_use_as_auth_token // false") === "true",
    staticModels: {},
  };
}

function visibleByPatterns(name: string, upstream: string, policy: CldModelPolicy): boolean {
  const matches = (pattern: string) => matchesSimpleGlob(pattern, name) || matchesSimpleGlob(pattern, upstream);
  if (policy.include.length > 0 && !policy.include.some(matches)) return false;
  if (policy.exclude.some(matches)) return false;
  for (const pattern of policy.legacyExclude) {
    try {
      const regex = new RegExp(pattern);
      if (regex.test(name) || regex.test(upstream)) return false;
    } catch {
      // Pi reports invalid legacy regexes. cld ignores them here rather than
      // making model selection unavailable for every otherwise valid model.
    }
  }
  return true;
}

function choicesForRule(rule: V2ModelRule, policy: CldModelPolicy): CldModelChoice[] {
  if (!rule.visible || rule.context_window === 0) return [];
  if (rule.wires && !rule.wires.includes("anthropic")) return [];
  if (!visibleByPatterns(rule.publicId, rule.upstream, policy)) return [];
  const choices = [{ name: rule.publicId, id: rule.upstream }];
  if (rule.expose_upstream && rule.publicId !== rule.upstream &&
      visibleByPatterns(rule.upstream, rule.upstream, policy)) {
    choices.push({ name: rule.upstream, id: rule.upstream });
  }
  return choices;
}

/** Apply v2 aliases and visibility while retaining cld's existing contract:
 * name is the picker label and id is the official ID persisted for requests.
 */
export function cldModelChoices(upstreamIds: string[], policy: CldModelPolicy): CldModelChoice[] {
  const choices: CldModelChoice[] = [];
  for (const upstream of new Set(upstreamIds)) {
    const rules = policy.rules.filter((rule) => rule.upstream === upstream);
    if (rules.length === 0) {
      if (visibleByPatterns(upstream, upstream, policy)) choices.push({ name: upstream, id: upstream });
      continue;
    }
    for (const rule of rules) choices.push(...choicesForRule(rule, policy));
  }
  return choices.filter((choice, index) =>
    choices.findIndex((other) => other.name === choice.name && other.id === choice.id) === index,
  );
}

export function cldRuleForUpstream(policy: CldModelPolicy | undefined, upstream: string): V2ModelRule | undefined {
  return policy?.rules.find((rule) => rule.upstream === upstream);
}
