import type { ContextRefCatalog, LiveModel } from "../../ts-lib/lib";
import {
  getContextRef,
  resolveModelLimitsDetailed,
  type DetailedResolvedLimits,
  type FetchContextRefFn,
  type LimitsSource,
  type ModelLimitsTable,
} from "./contextRef";
import {
  compileModelExcludes,
  isExactExcluded,
  isModelExcluded,
} from "./config";
import { getModelIds, type FetchModelsFn } from "./models";
import { getSecret } from "./secrets";
import { createAliasPayloadStream } from "./alias-stream";
import {
  inputModalities,
  resolveCapabilities,
  type ResolvedCapabilities,
} from "../../ts-lib/capability";
import {
  matchesSimpleGlob,
  type V2Instance,
  type V2ModelRule,
  type V2Provider,
  type WireName,
} from "./v2-config";

export { matchesSimpleGlob } from "./v2-config";

const PI_API: Record<WireName, string> = {
  anthropic: "anthropic-messages",
  chat: "openai-completions",
  responses: "openai-responses",
};

const WIRE_SUFFIX: Record<WireName, string> = {
  anthropic: "anthropic",
  chat: "openai",
  responses: "responses",
};

const WIRE_LABEL: Record<WireName, string> = {
  anthropic: "Anthropic",
  chat: "Chat Completions",
  responses: "Responses",
};

const EMPTY_LIMITS_TABLE: ModelLimitsTable = { global: {}, byProvider: {}, warnings: [] };

export interface V2ResolvedRow {
  instance: string;
  id: string;
  upstream: string;
  context: number;
  maxTokens: number;
  source: LimitsSource;
  fuzzy: boolean;
  matched?: string;
  details: DetailedResolvedLimits;
  wires: WireName[];
}

export interface V2CatalogRow {
  instance: string;
  id: string;
  upstream: string;
  name: string;
  visible: boolean;
  reason: string;
  wires: WireName[];
  discovery: string;
  details?: DetailedResolvedLimits;
}

export interface V2BuildResult {
  warning?: string;
  registrations?: Array<{ id: string; config: Record<string, unknown> }>;
  resolved?: V2ResolvedRow[];
  catalog?: V2CatalogRow[];
}

export interface V2BuildOptions {
  cacheDir: string;
  force?: boolean;
  globalExcludes?: string[];
  limitsTable?: ModelLimitsTable;
  fetchFn?: FetchModelsFn;
  contextRefFetchFn?: FetchContextRefFn;
  getSecretFn?: typeof getSecret;
  reservedProviderId?: boolean;
}

interface Candidate {
  rule: V2ModelRule;
  live: LiveModel;
}

interface VisibleCandidate extends Candidate {
  details: DetailedResolvedLimits;
  caps: ResolvedCapabilities;
  wires: WireName[];
}

function defaultRule(upstream: string): V2ModelRule {
  return {
    publicId: upstream,
    upstream,
    name: upstream,
    visible: true,
    expose_upstream: false,
  };
}

/** Expand one discovered upstream model into its configured public aliases. */
export function expandV2Model(model: LiveModel, rules: V2ModelRule[]): Candidate[] {
  const matching = rules.filter((rule) => rule.upstream === model.id);
  if (matching.length === 0) return [{ rule: defaultRule(model.id), live: model }];
  const expanded = matching.map((rule) => ({ rule, live: model }));
  for (const rule of matching) {
    if (rule.expose_upstream && rule.publicId !== rule.upstream) {
      expanded.push({
        rule: { ...rule, publicId: rule.upstream, name: rule.upstream, expose_upstream: false },
        live: model,
      });
    }
  }
  return expanded;
}

function matchesAny(patterns: string[], candidate: Candidate): string | undefined {
  return patterns.find((pattern) =>
    matchesSimpleGlob(pattern, candidate.rule.publicId) || matchesSimpleGlob(pattern, candidate.rule.upstream),
  );
}

export function v2ProviderRegistrationId(
  instanceName: string,
  wire: WireName,
  primaryWire: WireName | undefined,
  reserved = false,
): string {
  if (reserved) return `dotc-${instanceName}-${wire}`;
  if (primaryWire !== undefined && wire === primaryWire) return instanceName;
  return `${instanceName}-${WIRE_SUFFIX[wire]}`;
}

function modelConfig(candidate: VisibleCandidate, caps: ResolvedCapabilities) {
  const { rule, details } = candidate;
  const fuzzy = details.context.fuzzy || details.output.fuzzy;
  return {
    id: rule.publicId,
    name: fuzzy ? `${rule.name} ~` : rule.name,
    reasoning: caps.reasoning.value,
    input: inputModalities(caps),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: details.context.value,
    maxTokens: details.output.value,
  };
}

function hiddenCatalogRow(
  instanceName: string,
  candidate: Candidate,
  reason: string,
  discovery: string,
  wires: WireName[] = [],
): V2CatalogRow {
  return {
    instance: instanceName,
    id: candidate.rule.publicId,
    upstream: candidate.rule.upstream,
    name: candidate.rule.name,
    visible: false,
    reason,
    wires,
    discovery,
  };
}

export async function buildV2ProviderConfig(
  instanceName: string,
  inst: V2Instance,
  provider: V2Provider,
  opts: V2BuildOptions,
): Promise<V2BuildResult> {
  const getSecretFn = opts.getSecretFn ?? getSecret;
  const secret = getSecretFn(inst.secret_key_name);
  if (!secret.ok) {
    return { warning: `instance ${instanceName}: could not retrieve secret for ${inst.secret_key_name || "(unset)"}` };
  }

  const staticIds = [...new Set(provider.models.map((rule) => rule.upstream))];
  const discoveryBase = provider.super_base_url
    ?? provider.wires[inst.primary_wire ?? inst.wires[0]]?.base_url
    ?? "";
  const discovered = await getModelIds(instanceName, discoveryBase, provider.models_url, secret.value, {
    cacheDir: opts.cacheDir,
    force: opts.force,
    fetchFn: opts.fetchFn,
    staticIds,
  });

  let catalog: ContextRefCatalog | undefined;
  let contextRefWarning: string | undefined;
  if (provider.catalog_url) {
    const ref = await getContextRef(provider.catalog_url, {
      cacheDir: opts.cacheDir,
      force: opts.force,
      fetchFn: opts.contextRefFetchFn,
    });
    contextRefWarning = ref.warning;
    catalog = ref.catalog;
  }

  const warnings = [discovered.warning, contextRefWarning].filter(Boolean) as string[];
  const { regexes: legacyExcludes, invalid } = compileModelExcludes(inst.pi_models_exclude);
  if (invalid.length) warnings.push(`instance ${instanceName}: invalid pi_models_exclude patterns ignored: ${invalid.join(", ")}`);

  const candidates = discovered.models.flatMap((model) => expandV2Model(model, provider.models));
  const visible: VisibleCandidate[] = [];
  const catalogRows: V2CatalogRow[] = [];
  const seenPublicIds = new Map<string, string>();

  for (const candidate of candidates) {
    const { rule } = candidate;
    const previousUpstream = seenPublicIds.get(rule.publicId);
    if (previousUpstream && previousUpstream !== rule.upstream) {
      const reason = `public-id-collision:${previousUpstream}`;
      catalogRows.push(hiddenCatalogRow(instanceName, candidate, reason, discovered.source));
      warnings.push(`instance ${instanceName}: public model id ${rule.publicId} maps to both ${previousUpstream} and ${rule.upstream}; latter hidden`);
      continue;
    }
    seenPublicIds.set(rule.publicId, rule.upstream);

    if (!rule.visible) {
      catalogRows.push(hiddenCatalogRow(instanceName, candidate, "provider-visible-false", discovered.source));
      continue;
    }
    if (rule.context_window === 0) {
      catalogRows.push(hiddenCatalogRow(instanceName, candidate, "non-chat", discovered.source));
      continue;
    }
    const providerExcluded = matchesAny(provider.model_exclude, candidate);
    if (providerExcluded) {
      catalogRows.push(hiddenCatalogRow(instanceName, candidate, `provider-excluded:${providerExcluded}`, discovered.source));
      continue;
    }
    if (inst.models.include.length > 0 && !matchesAny(inst.models.include, candidate)) {
      catalogRows.push(hiddenCatalogRow(instanceName, candidate, "not-included", discovered.source));
      continue;
    }
    const excluded = matchesAny(inst.models.exclude, candidate);
    if (excluded) {
      catalogRows.push(hiddenCatalogRow(instanceName, candidate, `excluded:${excluded}`, discovered.source));
      continue;
    }
    if (isModelExcluded(rule.publicId, legacyExcludes) || isModelExcluded(rule.upstream, legacyExcludes)) {
      catalogRows.push(hiddenCatalogRow(instanceName, candidate, "pi-models-exclude", discovered.source));
      continue;
    }
    if (isExactExcluded(rule.publicId, opts.globalExcludes ?? []) || isExactExcluded(rule.upstream, opts.globalExcludes ?? [])) {
      catalogRows.push(hiddenCatalogRow(instanceName, candidate, "global-exclude", discovered.source));
      continue;
    }

    const inheritedWires = provider.wire_selection === "legacy-model-name"
      ? (/^(gpt|codex)/i.test(rule.upstream) ? ["chat" as const] : ["anthropic" as const])
      : inst.wires;
    const wires = inst.wires.filter((wire) =>
      rule.wires ? rule.wires.includes(wire) : inheritedWires.includes(wire),
    );
    if (wires.length === 0) {
      catalogRows.push(hiddenCatalogRow(instanceName, candidate, "no-enabled-wire", discovered.source));
      continue;
    }

    const caps = resolveCapabilities(rule.upstream, {
      catalog,
      catalogVendor: provider.catalog_vendor,
      catalogId: rule.catalog_id,
      explicit: {
        image: rule.image_input,
        reasoning: rule.reasoning,
      },
      live: { image: candidate.live.images, reasoning: candidate.live.reasoning },
    });
    const details = resolveModelLimitsDetailed(rule.upstream, {
      table: opts.limitsTable ?? EMPTY_LIMITS_TABLE,
      provider: provider.key,
      catalog,
      catalogVendor: provider.catalog_vendor,
      preferAlias: provider.prefer_catalog_id,
      live: { context: candidate.live.contextWindow, output: candidate.live.maxTokens },
      directOverride: { context: rule.context_window, output: rule.max_output_tokens },
      catalogId: rule.catalog_id,
    });
    if (details.context.value === 0) {
      catalogRows.push({ ...hiddenCatalogRow(instanceName, candidate, "non-chat", discovered.source, wires), details });
      continue;
    }
    const visibleCandidate = { ...candidate, details, caps, wires };
    visible.push(visibleCandidate);
    catalogRows.push({
      instance: instanceName,
      id: rule.publicId,
      upstream: rule.upstream,
      name: rule.name,
      visible: true,
      reason: "registered",
      wires,
      discovery: discovered.source,
      details,
    });
  }

  const registrations = inst.wires.flatMap((wire) => {
    const groupModels = visible.filter((candidate) => candidate.wires.includes(wire));
    if (groupModels.length === 0) return [];
    const endpoint = provider.wires[wire];
    if (!endpoint) return [];
    const aliases = Object.fromEntries(
      groupModels
        .filter((candidate) => candidate.rule.publicId !== candidate.rule.upstream)
        .map((candidate) => [candidate.rule.publicId, candidate.rule.upstream]),
    );
    const hasAliases = Object.keys(aliases).length > 0;
    const registrationId = v2ProviderRegistrationId(instanceName, wire, inst.primary_wire, opts.reservedProviderId);
    return [{
      id: registrationId,
      config: {
        name: inst.wires.length === 1 || wire === inst.primary_wire
          ? provider.name
          : `${provider.name} (${WIRE_LABEL[wire]})`,
        baseUrl: endpoint.base_url,
        apiKey: secret.value,
        api: PI_API[wire],
        authHeader: endpoint.auth === "bearer",
        models: groupModels.map((candidate) => modelConfig(candidate, candidate.caps)),
        ...(hasAliases ? { streamSimple: createAliasPayloadStream(aliases) } : {}),
      },
    }];
  });

  const resolved = visible.map((candidate) => ({
    instance: instanceName,
    id: candidate.rule.publicId,
    upstream: candidate.rule.upstream,
    context: candidate.details.context.value,
    maxTokens: candidate.details.output.value,
    source: candidate.details.context.source,
    fuzzy: candidate.details.context.fuzzy || candidate.details.output.fuzzy,
    matched: candidate.details.context.matched ?? candidate.details.output.matched,
    details: candidate.details,
    wires: candidate.wires,
  }));

  return {
    warning: warnings.join("; ") || undefined,
    registrations,
    resolved,
    catalog: catalogRows,
  };
}
