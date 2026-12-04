import { existsSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { isDeepStrictEqual } from "util";
import { stringify as stringifyYaml } from "yaml";
import { stringify as stringifyToml } from "smol-toml";
import {
  normalizeV2Instances,
  normalizeV2Providers,
  type V2Provider,
} from "../../ts-lib/v2-config";
import {
  loadV2Providers,
  parseStructuredConfig,
  parseStructuredText,
} from "./v2-config";

type ConfigKind = "providers" | "instances";

function normalize(kind: ConfigKind, raw: unknown, providers?: Record<string, V2Provider>) {
  if (kind === "providers") return normalizeV2Providers(raw);
  if (!providers) throw new Error("instances migration requires --providers <providers.toml|yaml>");
  return normalizeV2Instances(raw, providers);
}

export function convertV2Config(
  kind: ConfigKind,
  inputPath: string,
  outputPath: string,
  providers?: Record<string, V2Provider>,
): string {
  const raw = parseStructuredConfig(inputPath);
  if (typeof raw !== "object" || raw === null || (raw as any).version !== 2) {
    throw new Error(`${inputPath}: migration requires an explicit version = 2 document; legacy YAML is not rewritten automatically`);
  }
  const before = normalize(kind, raw, providers);
  const extension = path.extname(outputPath).toLowerCase();
  const text = extension === ".toml"
    ? stringifyToml(raw as any)
    : extension === ".yaml" || extension === ".yml"
      ? stringifyYaml(raw)
      : (() => { throw new Error(`${outputPath}: expected .toml, .yaml, or .yml`); })();
  const after = normalize(kind, parseStructuredText(text, outputPath), providers);
  if (!isDeepStrictEqual(before, after)) {
    throw new Error(`${outputPath}: normalized configuration changed during conversion; no file was written`);
  }
  return text;
}

function main(argv: string[]): void {
  const args = [...argv];
  const check = args.includes("--check");
  const providerFlag = args.indexOf("--providers");
  const providersPath = providerFlag >= 0 ? args[providerFlag + 1] : undefined;
  const positional = args.filter((arg, index) =>
    arg !== "--check" && arg !== "--providers" && (index === 0 || args[index - 1] !== "--providers"),
  );
  if (positional.length !== 3) {
    console.error("usage: bun run migrate-config.ts <providers|instances> <input> <output> [--providers <provider-file>] [--check]");
    process.exitCode = 2;
    return;
  }
  const [kind, input, output] = positional as [ConfigKind, string, string];
  if (kind !== "providers" && kind !== "instances") {
    console.error(`unknown config kind: ${kind}`);
    process.exitCode = 2;
    return;
  }
  try {
    const providers = providersPath ? loadV2Providers(providersPath).providers : undefined;
    const text = convertV2Config(kind, input, output, providers);
    if (check) {
      if (!existsSync(output)) throw new Error(`${output}: --check requires an existing converted file`);
      const current = readFileSync(output, "utf8");
      if (current !== text) {
        const before = normalize(kind, parseStructuredConfig(input), providers);
        const after = normalize(kind, parseStructuredConfig(output), providers);
        if (!isDeepStrictEqual(before, after)) throw new Error(`${output}: normalized configurations differ`);
      }
      console.log(`${kind}: normalized configuration is equivalent`);
      return;
    }
    if (existsSync(output)) throw new Error(`${output}: refusing to overwrite an existing file`);
    writeFileSync(output, text, { flag: "wx" });
    console.log(`wrote ${output}; normalized configuration verified`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

if (import.meta.main) main(process.argv.slice(2));
