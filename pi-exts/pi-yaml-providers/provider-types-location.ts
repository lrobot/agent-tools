// provider-types-location.ts: where the provider type file comes from.
//
// Types are shared reference data, kept out of this package so other tools can
// use the same definitions. Lookup order:
//
//   1. AGENT_PROVIDER_TYPES              explicit file, any location
//   2. <cache>/ai-info/provider-types.toml   synced by a mise hook
//   3. package-local types.toml          offline fallback shipped here
//
// The fallback matters: a failed `git pull` must not make Pi unable to start.
import { existsSync } from "fs";
import os from "os";
import path from "path";
import { providerConfigDir } from "./provider-config-location";

export function providerTypesCandidates(): string[] {
  const cacheRoot = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return [
    path.join(cacheRoot, "ai-info", "provider-types.toml"),
    path.join(providerConfigDir(), "types.toml"),
  ];
}

/** Resolve the type file, or null when none exists. */
export function resolveProviderTypesPath(): string | null {
  const explicit = process.env.AGENT_PROVIDER_TYPES;
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new Error(`AGENT_PROVIDER_TYPES points at a missing file: ${explicit}`);
    }
    return explicit;
  }
  for (const candidate of providerTypesCandidates()) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
