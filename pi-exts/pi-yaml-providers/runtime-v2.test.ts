import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

test("v2 runtime reload removes stale wires and keeps last known-good config on errors", async () => {
  const previous = {
    home: process.env.HOME,
    providers: process.env.AGENT_PROVIDERS_YAML,
    instances: process.env.AGENT_INSTANCES_YAML,
    secretScript: process.env.AGENT_SECRET_SCRIPT,
    cacheDir: process.env.AGENT_PROVIDER_CACHE_DIR,
  };
  const home = mkdtempSync(path.join(tmpdir(), "pi-v2-runtime-home-"));
  const bin = path.join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const providersPath = path.join(home, "providers.toml");
  const instancesPath = path.join(home, "instances.toml");
  const secretPath = path.join(bin, "secret.sh");
  writeFileSync(secretPath, "#!/usr/bin/env bash\nprintf 'runtime-test-secret'\n");
  chmodSync(secretPath, 0o700);

  const serverProcess = Bun.spawn([
    process.execPath,
    "-e",
    `const server = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({
          object: "list",
          data: [
            { id: "vendor/gpt", object: "model", context_window: 400000, max_output_tokens: 128000 },
            { id: "claude-sonnet", object: "model", context_window: 200000, max_output_tokens: 16000 }
          ]
        });
      }
    });
    console.log(server.port);
    setInterval(() => {}, 1000);`,
  ], { stdout: "pipe", stderr: "pipe" });
  const serverReader = serverProcess.stdout.getReader();
  const firstServerOutput = await serverReader.read();
  const port = Number(new TextDecoder().decode(firstServerOutput.value).trim());
  if (!Number.isInteger(port) || port <= 0) throw new Error("fixture server did not bind");
  const baseUrl = `http://127.0.0.1:${port}`;

  const writeProviders = (extra = "") => writeFileSync(providersPath, `version = 2
[providers.example]
super_base_url = "${baseUrl}"
catalog_url = ""
${extra}
[providers.example.models.fast]
upstream = "vendor/gpt"
wires = ["chat", "responses"]
[providers.example.models."claude-sonnet"]
wires = ["anthropic"]
`);
  const writeInstances = (wires: string) => writeFileSync(instancesPath, `version = 2
[instances.work]
provider_name = "example"
secret_key_name = "runtime"
wires = [${wires}]
`);
  writeProviders();
  writeInstances('"anthropic", "chat", "responses"');

  process.env.HOME = home;
  process.env.AGENT_PROVIDERS_YAML = providersPath;
  process.env.AGENT_INSTANCES_YAML = instancesPath;
  process.env.AGENT_SECRET_SCRIPT = secretPath;
  process.env.AGENT_PROVIDER_CACHE_DIR = path.join(home, "cache");

  const registrations = new Map<string, any>();
  const commands = new Map<string, any>();
  const removed: string[] = [];
  const notifications: Array<{ message: string; level: string }> = [];
  const pi = {
    registerProvider: (id: string, config: any) => registrations.set(id, config),
    unregisterProvider: (id: string) => {
      registrations.delete(id);
      removed.push(id);
    },
    registerCommand: (name: string, command: any) => commands.set(name, command),
    on: () => {},
  };
  const ctx = { ui: { notify: (message: string, level: string) => notifications.push({ message, level }) } };

  try {
    const extension = (await import(`./index.ts?runtime=${Date.now()}-${Math.random()}`)).default;
    await extension(pi);
    expect([...registrations.keys()].sort()).toEqual(["work-anthropic", "work-openai", "work-responses"]);

    await commands.get("modelcatalog").handler("work", ctx);
    expect(notifications.some((entry) => entry.message.includes("fast -> vendor/gpt"))).toBe(true);
    await commands.get("modelcontext").handler("work", ctx);
    expect(notifications.some((entry) => entry.message.includes("ctx=") && entry.message.includes("out="))).toBe(true);

    writeInstances('"anthropic", "chat"');
    await commands.get("modelreload").handler("work", ctx);
    expect([...registrations.keys()].sort()).toEqual(["work-anthropic", "work-openai"]);
    expect(removed).toEqual(["work-responses"]);

    const lastGood = [...registrations.entries()];
    writeProviders("unknown_field = true\n");
    await commands.get("modelreload").handler("work", ctx);
    expect([...registrations.entries()]).toEqual(lastGood);
    expect(notifications.at(-1)?.message).toMatch(/kept last known-good registrations/);
  } finally {
    serverProcess.kill();
    await serverProcess.exited;
    if (previous.home === undefined) delete process.env.HOME;
    else process.env.HOME = previous.home;
    if (previous.providers === undefined) delete process.env.AGENT_PROVIDERS_YAML;
    else process.env.AGENT_PROVIDERS_YAML = previous.providers;
    if (previous.instances === undefined) delete process.env.AGENT_INSTANCES_YAML;
    else process.env.AGENT_INSTANCES_YAML = previous.instances;
    if (previous.secretScript === undefined) delete process.env.AGENT_SECRET_SCRIPT;
    else process.env.AGENT_SECRET_SCRIPT = previous.secretScript;
    if (previous.cacheDir === undefined) delete process.env.AGENT_PROVIDER_CACHE_DIR;
    else process.env.AGENT_PROVIDER_CACHE_DIR = previous.cacheDir;
  }
});

test("legacy YAML keeps model-name grouping and provider registration IDs", async () => {
  const previous = {
    providers: process.env.AGENT_PROVIDERS_YAML,
    instances: process.env.AGENT_INSTANCES_YAML,
    secretScript: process.env.AGENT_SECRET_SCRIPT,
    cacheDir: process.env.AGENT_PROVIDER_CACHE_DIR,
  };
  const dir = mkdtempSync(path.join(tmpdir(), "pi-legacy-runtime-"));
  const cacheDir = path.join(dir, "cache");
  mkdirSync(cacheDir, { recursive: true });
  const providersPath = path.join(dir, "providers.yaml");
  const instancesPath = path.join(dir, "instances.yaml");
  const secretPath = path.join(dir, "secret.sh");
  writeFileSync(providersPath, `example:
  base_url: https://api.example.com
  models:
    short-gpt: gpt-5
    claude: claude-sonnet
`);
  writeFileSync(instancesPath, `work:
  provider_name: example
  secret_key_name: runtime
`);
  writeFileSync(secretPath, "#!/usr/bin/env bash\nprintf 'runtime-test-secret'\n");
  chmodSync(secretPath, 0o700);
  writeFileSync(path.join(cacheDir, "work.json"), JSON.stringify({
    fetchedAt: Date.now(),
    models: [
      { id: "gpt-5", contextWindow: 400000, maxTokens: 128000 },
      { id: "claude-sonnet", contextWindow: 200000, maxTokens: 16000 },
    ],
  }));

  process.env.AGENT_PROVIDERS_YAML = providersPath;
  process.env.AGENT_INSTANCES_YAML = instancesPath;
  process.env.AGENT_SECRET_SCRIPT = secretPath;
  process.env.AGENT_PROVIDER_CACHE_DIR = cacheDir;
  const registrations = new Map<string, any>();
  const pi = {
    registerProvider: (id: string, config: any) => registrations.set(id, config),
    unregisterProvider: () => {},
    registerCommand: () => {},
    on: () => {},
  };

  try {
    const extension = (await import(`./index.ts?legacy-runtime=${Date.now()}-${Math.random()}`)).default;
    await extension(pi);
    expect([...registrations.keys()].sort()).toEqual(["work", "work-openai"]);
    const anthropic = registrations.get("work");
    const chat = registrations.get("work-openai");
    expect(anthropic.api).toBe("anthropic-messages");
    expect((anthropic.models as any[]).map((model) => model.id)).toEqual(["claude-sonnet"]);
    expect(chat.api).toBe("openai-completions");
    expect((chat.models as any[]).map((model) => model.id)).toEqual(["gpt-5"]);
  } finally {
    for (const [key, value] of Object.entries({
      AGENT_PROVIDERS_YAML: previous.providers,
      AGENT_INSTANCES_YAML: previous.instances,
      AGENT_SECRET_SCRIPT: previous.secretScript,
      AGENT_PROVIDER_CACHE_DIR: previous.cacheDir,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
