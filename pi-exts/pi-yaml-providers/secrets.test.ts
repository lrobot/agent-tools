import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { getSecret, resolveSecretScript } from "./secrets";

test("gets the named secret through the script without shell interpolation", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-secret-test-"));
  try {
    const script = path.join(dir, "secret.sh");
    writeFileSync(script, 'printf "%s:%s\\n" "$1" "$2"\n');
    expect(getSecret("key; echo unsafe", script)).toEqual({ ok: true, value: "get:key; echo unsafe" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects missing names, empty output and failed commands without exposing stderr", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-secret-test-"));
  try {
    const script = path.join(dir, "secret.sh");
    writeFileSync(script, 'echo "sensitive diagnostic" >&2\nexit 1\n');
    expect(getSecret("", script).ok).toBe(false);
    expect(getSecret("missing", script)).toEqual({ ok: false });
    writeFileSync(script, "printf '  \\n'\n");
    expect(getSecret("empty", script)).toEqual({ ok: false });
    expect(getSecret("missing", path.join(dir, "absent.sh"))).toEqual({ ok: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AGENT_SECRET_SCRIPT wins over platform defaults", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-secret-test-"));
  const previous = process.env.AGENT_SECRET_SCRIPT;
  try {
    const script = path.join(dir, "custom.sh");
    writeFileSync(script, 'printf "from-explicit:%s\\n" "$2"\n');
    process.env.AGENT_SECRET_SCRIPT = script;
    expect(resolveSecretScript()).toBe(script);
    expect(getSecret("api-key")).toEqual({ ok: true, value: "from-explicit:api-key" });
  } finally {
    if (previous === undefined) delete process.env.AGENT_SECRET_SCRIPT;
    else process.env.AGENT_SECRET_SCRIPT = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing AGENT_SECRET_SCRIPT is reported as absent, not silently ignored", () => {
  const previous = process.env.AGENT_SECRET_SCRIPT;
  try {
    process.env.AGENT_SECRET_SCRIPT = "/definitely/not/here/secret.sh";
    expect(resolveSecretScript()).toBeNull();
    expect(getSecret("anything")).toEqual({ ok: false });
  } finally {
    if (previous === undefined) delete process.env.AGENT_SECRET_SCRIPT;
    else process.env.AGENT_SECRET_SCRIPT = previous;
  }
});
