import { execFileSync } from "child_process";
import os from "os";
import path from "path";

export function getSecret(
  name: string,
  script = process.env.AGENT_SECRET_SCRIPT || path.join(os.homedir(), ".local", "bin", "secret.sh"),
): { ok: true; value: string } | { ok: false } {
  if (!name) return { ok: false };
  try {
    const value = execFileSync("bash", [script, "get", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return value ? { ok: true, value } : { ok: false };
  } catch {
    return { ok: false };
  }
}
