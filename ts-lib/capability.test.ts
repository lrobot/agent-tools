import { expect, test } from "bun:test";
import { resolveCapabilities, resolveCapability, inputModalities } from "./capability";
import type { ContextRefCatalog } from "./lib";

function catalogOf(entries: Record<string, any[]>): ContextRefCatalog {
  return new Map(Object.entries(entries)) as ContextRefCatalog;
}

test("image comes from modalities.input, not from a bare attachment flag", () => {
  const catalog = catalogOf({
    vision: [{ vendor: "v", context: 1000, input: ["text", "image"] }],
    textOnly: [{ vendor: "v", context: 1000, input: ["text"] }],
    // 148 real rows look like this: attachment true because of audio/PDF, but
    // no image modality. Treating it as vision is the bug this guards.
    audioOnly: [{ vendor: "v", context: 1000, input: ["text", "audio"], attachment: true }],
    attachmentOnly: [{ vendor: "v", context: 1000, attachment: true }],
  });
  expect(resolveCapability("vision", "image", { catalog })).toMatchObject({ value: true, source: "catalog" });
  expect(resolveCapability("textOnly", "image", { catalog })).toMatchObject({ value: false, source: "catalog" });
  expect(resolveCapability("audioOnly", "image", { catalog })).toMatchObject({ value: false });
  // No modality list at all: attachment is the only evidence available.
  expect(resolveCapability("attachmentOnly", "image", { catalog })).toMatchObject({ value: true });
});

test("image uses the mode across vendors so one reseller cannot flip the answer", () => {
  const catalog = catalogOf({
    contested: [
      { vendor: "a", input: ["text", "image"] },
      { vendor: "b", input: ["text", "image"] },
      { vendor: "c", input: ["text"] },
    ],
  });
  expect(resolveCapability("contested", "image", { catalog }).value).toBe(true);
});

test("resolver order is explicit > live > catalog_id > catalog", () => {
  const catalog = catalogOf({ upstream: [{ vendor: "v", input: ["text", "image"], reasoning: false }] });
  expect(resolveCapability("upstream", "image", { catalog, live: { image: false } })).toMatchObject({
    value: false,
    source: "live",
  });
  expect(resolveCapability("upstream", "image", {
    catalog,
    live: { image: false },
    explicit: { image: true },
  })).toMatchObject({ value: true, source: "explicit" });

  const mapped = resolveCapability("gateway-made-up-id", "image", {
    catalog,
    catalogId: "vendor/upstream",
  });
  expect(mapped).toMatchObject({ value: true, source: "catalog-id", matched: "upstream" });
});

test("catalog_id mapping is reported distinctly from an exact-id hit", () => {
  const catalog = catalogOf({ upstream: [{ vendor: "v", input: ["text", "image"] }] });
  expect(resolveCapability("upstream", "image", { catalog }).source).toBe("catalog");
  expect(resolveCapability("upstream", "image", { catalog, catalogId: "vendor/upstream" }).source).toBe("catalog-id");
});

test("unknown models fall back to text-only with a default source, never a guess", () => {
  const caps = resolveCapabilities("nobody-knows", { catalog: catalogOf({}) });
  expect(caps.image).toMatchObject({ value: false, source: "default", fuzzy: true });
  expect(inputModalities(caps)).toEqual(["text"]);
});

test("pricing fields never imply vision capability", () => {
  // Shape observed on gzlangze: image pricing present, no capability metadata.
  const catalog = catalogOf({ priced: [{ vendor: "v", context: 1000 }] });
  expect(resolveCapability("priced", "image", { catalog }).value).toBe(false);
});

test("reasoning and tool_call resolve from explicit catalog fields", () => {
  const catalog = catalogOf({
    smart: [{ vendor: "v", toolCall: true, reasoning: true }],
    plain: [{ vendor: "v", toolCall: false, reasoning: false }],
  });
  expect(resolveCapability("smart", "reasoning", { catalog })).toMatchObject({ value: true, source: "catalog" });
  expect(resolveCapability("smart", "toolCall", { catalog })).toMatchObject({ value: true });
  expect(resolveCapability("plain", "reasoning", { catalog })).toMatchObject({ value: false });
});

test("inputModalities maps the resolved image capability to Pi's input list", () => {
  expect(inputModalities({
    image: { value: true, source: "catalog", fuzzy: false },
    toolCall: { value: false, source: "default", fuzzy: true },
    reasoning: { value: false, source: "default", fuzzy: true },
  })).toEqual(["text", "image"]);
});
