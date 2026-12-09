// provider-config-location.ts: where this extension's own config lives.
//
// Provider config (providers.toml, model_limits.toml, config.yaml) is package
// data, so it is read from this package instead of through the old
// ~/.local/bin/providers.* symlink. That symlink was an extra movable part: it
// could point at a different checkout than the extension Pi actually loaded,
// making "edit the file, reload" silently ineffective.
//
// This module is the single place that computes the directory. index.ts must
// not runtime-import ../../ts-lib/lib (jiti resolves ".." inside the entry
// point relative to the symlink parent - see contextRef.ts), so it imports
// this sibling instead and hands the directory to the ts-lib resolver.
//
// Instances are NOT package data: ~/.agent_instances.toml is a per-machine
// dotfile and keeps using os.homedir().

import path from "path";
import { fileURLToPath } from "url";

/**
 * Directory of this package, i.e. the directory holding providers.toml.
 *
 * Derived from import.meta.url rather than import.meta.dir: Bun defines both,
 * Node defines only url, and Pi may load this file through either host. A
 * symlinked path is fine - the caller resolves realpaths before reading, so
 * the module that loads is the module whose data is used.
 */
export function providerConfigDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}
