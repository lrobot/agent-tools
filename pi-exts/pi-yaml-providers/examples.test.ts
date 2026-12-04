import { expect, test } from "bun:test";
import path from "path";
import { loadModelLimitsTable } from "./contextRef";
import { loadV2Instances, loadV2Providers, structuredParserForFile } from "./v2-config";

test("shipped v2 TOML examples parse and validate together", () => {
  const providersPath = path.join(import.meta.dir, "providers.example.toml");
  const instancesPath = path.join(import.meta.dir, "instances.example.toml");
  const limitsPath = path.join(import.meta.dir, "model_limits.example.toml");
  const providers = loadV2Providers(providersPath).providers;
  const instances = loadV2Instances(instancesPath, providers).instances;
  expect(providers.example.wires.chat?.base_url).toBe("https://api.example.com/v1");
  expect(instances.work.wires).toEqual(["anthropic", "chat", "responses"]);
  const limits = loadModelLimitsTable(limitsPath, structuredParserForFile(limitsPath));
  expect(limits.warnings).toEqual([]);
  expect(limits.byProvider.example.defaultLimits).toEqual({ context: 262144, output: 65536 });
});
