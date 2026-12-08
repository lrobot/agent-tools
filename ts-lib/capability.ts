// capability.ts: per-field model capability resolution.
//
// The problem this solves: capability metadata is scattered and inconsistent.
// OpenAI's own /v1/models publishes only id/object/created/owned_by, Anthropic
// publishes a structured capability matrix, OpenRouter publishes architecture
// modalities, and reseller gateways invent their own fields or publish none at
// all. models.dev carries the facts (modalities.input, tool_call, reasoning) but
// our catalog projection used to discard them.
//
// This module keeps resolution in one place, with explicit provenance per
// field, so /modelcatalog can say WHY a model is text-only instead of leaving
// it a mystery.
import type { ContextRefCatalog } from "./lib";

export interface CapabilityFacts {
  image?: boolean;
  pdf?: boolean;
  toolCall?: boolean;
  reasoning?: boolean;
}

// Which rung decided the value. Ordered roughly from most to least factual.
export type CapabilitySource =
  | "explicit" // human wrote image_input/reasoning in the provider config
  | "live" // the platform's own /models listing stated it
  | "catalog-id" // an explicit catalog_id mapping selected this row
  | "catalog"; // exact upstream id found in the catalog

export interface ResolvedCapability {
  value: boolean;
  source: CapabilitySource | "default";
  matched?: string;
  // True when nothing stated a value for this model, so the conservative
  // false default was used.
  fuzzy: boolean;
}

export interface ResolveCapabilityOptions {
  catalog?: ContextRefCatalog;
  // "vendor/id" pin, same interpretation rules as the limit ladder.
  catalogVendor?: string;
  // Explicit catalog_id mapping from the provider model rule.
  catalogId?: string;
  // Facts already established from live /models.
  live?: CapabilityFacts;
  // Explicit human override.
  explicit?: CapabilityFacts;
}

function rowHasImage(input: string[] | undefined, attachment: boolean | undefined): boolean {
  if (input?.includes("image")) return true;
  // `attachment` alone is NOT an image signal: models.dev marks audio and PDF
  // attachments the same way (148 rows are attachment=true without image). Only
  // trust it when no modality list exists at all.
  return input === undefined && attachment === true;
}

interface CatalogHit {
  value: boolean;
  matched: string;
  fuzzy: boolean;
}

function lookupField(id: string, opts: ResolveCapabilityOptions, field: keyof CapabilityFacts): CatalogHit | undefined {
  const catalog = opts.catalog;
  if (!catalog) return undefined;

  const pick = (rows: ReturnType<ContextRefCatalog["get"]>): boolean | undefined => {
    if (!rows?.length) return undefined;
    if (field === "image") {
      const stated = rows.filter((row) => row.input !== undefined);
      const pool = stated.length ? stated : rows;
      if (!pool.length) return undefined;
      // Mode across vendors: one reseller mislabelling a model must not decide
      // the answer. Ties resolve toward false (conservative).
      const yes = pool.filter((row) => rowHasImage(row.input, row.attachment)).length;
      return yes * 2 > pool.length;
    }
    const values = rows
      .map((row) => (field === "toolCall" ? row.toolCall : field === "reasoning" ? row.reasoning : undefined))
      .filter((value): value is boolean => typeof value === "boolean");
    if (!values.length) return undefined;
    const yes = values.filter(Boolean).length;
    return yes * 2 > values.length;
  };

  const explicit = opts.catalogId;
  const candidates: Array<{ key: string; fuzzy: boolean }> = [];
  if (explicit) {
    candidates.push({ key: explicit, fuzzy: false });
    const slash = explicit.indexOf("/");
    if (slash > 0) candidates.push({ key: explicit.slice(slash + 1), fuzzy: false });
  }
  candidates.push({ key: id, fuzzy: false });
  for (const candidate of candidates) {
    if (opts.catalogVendor) {
      const value = pick(catalog.get(candidate.key)?.filter((row) => row.vendor === opts.catalogVendor));
      if (value !== undefined) return { value, matched: candidate.key, fuzzy: candidate.fuzzy };
    }
    const value = pick(catalog.get(candidate.key));
    if (value !== undefined) return { value, matched: candidate.key, fuzzy: candidate.fuzzy };
  }
  return undefined;
}

/**
 * Resolve one capability field.
 *
 * Order: explicit config > live /models > catalog_id mapping > exact catalog id.
 * No guessing from pricing fields, model names, or "gpt" prefixes.
 */
export function resolveCapability(
  id: string,
  field: keyof CapabilityFacts,
  opts: ResolveCapabilityOptions,
): ResolvedCapability {
  const explicit = opts.explicit?.[field];
  if (explicit !== undefined) return { value: explicit, source: "explicit", fuzzy: false };

  const live = opts.live?.[field];
  if (live !== undefined) return { value: live, source: "live", fuzzy: false };

  const hit = lookupField(id, opts, field);
  if (hit) {
    const explicitKey = opts.catalogId;
    const fromMapping = explicitKey !== undefined &&
      (hit.matched === explicitKey || hit.matched === explicitKey.split("/").pop());
    return {
      value: hit.value,
      source: fromMapping ? "catalog-id" : "catalog",
      matched: hit.matched,
      fuzzy: hit.fuzzy,
    };
  }

  return { value: false, source: "default", fuzzy: true };
}

export interface ResolvedCapabilities {
  image: ResolvedCapability;
  toolCall: ResolvedCapability;
  reasoning: ResolvedCapability;
}

export function resolveCapabilities(id: string, opts: ResolveCapabilityOptions): ResolvedCapabilities {
  return {
    image: resolveCapability(id, "image", opts),
    toolCall: resolveCapability(id, "toolCall", opts),
    reasoning: resolveCapability(id, "reasoning", opts),
  };
}

/** Pi model `input` list from the resolved image capability. */
export function inputModalities(caps: ResolvedCapabilities): Array<"text" | "image"> {
  return caps.image.value ? ["text", "image"] : ["text"];
}
