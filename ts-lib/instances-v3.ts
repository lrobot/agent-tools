// instances-v3.ts: `version = 3` instance config.
//
// v3 removes providers.toml. An instance names an API *type* plus its own base
// URL, and the type supplies every endpoint. Model metadata stays here too,
// because it describes what THIS key actually serves:
//
//   [instances.gzlangze]
//   type = "tm"
//   base_url = "https://token.gzlangze.cn"
//   secret_key_name = "gzlangze"
//   wires = ["anthropic", "chat", "responses"]
//
//   [instances.gzlangze.models_exclude]
//   patterns = ["cosyvoice-*"]
//
//   [instances.gzlangze.models."cmcc-dsv41017-free"]
//   model_catalog = "deepseek/deepseek-v4.1-flash"
//
// `models.<id>` keys are the model IDs sent to the gateway and shown in Pi.
// They are never rewritten; `model_catalog` only says where to read context /
// output / image / reasoning from when this ID is absent or wrong in the
// catalog. Renaming models is explicitly out of scope.
import {
  ConfigValidationError,
  matchesSimpleGlob,
  normalizeV2Instances,
  WIRE_NAMES,
  type V2Instance,
  type V2Provider,
  type WireName,
} from "./v2-config";
import {
  deriveProvider,
  normalizeProviderTypes,
  type ProviderTypesDocument,
} from "./provider-types";

type RawObject = Record<string, any>;

export interface V3ModelEntry {
  /** Public id == wire id. Present for symmetry with the key. */
  id: string;
  model_catalog?: string;
  context_window?: number;
  max_output_tokens?: number;
  image_input?: boolean;
  reasoning?: boolean;
  visible?: boolean;
}

export interface V3Instance {
  name: string;
  type: string;
  baseUrl: string;
  anthropicBase?: string;
  secretKeyName: string;
  piProfile: string[];
  wires: WireName[];
  primaryWire?: WireName;
  modelsInclude: string[];
  modelsExclude: string[];
  legacyExclude?: string[];
  models: V3ModelEntry[];
  /**
   * Auth for the anthropic wire, overriding the type default. Some gateways
   * want Bearer rather than x-api-key, and saying so here is clearer than a
   * nested override table for the common case.
   */
  auth?: "x-api-key" | "bearer";
  /** Per-field endpoint overrides applied on top of the type. */
  override: Partial<Record<WireName, { base_url?: string; auth?: "x-api-key" | "bearer" }>>;
  overrideModelsUrl?: string;
}

export interface V3InstancesDocument {
  version: 3;
  instances: Record<string, V3Instance>;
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

function requiredString(raw: RawObject, key: string, where: string): string {
  const value = raw[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new ConfigValidationError(`${where}.${key}: expected a non-empty string`);
  }
  return value.trim();
}

function optionalString(raw: RawObject, key: string, where: string): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ConfigValidationError(`${where}.${key}: expected a string`);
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
      throw new ConfigValidationError(`${where}: unknown wire "${entry}"`);
    }
    if (!result.includes(entry as WireName)) result.push(entry as WireName);
  }
  return result;
}

function optionalLimit(raw: RawObject, key: string, where: string): number | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ConfigValidationError(`${where}.${key}: expected a non-negative number`);
  }
  return value;
}

const MODEL_ENTRY_KEYS = [
  "model_catalog",
  "context_window",
  "max_output_tokens",
  "image_input",
  "reasoning",
  "visible",
];

function normalizeModels(rawModels: RawObject | undefined, where: string): V3ModelEntry[] {
  if (!rawModels) return [];
  const entries: V3ModelEntry[] = [];
  for (const [id, value] of Object.entries(rawModels)) {
    // `exclude` / `include` are filter keys, not models.
    if (id === "exclude" || id === "include") continue;
    const at = `${where}.models["${id}"]`;
    const raw = requireObject(value, at);
    checkKeys(raw, MODEL_ENTRY_KEYS, at);
    const entry: V3ModelEntry = { id };
    const catalog = optionalString(raw, "model_catalog", at);
    if (catalog) entry.model_catalog = catalog;
    const context = optionalLimit(raw, "context_window", at);
    if (context !== undefined) entry.context_window = context;
    const output = optionalLimit(raw, "max_output_tokens", at);
    if (output !== undefined) entry.max_output_tokens = output;
    if (raw.image_input !== undefined) {
      if (typeof raw.image_input !== "boolean") throw new ConfigValidationError(`${at}.image_input: expected a boolean`);
      entry.image_input = raw.image_input;
    }
    if (raw.reasoning !== undefined) {
      if (typeof raw.reasoning !== "boolean") throw new ConfigValidationError(`${at}.reasoning: expected a boolean`);
      entry.reasoning = raw.reasoning;
    }
    if (raw.visible !== undefined) {
      if (typeof raw.visible !== "boolean") throw new ConfigValidationError(`${at}.visible: expected a boolean`);
      entry.visible = raw.visible;
    }
    entries.push(entry);
  }
  return entries;
}

export function normalizeV3Instances(
  rawValue: unknown,
  types: ProviderTypesDocument["types"],
): V3InstancesDocument {
  const raw = requireObject(rawValue, "instances config");
  if (raw.version !== 3) throw new ConfigValidationError("instances config: version must be 3");
  checkKeys(raw, ["version", "instances"], "instances config");
  const rawInstances = requireObject(raw.instances, "instances");
  const instances: Record<string, V3Instance> = {};

  for (const [name, value] of Object.entries(rawInstances)) {
    const where = `instances.${name}`;
    const entry = requireObject(value, where);
    checkKeys(
      entry,
      [
        "type",
        "base_url",
        "anthropic_base",
        "secret_key_name",
        "pi_profile",
        "wires",
        "primary_wire",
        "models_exclude",
        "models_include",
        "models",
        "pi_models_exclude",
        "auth",
        "override",
        "models_url",
      ],
      where,
    );

    const typeName = requiredString(entry, "type", where);
    const type = types[typeName];
    if (!type) {
      throw new ConfigValidationError(
        `${where}.type: unknown type "${typeName}"; known types: ${Object.keys(types).join(", ")}`,
      );
    }

    const wires = entry.wires === undefined
      ? [...(type.defaultWires ?? (type.supportedWires.length === 1 ? type.supportedWires : []))]
      : wireArray(entry.wires, `${where}.wires`);
    if (wires.length === 0) {
      throw new ConfigValidationError(`${where}.wires: required when the type has no default_wires`);
    }
    for (const wire of wires) {
      if (!type.supportedWires.includes(wire)) {
        throw new ConfigValidationError(`${where}.wires: ${wire} is not supported by type ${typeName}`);
      }
    }

    const primaryWire = entry.primary_wire === undefined
      ? undefined
      : requiredString(entry, "primary_wire", where) as WireName;
    if (primaryWire !== undefined && !wires.includes(primaryWire)) {
      throw new ConfigValidationError(`${where}.primary_wire: must be one of the enabled wires`);
    }

    const profiles = entry.pi_profile === undefined
      ? ["default"]
      : typeof entry.pi_profile === "string"
        ? [entry.pi_profile]
        : stringArray(entry.pi_profile, `${where}.pi_profile`);

    const rawExclude = entry.models_exclude;
    const modelsExclude = rawExclude === undefined
      ? []
      : Array.isArray(rawExclude)
        ? stringArray(rawExclude, `${where}.models_exclude`)
        : stringArray(
            requireObject(rawExclude, `${where}.models_exclude`).patterns ?? [],
            `${where}.models_exclude.patterns`,
          );
    const modelsInclude = entry.models_include === undefined
      ? []
      : stringArray(entry.models_include, `${where}.models_include`);

    const topAuth = entry.auth;
    if (topAuth !== undefined && topAuth !== "x-api-key" && topAuth !== "bearer") {
      throw new ConfigValidationError(`${where}.auth: expected x-api-key or bearer`);
    }

    const rawModels = entry.models === undefined ? undefined : requireObject(entry.models, `${where}.models`);
    const override: V3Instance["override"] = {};
    if (entry.override !== undefined) {
      const rawOverride = requireObject(entry.override, `${where}.override`);
      checkKeys(rawOverride, ["auth", ...WIRE_NAMES], `${where}.override`);
      for (const wire of WIRE_NAMES) {
        const value2 = rawOverride[wire];
        if (value2 === undefined) continue;
        const rawWire = requireObject(value2, `${where}.override.${wire}`);
        checkKeys(rawWire, ["base_url", "auth"], `${where}.override.${wire}`);
        const base = optionalString(rawWire, "base_url", `${where}.override.${wire}`);
        const auth = rawWire.auth;
        if (auth !== undefined && auth !== "x-api-key" && auth !== "bearer") {
          throw new ConfigValidationError(`${where}.override.${wire}.auth: expected x-api-key or bearer`);
        }
        override[wire] = {
          ...(base ? { base_url: base } : {}),
          ...(auth ? { auth } : {}),
        };
      }
    }

    instances[name] = {
      name,
      type: typeName,
      baseUrl: requiredString(entry, "base_url", where),
      anthropicBase: optionalString(entry, "anthropic_base", where),
      secretKeyName: requiredString(entry, "secret_key_name", where),
      piProfile: profiles,
      wires,
      primaryWire,
      modelsInclude,
      modelsExclude,
      legacyExclude: entry.pi_models_exclude === undefined
        ? undefined
        : stringArray(entry.pi_models_exclude, `${where}.pi_models_exclude`),
      models: normalizeModels(rawModels, where),
      auth: topAuth,
      override,
      overrideModelsUrl: optionalString(entry, "models_url", where),
    };
  }
  return { version: 3, instances };
}

/**
 * Project a v3 instance onto the v2 shape the provider builder consumes.
 *
 * This keeps the registration path unchanged: derivation happens once here, so
 * there is still exactly one place that turns configuration into endpoints.
 */
export function instanceToV2(inst: V3Instance, type: ProviderTypesDocument["types"][string]): V2Instance {
  return {
    provider_name: inst.type,
    secret_key_name: inst.secretKeyName,
    pi_profile: inst.piProfile,
    wires: inst.wires,
    primary_wire: inst.primaryWire,
    models: { include: inst.modelsInclude, exclude: inst.modelsExclude },
    pi_models_exclude: inst.legacyExclude,
  };
}

/** Build the v2 provider view that the existing builder expects. */
export function typeToV2Provider(
  inst: V3Instance,
  type: ProviderTypesDocument["types"][string],
): V2Provider {
  const derived = deriveProvider(type, {
    baseUrl: inst.baseUrl,
    anthropicBase: inst.anthropicBase,
  });

  const wires: V2Provider["wires"] = {};
  for (const wire of derived.supportedWires) {
    const endpoint = derived.wires[wire];
    if (!endpoint) continue;
    const over = inst.override[wire];
    wires[wire] = {
      base_url: (over?.base_url ?? endpoint.base_url).replace(/\/+$/, ""),
      auth: over?.auth
        ?? (wire === "anthropic" ? inst.auth : undefined)
        ?? endpoint.auth
        ?? (wire === "anthropic" ? "x-api-key" : "bearer"),
    };
  }

  return {
    key: inst.type,
    name: inst.type,
    models_url: inst.overrideModelsUrl ?? derived.modelsUrl,
    supported_wires: [...derived.supportedWires],
    default_wires: derived.defaultWires,
    wire_selection: "inherit",
    wires,
    catalog_url: "https://models.dev/api.json",
    prefer_catalog_id: false,
    model_exclude: [],
    models: inst.models.map((model) => ({
      publicId: model.id,
      upstream: model.id,
      name: model.id,
      catalog_id: model.model_catalog,
      context_window: model.context_window,
      max_output_tokens: model.max_output_tokens,
      reasoning: model.reasoning,
      image_input: model.image_input,
      visible: model.visible ?? true,
      expose_upstream: false,
    })),
  };
}

export { matchesSimpleGlob };
