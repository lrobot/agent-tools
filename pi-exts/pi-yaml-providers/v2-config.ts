import { readFileSync } from "fs";
import path from "path";
import { parse as parseYaml } from "yaml";
import { parse as parseToml } from "smol-toml";
import {
  ConfigValidationError,
  normalizeV2Instances,
  normalizeV2Providers,
  type V2Provider,
} from "../../ts-lib/v2-config";

export * from "../../ts-lib/v2-config";
export * from "../../ts-lib/provider-types";
export * from "../../ts-lib/instances-v3";

export function parseStructuredText(text: string, filePath: string): unknown {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".toml") return parseToml(text);
  if (extension === ".yaml" || extension === ".yml") return parseYaml(text);
  throw new ConfigValidationError(`${filePath}: expected a .toml, .yaml, or .yml file`);
}

export function structuredParserForFile(filePath: string): (text: string) => any {
  return (text) => parseStructuredText(text, filePath);
}

export function parseStructuredConfig(filePath: string): unknown {
  return parseStructuredText(readFileSync(filePath, "utf8"), filePath);
}

export function readConfigVersion(filePath: string): number {
  const raw = parseStructuredConfig(filePath);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return 1;
  const version = (raw as any).version;
  // 3 = type-based instance config (no providers.toml); 2 = providers+instances;
  // anything else (including files without `version`) is the legacy v1 shape.
  return version === 3 ? 3 : version === 2 ? 2 : 1;
}

export function loadV2Providers(filePath: string) {
  return normalizeV2Providers(parseStructuredConfig(filePath));
}

export function loadV2Instances(filePath: string, providers: Record<string, V2Provider>) {
  return normalizeV2Instances(parseStructuredConfig(filePath), providers);
}
