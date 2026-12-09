// End-to-end: a v3 instance + the real bundled types.toml must register the
// same endpoints the old providers.toml produced.
import { expect, test } from "bun:test";
import { parse as parseToml } from "smol-toml";
import { readFileSync } from "fs";
import path from "path";
import { normalizeProviderTypes } from "../../ts-lib/provider-types";
import { normalizeV3Instances, typeToV2Provider } from "../../ts-lib/instances-v3";

const TYPES_PATH = path.join(import.meta.dir, "types.toml");

function loadTypes() {
  return normalizeProviderTypes(parseToml(readFileSync(TYPES_PATH, "utf8"))).types;
}

test("the bundled types.toml covers the routes used by real instances", () => {
  const types = loadTypes();
  expect(Object.keys(types).sort()).toEqual([
    "anthropic-apps",
    "anthropic-mirror",
    "anthropic-only",
    "newapi",
    "openai-only",
    "openrouter",
    "tm",
  ]);
});

test("v3 gzlangze derives the exact endpoints the live config used", () => {
  const types = loadTypes();
  const inst = normalizeV3Instances({
    version: 3,
    instances: {
      gzlangze: {
        type: "tm",
        base_url: "https://token.gzlangze.cn",
        secret_key_name: "gzlangze",
        wires: ["anthropic", "chat", "responses"],
        models: {
          "cmcc-dsv41017-free": { model_catalog: "deepseek/deepseek-v4.1-flash" },
        },
      },
    },
  }, types).instances.gzlangze;

  const provider = typeToV2Provider(inst, types.tm);
  expect(provider.wires.anthropic?.base_url).toBe("https://token.gzlangze.cn/api/anthropic");
  expect(provider.wires.chat?.base_url).toBe("https://token.gzlangze.cn/api/v3");
  expect(provider.wires.responses?.base_url).toBe("https://token.gzlangze.cn/api/v3");
  expect(provider.models_url).toBe("https://token.gzlangze.cn/api/v3/models");
  // model_catalog never changes the id sent upstream
  expect(provider.models[0]).toMatchObject({
    publicId: "cmcc-dsv41017-free",
    upstream: "cmcc-dsv41017-free",
    catalog_id: "deepseek/deepseek-v4.1-flash",
  });
});

test("v3 xmplan uses anthropic_base for the anthropic wire only", () => {
  const types = loadTypes();
  const inst = normalizeV3Instances({
    version: 3,
    instances: {
      xmplan: {
        type: "openrouter",
        base_url: "https://token-plan-cn.xiaomimimo.com",
        anthropic_base: "/anthropic",
        secret_key_name: "xiaomiplan",
        wires: ["anthropic", "chat", "responses"],
      },
    },
  }, types).instances.xmplan;
  const provider = typeToV2Provider(inst, types.openrouter);
  expect(provider.wires.anthropic?.base_url).toBe("https://token-plan-cn.xiaomimimo.com/anthropic");
  expect(provider.wires.chat?.base_url).toBe("https://token-plan-cn.xiaomimimo.com/v1");
  expect(provider.wires.responses?.base_url).toBe("https://token-plan-cn.xiaomimimo.com/v1");
});

test("v3 groq keeps the provider with original model ids", () => {
  const types = loadTypes();
  const inst = normalizeV3Instances({
    version: 3,
    instances: {
      groq: {
        type: "openai-only",
        base_url: "https://api.groq.com/openai",
        secret_key_name: "groq",
      },
    },
  }, types).instances.groq;
  const provider = typeToV2Provider(inst, types["openai-only"]);
  // No rename table survives: discovered ids are used verbatim.
  expect(provider.models).toEqual([]);
  expect(provider.wires.chat?.base_url).toBe("https://api.groq.com/openai");
  expect(provider.supported_wires).toEqual(["chat"]);
});
