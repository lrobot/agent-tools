export const WIRE_NAMES = ["anthropic", "chat", "responses"] as const;
export type WireName = (typeof WIRE_NAMES)[number];
export type WireAuth = "x-api-key" | "bearer";

export const DEFAULT_CATALOG_URL = "https://models.dev/api.json";

export interface V2WireEndpoint {
  base_url: string;
  auth: WireAuth;
}

export interface V2ModelRule {
  publicId: string;
  upstream: string;
  name: string;
  wires?: WireName[];
  catalog_id?: string;
  context_window?: number;
  max_output_tokens?: number;
  reasoning?: boolean;
  image_input?: boolean;
  visible: boolean;
  expose_upstream: boolean;
}

export interface V2Provider {
  key: string;
  name: string;
  super_base_url?: string;
  models_url?: string;
  supported_wires: WireName[];
  default_wires?: WireName[];
  wire_selection: "inherit" | "legacy-model-name";
  wires: Partial<Record<WireName, V2WireEndpoint>>;
  catalog_url: string;
  catalog_vendor?: string;
  prefer_catalog_id: boolean;
  model_exclude: string[];
  models: V2ModelRule[];
}

export interface V2ProvidersDocument {
  version: 2;
  providers: Record<string, V2Provider>;
}

export interface V2ModelFilter {
  include: string[];
  exclude: string[];
}

export interface V2Instance {
  provider_name: string;
  secret_key_name: string;
  pi_profile: string[];
  wires: WireName[];
  primary_wire?: WireName;
  models: V2ModelFilter;
  pi_models_exclude?: string[];
}

export interface V2InstancesDocument {
  version: 2;
  instances: Record<string, V2Instance>;
}

type RawObject = Record<string, any>;

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

export function matchesSimpleGlob(pattern: string, value: string): boolean {
  const expression = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${expression}$`).test(value);
}

function isObject(value: unknown): value is RawObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, where: string): RawObject {
  if (!isObject(value)) throw new ConfigValidationError(`${where}: expected a table/object`);
  return value;
}

function checkKeys(raw: RawObject, allowed: string[], where: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(raw)) {
    if (!allowedSet.has(key) && !key.startsWith("x-")) {
      throw new ConfigValidationError(`${where}: unknown key "${key}"`);
    }
  }
}

function optionalString(raw: RawObject, key: string, where: string): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ConfigValidationError(`${where}.${key}: expected a string`);
  return value;
}

function requiredString(raw: RawObject, key: string, where: string): string {
  const value = optionalString(raw, key, where);
  if (!value?.trim()) throw new ConfigValidationError(`${where}.${key}: expected a non-empty string`);
  return value.trim();
}

function optionalBoolean(raw: RawObject, key: string, where: string): boolean | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new ConfigValidationError(`${where}.${key}: expected a boolean`);
  return value;
}

function optionalLimit(raw: RawObject, key: string, where: string): number | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ConfigValidationError(`${where}.${key}: expected a non-negative finite number`);
  }
  return value;
}

function stringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ConfigValidationError(`${where}: expected an array of strings`);
  }
  return [...value];
}

function wireArray(value: unknown, where: string): WireName[] {
  const entries = stringArray(value, where);
  const result: WireName[] = [];
  for (const entry of entries) {
    if (!WIRE_NAMES.includes(entry as WireName)) {
      throw new ConfigValidationError(`${where}: unknown wire "${entry}"; expected ${WIRE_NAMES.join(", ")}`);
    }
    if (result.includes(entry as WireName)) {
      throw new ConfigValidationError(`${where}: duplicate wire "${entry}"`);
    }
    result.push(entry as WireName);
  }
  return result;
}

function normalizeSuperBaseUrl(value: string | undefined, where: string): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().replace(/\/+$/, "");
  if (!normalized) throw new ConfigValidationError(`${where}: must not be empty`);
  return normalized;
}

function normalizeModel(publicId: string, rawValue: unknown, where: string): V2ModelRule {
  const raw = typeof rawValue === "string" ? { upstream: rawValue } : requireObject(rawValue, where);
  if (typeof rawValue === "string" && !rawValue.trim()) {
    throw new ConfigValidationError(`${where}: upstream must not be empty`);
  }
  checkKeys(
    raw,
    [
      "upstream",
      "name",
      "wires",
      "catalog_id",
      "context_window",
      "max_output_tokens",
      "reasoning",
      "image_input",
      "visible",
      "expose_upstream",
    ],
    where,
  );
  const upstream = raw.upstream === undefined ? publicId : requiredString(raw, "upstream", where);
  return {
    publicId,
    upstream,
    name: optionalString(raw, "name", where) ?? publicId,
    wires: raw.wires === undefined ? undefined : wireArray(raw.wires, `${where}.wires`),
    catalog_id: optionalString(raw, "catalog_id", where),
    context_window: optionalLimit(raw, "context_window", where),
    max_output_tokens: optionalLimit(raw, "max_output_tokens", where),
    reasoning: optionalBoolean(raw, "reasoning", where),
    image_input: optionalBoolean(raw, "image_input", where),
    visible: optionalBoolean(raw, "visible", where) ?? true,
    expose_upstream: optionalBoolean(raw, "expose_upstream", where) ?? false,
  };
}

function normalizeProvider(
  key: string,
  rawValue: unknown,
  defaults: RawObject,
): V2Provider {
  const where = `providers.${key}`;
  const raw = requireObject(rawValue, where);
  checkKeys(
    raw,
    [
      "name",
      "super_base_url",
      "models_url",
      "supported_wires",
      "default_wires",
      "wire_selection",
      "wires",
      "catalog_url",
      "catalog_vendor",
      "prefer_catalog_id",
      "models",
    ],
    where,
  );

  const superBaseUrl = normalizeSuperBaseUrl(optionalString(raw, "super_base_url", where), `${where}.super_base_url`);
  const rawWires = raw.wires === undefined ? {} : requireObject(raw.wires, `${where}.wires`);
  checkKeys(rawWires, [...WIRE_NAMES], `${where}.wires`);
  const endpoints: Partial<Record<WireName, V2WireEndpoint>> = {};

  for (const wire of WIRE_NAMES) {
    const rawEndpointValue = rawWires[wire];
    const rawEndpoint = rawEndpointValue === undefined ? {} : requireObject(rawEndpointValue, `${where}.wires.${wire}`);
    checkKeys(rawEndpoint, ["base_url", "auth"], `${where}.wires.${wire}`);
    const derivedBase = superBaseUrl ? (wire === "anthropic" ? superBaseUrl : `${superBaseUrl}/v1`) : undefined;
    const baseUrl = optionalString(rawEndpoint, "base_url", `${where}.wires.${wire}`) ?? derivedBase;
    if (!baseUrl) continue;
    const trimmedBaseUrl = baseUrl.replace(/\/+$/, "");
    const operationPath = wire === "anthropic"
      ? "/v1/messages"
      : wire === "chat"
        ? "/chat/completions"
        : "/responses";
    if (trimmedBaseUrl.endsWith(operationPath)) {
      const suggestedBase = trimmedBaseUrl.slice(0, -operationPath.length);
      throw new ConfigValidationError(
        `${where}.wires.${wire}.base_url: expected a base URL, not the final operation URL; use "${suggestedBase}" (Pi appends ${operationPath})`,
      );
    }
    const auth = optionalString(rawEndpoint, "auth", `${where}.wires.${wire}`) ?? (wire === "anthropic" ? "x-api-key" : "bearer");
    if (auth !== "x-api-key" && auth !== "bearer") {
      throw new ConfigValidationError(`${where}.wires.${wire}.auth: expected x-api-key or bearer`);
    }
    if (wire !== "anthropic" && auth !== "bearer") {
      throw new ConfigValidationError(`${where}.wires.${wire}.auth: OpenAI wires require bearer auth`);
    }
    endpoints[wire] = { base_url: trimmedBaseUrl, auth };
  }

  const resolvableWires = WIRE_NAMES.filter((wire) => endpoints[wire] !== undefined);
  const supported = raw.supported_wires === undefined
    ? defaults.supported_wires === undefined
      ? resolvableWires
      : wireArray(defaults.supported_wires, "defaults.supported_wires")
        .filter((wire) => resolvableWires.includes(wire))
    : wireArray(raw.supported_wires, `${where}.supported_wires`);
  if (supported.length === 0) throw new ConfigValidationError(`${where}: no supported wires have a resolvable base_url`);
  for (const wire of supported) {
    if (!endpoints[wire]) {
      throw new ConfigValidationError(`${where}.supported_wires: ${wire} has no base_url and cannot be derived`);
    }
  }

  const defaultWires = raw.default_wires === undefined
    ? undefined
    : wireArray(raw.default_wires, `${where}.default_wires`);
  const inheritedDefaultWires = raw.default_wires === undefined && defaults.default_wires !== undefined
    ? wireArray(defaults.default_wires, "defaults.default_wires").filter((wire) => supported.includes(wire))
    : defaultWires;
  const effectiveDefaultWires = inheritedDefaultWires?.length ? inheritedDefaultWires : undefined;
  const wireSelection = optionalString(raw, "wire_selection", where)
    ?? optionalString(defaults, "wire_selection", "defaults")
    ?? "inherit";
  if (wireSelection !== "inherit" && wireSelection !== "legacy-model-name") {
    throw new ConfigValidationError(`${where}.wire_selection: expected inherit or legacy-model-name`);
  }
  if (defaultWires?.length === 0) throw new ConfigValidationError(`${where}.default_wires: must not be empty`);
  for (const wire of defaultWires ?? []) {
    if (!supported.includes(wire)) {
      throw new ConfigValidationError(`${where}.default_wires: ${wire} is not in supported_wires`);
    }
  }

  const rawModels = raw.models === undefined ? {} : requireObject(raw.models, `${where}.models`);
  const modelExclude = rawModels.exclude === undefined
    ? []
    : stringArray(rawModels.exclude, `${where}.models.exclude`);
  const models = Object.entries(rawModels)
    .filter(([publicId]) => publicId !== "exclude")
    .map(([publicId, value]) =>
      normalizeModel(publicId, value, `${where}.models["${publicId}"]`),
    );
  for (const model of models) {
    for (const wire of model.wires ?? []) {
      if (!supported.includes(wire)) {
        throw new ConfigValidationError(
          `${where}.models["${model.publicId}"].wires: ${wire} is not in provider supported_wires`,
        );
      }
    }
  }

  return {
    key,
    name: optionalString(raw, "name", where) ?? key,
    super_base_url: superBaseUrl,
    models_url: optionalString(raw, "models_url", where) ?? (superBaseUrl ? `${superBaseUrl}/v1/models` : undefined),
    supported_wires: supported,
    default_wires: effectiveDefaultWires,
    wire_selection: wireSelection,
    wires: endpoints,
    catalog_url: optionalString(raw, "catalog_url", where)
      ?? optionalString(defaults, "catalog_url", "defaults")
      ?? DEFAULT_CATALOG_URL,
    catalog_vendor: optionalString(raw, "catalog_vendor", where),
    prefer_catalog_id: optionalBoolean(raw, "prefer_catalog_id", where) ?? false,
    model_exclude: modelExclude,
    models,
  };
}

export function normalizeV2Providers(rawValue: unknown): V2ProvidersDocument {
  const raw = requireObject(rawValue, "providers config");
  if (raw.version !== 2) throw new ConfigValidationError("providers config: version must be 2");
  checkKeys(raw, ["version", "defaults", "providers"], "providers config");
  const defaults = raw.defaults === undefined ? {} : requireObject(raw.defaults, "defaults");
  checkKeys(defaults, ["catalog_url", "wire_selection", "default_wires", "supported_wires"], "defaults");
  if (defaults.supported_wires !== undefined) {
    if (wireArray(defaults.supported_wires, "defaults.supported_wires").length === 0) {
      throw new ConfigValidationError("defaults.supported_wires: must not be empty");
    }
  }
  if (defaults.default_wires !== undefined) {
    if (wireArray(defaults.default_wires, "defaults.default_wires").length === 0) {
      throw new ConfigValidationError("defaults.default_wires: must not be empty");
    }
  }
  const rawProviders = requireObject(raw.providers, "providers");
  const providers = Object.fromEntries(
    Object.entries(rawProviders).map(([key, value]) => [key, normalizeProvider(key, value, defaults)]),
  );
  return { version: 2, providers };
}

function enabledWiresFromBooleans(rawValue: unknown, where: string): WireName[] {
  const raw = requireObject(rawValue, where);
  checkKeys(raw, [...WIRE_NAMES], where);
  for (const [wire, enabled] of Object.entries(raw)) {
    if (typeof enabled !== "boolean") throw new ConfigValidationError(`${where}.${wire}: expected a boolean`);
  }
  return WIRE_NAMES.filter((wire) => raw[wire] === true);
}

export function normalizeV2Instances(
  rawValue: unknown,
  providers: Record<string, V2Provider>,
): V2InstancesDocument {
  const raw = requireObject(rawValue, "instances config");
  if (raw.version !== 2) throw new ConfigValidationError("instances config: version must be 2");
  checkKeys(raw, ["version", "instances"], "instances config");
  const rawInstances = requireObject(raw.instances, "instances");
  const instances: Record<string, V2Instance> = {};

  for (const [name, value] of Object.entries(rawInstances)) {
    const where = `instances.${name}`;
    const entry = requireObject(value, where);
    checkKeys(
      entry,
      ["provider_name", "secret_key_name", "pi_profile", "wires", "wire_enabled", "primary_wire", "models", "pi_models_exclude"],
      where,
    );
    const providerName = requiredString(entry, "provider_name", where);
    const provider = providers[providerName];
    if (!provider) throw new ConfigValidationError(`${where}.provider_name: unknown provider "${providerName}"`);
    if (entry.wires !== undefined && entry.wire_enabled !== undefined) {
      throw new ConfigValidationError(`${where}: wires and wire_enabled are mutually exclusive`);
    }

    let wires: WireName[];
    if (entry.wires !== undefined) wires = wireArray(entry.wires, `${where}.wires`);
    else if (entry.wire_enabled !== undefined) wires = enabledWiresFromBooleans(entry.wire_enabled, `${where}.wire_enabled`);
    else if (provider.default_wires) wires = [...provider.default_wires];
    else if (provider.supported_wires.length === 1) wires = [...provider.supported_wires];
    else {
      throw new ConfigValidationError(
        `${where}.wires: required for a multi-wire provider without default_wires`,
      );
    }
    if (wires.length === 0) throw new ConfigValidationError(`${where}.wires: at least one wire must be enabled`);
    for (const wire of wires) {
      if (!provider.supported_wires.includes(wire)) {
        throw new ConfigValidationError(`${where}.wires: ${wire} is not supported by provider ${providerName}`);
      }
    }

    const primaryWire = entry.primary_wire === undefined
      ? undefined
      : requiredString(entry, "primary_wire", where) as WireName;
    if (primaryWire !== undefined && (!WIRE_NAMES.includes(primaryWire) || !wires.includes(primaryWire))) {
      throw new ConfigValidationError(`${where}.primary_wire: must be one of the enabled wires`);
    }

    const rawFilter = entry.models === undefined ? {} : requireObject(entry.models, `${where}.models`);
    checkKeys(rawFilter, ["include", "exclude"], `${where}.models`);
    const profiles = entry.pi_profile === undefined
      ? ["default"]
      : typeof entry.pi_profile === "string"
        ? [entry.pi_profile]
        : stringArray(entry.pi_profile, `${where}.pi_profile`);

    instances[name] = {
      provider_name: providerName,
      secret_key_name: requiredString(entry, "secret_key_name", where),
      pi_profile: profiles,
      wires,
      primary_wire: primaryWire,
      models: {
        include: rawFilter.include === undefined ? [] : stringArray(rawFilter.include, `${where}.models.include`),
        exclude: rawFilter.exclude === undefined ? [] : stringArray(rawFilter.exclude, `${where}.models.exclude`),
      },
      pi_models_exclude: entry.pi_models_exclude === undefined
        ? undefined
        : stringArray(entry.pi_models_exclude, `${where}.pi_models_exclude`),
    };
  }
  return { version: 2, instances };
}