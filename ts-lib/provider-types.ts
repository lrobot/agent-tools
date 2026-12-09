// provider-types.ts: derive provider endpoints from a named API shape.
//
// Most gateways in a fleet speak one of a few URL layouts; only the host
// differs. Types capture that layout once so an instance needs just
// `type` + `base_url` instead of repeating four or five URLs.
//
// A type declares wire *base URLs*, not final operation URLs: Pi appends
// /chat/completions, /responses and /v1/messages itself. `models` is the one
// field that is a complete URL, because discovery does not go through a Pi API
// implementation.
//
// Placeholders:
//   {base}            instance base_url, trailing slashes removed
//   {anthropic_base}  per-instance prefix for the anthropic wire, default ""
import { WIRE_NAMES, ConfigValidationError, type WireName } from "./v2-config";

export interface ProviderType {
  name: string;
  /** Wire base URL templates. A missing wire means "not supported". */
  wireTemplates: Partial<Record<WireName, string>>;
  /** Complete URL template for model discovery. */
  modelsTemplate?: string;
  supportedWires: WireName[];
  defaultWires?: WireName[];
  /** Default auth per wire, when the type needs a non-default one. */
  authDefaults?: Partial<Record<WireName, "x-api-key" | "bearer">>;
}

export interface ProviderTypesDocument {
  version: number;
  types: Record<string, ProviderType>;
}

type RawObject = Record<string, any>;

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

function wireList(value: unknown, where: string): WireName[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ConfigValidationError(`${where}: expected an array of strings`);
  }
  const result: WireName[] = [];
  for (const entry of value as string[]) {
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

function authFor(value: unknown, where: string): "x-api-key" | "bearer" {
  if (value === "x-api-key" || value === "bearer") return value;
  throw new ConfigValidationError(`${where}: expected x-api-key or bearer`);
}

const TYPE_KEYS = [
  ...WIRE_NAMES,
  "models",
  "supported_wires",
  "default_wires",
  "auth",
];

function normalizeType(name: string, rawValue: unknown): ProviderType {
  const where = `provider_types.${name}`;
  const raw = requireObject(rawValue, where);
  checkKeys(raw, TYPE_KEYS, where);

  const wireTemplates: Partial<Record<WireName, string>> = {};
  for (const wire of WIRE_NAMES) {
    const template = raw[wire];
    if (template === undefined) continue;
    if (typeof template !== "string" || !template.trim()) {
      throw new ConfigValidationError(`${where}.${wire}: expected a non-empty string template`);
    }
    wireTemplates[wire] = template;
  }

  const declared = WIRE_NAMES.filter((wire) => wireTemplates[wire] !== undefined);
  const supportedWires = raw.supported_wires === undefined
    ? declared
    : wireList(raw.supported_wires, `${where}.supported_wires`);
  if (supportedWires.length === 0) {
    throw new ConfigValidationError(`${where}: declares no wire templates`);
  }
  for (const wire of supportedWires) {
    if (!wireTemplates[wire]) {
      throw new ConfigValidationError(`${where}.supported_wires: ${wire} has no template`);
    }
  }

  const defaultWires = raw.default_wires === undefined
    ? undefined
    : wireList(raw.default_wires, `${where}.default_wires`);
  for (const wire of defaultWires ?? []) {
    if (!supportedWires.includes(wire)) {
      throw new ConfigValidationError(`${where}.default_wires: ${wire} is not supported`);
    }
  }

  const authDefaults: Partial<Record<WireName, "x-api-key" | "bearer">> = {};
  if (raw.auth !== undefined) {
    const rawAuth = requireObject(raw.auth, `${where}.auth`);
    checkKeys(rawAuth, [...WIRE_NAMES], `${where}.auth`);
    for (const wire of WIRE_NAMES) {
      if (rawAuth[wire] !== undefined) authDefaults[wire] = authFor(rawAuth[wire], `${where}.auth.${wire}`);
    }
  }

  const modelsTemplate = raw.models;
  if (modelsTemplate !== undefined && (typeof modelsTemplate !== "string" || !modelsTemplate.trim())) {
    throw new ConfigValidationError(`${where}.models: expected a non-empty string template`);
  }

  return {
    name,
    wireTemplates,
    modelsTemplate: modelsTemplate as string | undefined,
    supportedWires,
    defaultWires,
    ...(Object.keys(authDefaults).length ? { authDefaults } : {}),
  };
}

export function normalizeProviderTypes(rawValue: unknown): ProviderTypesDocument {
  const raw = requireObject(rawValue, "provider types config");
  const version = raw.version === undefined ? 3 : raw.version;
  if (typeof version !== "number") {
    throw new ConfigValidationError("provider types config: version must be a number");
  }
  const rawTypes = requireObject(raw.provider_types, "provider_types");
  const types = Object.fromEntries(
    Object.entries(rawTypes).map(([name, value]) => [name, normalizeType(name, value)]),
  );
  return { version, types };
}

export interface DeriveOptions {
  /** Instance base URL; trailing slashes are stripped. */
  baseUrl: string;
  /** Per-instance prefix for the anthropic wire. Default "". */
  anthropicBase?: string;
}

function fill(template: string, base: string, anthropicBase: string): string {
  const filled = template
    .replace(/\{base\}/g, base)
    .replace(/\{anthropic_base\}/g, anthropicBase);
  // Collapse "//" that can appear when anthropic_base is empty and the
  // template continues with a path segment.
  return filled.replace(/([^:])\/{2,}/g, "$1/").replace(/\/+$/, "");
}

export interface DerivedProvider {
  wires: Partial<Record<WireName, { base_url: string; auth?: "x-api-key" | "bearer" }>>;
  supportedWires: WireName[];
  defaultWires?: WireName[];
  modelsUrl?: string;
}

/**
 * Expand a type plus base URL into concrete endpoints.
 *
 * Only wires the type declares are produced; enabling them on an instance is a
 * separate decision, so a type can describe capability without registering
 * anything.
 */
export function deriveProvider(type: ProviderType, opts: DeriveOptions): DerivedProvider {
  const base = opts.baseUrl.trim().replace(/\/+$/, "");
  if (!base) throw new ConfigValidationError(`${type.name}: base_url must not be empty`);
  const anthropicBase = opts.anthropicBase ?? "";

  const wires: DerivedProvider["wires"] = {};
  for (const wire of type.supportedWires) {
    const template = type.wireTemplates[wire];
    if (!template) continue;
    const auth = type.authDefaults?.[wire];
    wires[wire] = {
      base_url: fill(template, base, anthropicBase),
      ...(auth ? { auth } : {}),
    };
  }

  return {
    wires,
    supportedWires: [...type.supportedWires],
    defaultWires: type.defaultWires ? [...type.defaultWires] : undefined,
    modelsUrl: type.modelsTemplate ? fill(type.modelsTemplate, base, anthropicBase) : undefined,
  };
}
