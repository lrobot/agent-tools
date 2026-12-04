import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { getSecret } from "./secrets";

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
