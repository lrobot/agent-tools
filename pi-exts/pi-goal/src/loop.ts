/**
 * Loop policy: what happens at the end of every run.
 *
 * This file is pure. It decides; src/index.ts performs.
 *
 * Critical, and learned the hard way in the spike:
 * `before_agent_start` does NOT fire on continuation requests. Every round must
 * therefore carry the objective itself in a boundary `custom_message`. Anything
 * that must be seen each round has to travel here.
 */

import { createHash } from "node:crypto";
import {
  budgetsExhausted,
  type Goal,
  type GoalState,
  isTerminal,
  stallLevel,
} from "./state.ts";

const STALL_NUDGE = 5;
const STALL_PAUSE = 10;

export type Decision =
  | { kind: "stop" }
  | { kind: "budget"; reason: "cost" | "rounds" | "hours" }
  | { kind: "stalled" }
  | { kind: "continue"; extraInstruction: string };

export type DecisionInput = {
  spentUsd: number;
  now: number;
  fingerprint: string;
};

export function continuationDecision(s: GoalState, input: DecisionInput): Decision {
  if (!s.goal) return { kind: "stop" };
  if (s.state !== "running" || isTerminal(s.state)) return { kind: "stop" };

  const exhausted = budgetsExhausted(s.goal, s.goal.budget, input.spentUsd, input.now);
  if (exhausted) return { kind: "budget", reason: exhausted };

  const level = stallLevel(s.goal.fingerprints, input.fingerprint);
  if (level >= STALL_PAUSE) return { kind: "stalled" };
  if (level >= STALL_NUDGE) {
    return {
      kind: "continue",
      extraInstruction:
        "No observable progress in the last several rounds. Change approach, " +
        "or call goal_blocked with a reason. Do not repeat the same action.",
    };
  }
  return { kind: "continue", extraInstruction: "" };
}

function fmtUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

function fmtElapsed(ms: number): string {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

/**
 * The text injected every round. It restates the operator's words verbatim so
 * compaction cannot erase them, and it makes the budget visible so the model
 * can budget its own effort.
 */
export function renderObjective(goal: Goal, spentUsd: number, now: number): string {
  const b = goal.budget;
  const lines = [
    "OBJECTIVE (verbatim, restated every round so compaction cannot erase it):",
    goal.objective,
    "",
    `verify command: ${goal.verify}`,
    `budget: ${fmtUsd(spentUsd)} / ${fmtUsd(b.costUsd)}, ${goal.round} / ${b.rounds} rounds, ${fmtElapsed(now - goal.startedAt)} / ${b.hours}h`,
  ];
  if (goal.progress) lines.push(`last reported progress: ${goal.progress}`);
  if (goal.nextStep) lines.push(`planned next step: ${goal.nextStep}`);
  lines.push(
    "",
    "Rules: work on the objective. The goal is not finished until the verify command",
    "exits 0; call goal_done to request that check. Use goal_update to record progress.",
    "If you cannot proceed, call goal_blocked with a reason instead of looping.",
  );
  return lines.join("\n");
}

export type FingerprintInput = {
  gitStatus: string;
  gitDiffStat: string;
  touchedFiles: string[];
  lastVerifyCode: number | null;
};

export function progressFingerprint(i: FingerprintInput): string {
  const payload = JSON.stringify({
    s: i.gitStatus,
    d: i.gitDiffStat,
    f: [...i.touchedFiles].sort(),
    v: i.lastVerifyCode,
  });
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

/**
 * Re-derive spend from the session branch instead of keeping a counter. A
 * counter can be reset by a process restart or inflated by a /tree branch
 * change; the branch cannot lie about what was actually billed.
 */
export function costFromBranch(
  branch: { type: string; message?: { role?: string; usage?: { cost?: { total?: number } } } }[],
): number {
  let usd = 0;
  for (const e of branch) {
    if (e.type !== "message") continue;
    if (e.message?.role !== "assistant") continue;
    usd += e.message.usage?.cost?.total ?? 0;
  }
  return usd;
}