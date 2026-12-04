import { expect, test } from "bun:test";
import { createAliasPayloadStream, mapAliasPayload } from "./alias-stream";

for (const api of ["anthropic-messages", "openai-completions", "openai-responses"]) {
  test(`alias payload translation preserves the native ${api} payload shape`, async () => {
    let captured: any;
    const native = {
      streamSimple: (_model: any, _context: any, options: any) => {
        captured = options;
        return { options };
      },
    };
    const stream = createAliasPayloadStream({ fast: "vendor/official" }, () => native);
    const original = { model: "fast", messages: [], stream: true };
    const returned = stream({ id: "fast", api }, { messages: [] }, {
      onPayload: async (payload: any) => ({ ...payload, existingHook: true }),
    });
    expect(returned.options).toBe(captured);
    const shaped = await captured.onPayload(original, { id: "fast" });
    expect(shaped).toEqual({
      model: "vendor/official",
      messages: [],
      stream: true,
      existingHook: true,
    });
    expect(original).toEqual({ model: "fast", messages: [], stream: true });
  });
}

test("unaliased payloads and non-object payloads pass through unchanged", () => {
  const payload = { model: "official", input: [] };
  expect(mapAliasPayload(payload, "official", { fast: "vendor/fast" })).toBe(payload);
  expect(mapAliasPayload(null, "fast", { fast: "vendor/fast" })).toBeNull();
});

test("asynchronous native setup shares one stream for iteration and result", async () => {
  let starts = 0;
  const native = {
    streamSimple: (_model: any, _context: any, _options: any) => {
      starts++;
      return {
        async *[Symbol.asyncIterator]() { yield { type: "start" }; },
        async result() { return { stopReason: "stop" }; },
      };
    },
  };
  const stream = createAliasPayloadStream({ fast: "official" }, async () => native);
  const wrapped = stream({ id: "fast", api: "openai-responses" }, { messages: [] }, {});
  const events = [];
  for await (const event of wrapped) events.push(event);
  expect(events).toEqual([{ type: "start" }]);
  expect(await wrapped.result()).toEqual({ stopReason: "stop" });
  expect(starts).toBe(1);
});

test("the installed Pi AI compatibility module exposes all required native APIs", async () => {
  const native = await import("@earendil-works/pi-ai/compat");
  for (const api of ["anthropic-messages", "openai-completions", "openai-responses"]) {
    expect(native.getApiProvider(api as any)).toBeDefined();
  }
});

for (const api of ["anthropic-messages", "openai-completions", "openai-responses"]) {
  test(`native ${api} serializer sends the official upstream model ID for an alias`, async () => {
    const native = await import("@earendil-works/pi-ai/compat");
    let captured: any;
    const model: any = {
      id: "fast",
      name: "fast",
      api,
      provider: "work",
      baseUrl: "https://api.example.com/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8192,
    };
    const stream = createAliasPayloadStream(
      { fast: "vendor/official" },
      (requestedApi) => native.getApiProvider(requestedApi as any)!,
    );
    const wrapped = stream(model, {
      messages: [{ role: "user", content: "payload-capture", timestamp: 0 }],
    }, {
      apiKey: "payload-capture-secret",
      maxRetries: 0,
      fetch: async (_url: any, init: any) => {
        captured = JSON.parse(init.body);
        throw new Error("PAYLOAD_CAPTURE_ONLY");
      },
    });
    try {
      await wrapped.result();
    } catch {
      // The fixture deliberately aborts after capturing the serialized request.
    }
    expect(captured?.model).toBe("vendor/official");
  });
}
