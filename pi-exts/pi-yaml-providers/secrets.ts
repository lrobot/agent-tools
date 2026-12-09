// secrets.ts: fetch one secret through the user's secret command.
//
// The secret store is a per-machine choice. On macOS/Linux it is usually a bash
// wrapper around fnox; on Windows it is a PowerShell wrapper around the same
// fnox store, because Windows has no reliable bash on PATH (System32\bash.exe
// is the WSL launcher and cannot see native Windows paths such as
// C:\Users\...\.ssh).
//
// Contract: run the wrapper with `get <name>` and read the token from stdout.
// A wrapper may be secret.sh, secret.ps1, or secret.cmd.
//
// Resolution order:
//   1. AGENT_SECRET_SCRIPT (explicit path, any platform)
//   2. platform-preferred extensions in each search directory
//        Windows: .ps1, .cmd, .sh     other: .sh
//   3. search directories, in order:
//        ~/.local/bin, ~/.ssh, ~
//
// stderr is always swallowed: a failing store can print a diagnostic naming the
// secret, and callers only need "present" versus "missing".
import { execFileSync } from "child_process";
import { existsSync } from "fs";
import os from "os";
import path from "path";
import { IS_WIN, resolveBash } from "../../ts-lib/lib";

export type SecretResult = { ok: true; value: string } | { ok: false };

function scriptExtensions(): string[] {
  return IS_WIN ? [".ps1", ".cmd", ".sh"] : [".sh"];
}

function searchDirs(): string[] {
  const home = os.homedir();
  return [path.join(home, ".local", "bin"), path.join(home, ".ssh"), home];
}

/** Locate the wrapper file, honouring the platform's preferred extension. */
export function resolveSecretScript(): string | null {
  const explicit = process.env.AGENT_SECRET_SCRIPT;
  if (explicit) return existsSync(explicit) ? explicit : null;
  for (const dir of searchDirs()) {
    for (const ext of scriptExtensions()) {
      const candidate = path.join(dir, `secret${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function runSecret(script: string, name: string): string {
  const ext = path.extname(script).toLowerCase();
  const options = { encoding: "utf8" as const, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };

  if (ext === ".ps1") {
    return execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "get", name],
      options,
    );
  }
  if (ext === ".cmd" || ext === ".bat") {
    return execFileSync(process.env.ComSpec || "cmd.exe", ["/c", script, "get", name], options);
  }
  return execFileSync(resolveBash(), [script, "get", name], options);
}

export function getSecret(name: string, scriptPath?: string): SecretResult {
  if (!name) return { ok: false };
  const script = scriptPath ?? resolveSecretScript();
  if (!script) return { ok: false };

  try {
    const value = runSecret(script, name).trim();
    return value ? { ok: true, value } : { ok: false };
  } catch {
    return { ok: false };
  }
}
