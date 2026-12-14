import assert from "node:assert";
import { test } from "node:test";
import { continuationDecision, costFromBranch, progressFingerprint, renderObjective } from "../src/loop.ts";
import type { BranchEntry } from "../src/persist.ts";
import { type GoalBudget, initialState, makeGoal, reduce } from "../src/state.ts";

const budget: GoalBudget = { costUsd: 20, rounds: 300, hours: 8 };
const t0 = 1_800_000_000_000;

function assistant(cost: number): BranchEntry {
  return { type: "message", message: { role: "assistant", usage: { cost: { total: cost } } } };
}

test("costFromBranch sums only assistant messages", () => {
  const branch: BranchEntry[] = [
    { type: "message", message: { role: "user" } },
    assistant(0.01),
    { type: "message", message: { role: "toolResult" } },
    assistant(0.02),
    { type: "custom", customType: "goal-state", data: {} },
  ];
  assert.ok(Math.abs(costFromBranch(branch) - 0.03) < 1e-9);
});

test("costFromBranch tolerates missing usage", () => {
  const branch: BranchEntry[] = [
    { type: "message", message: { role: "assistant" } },
    { type: "message", message: { role: "assistant", usage: {} } },
  ];
  assert.equal(costFromBranch(branch), 0);
});

test("renderObjective restates the objective verbatim", () => {
  const g = { ...makeGoal("fix the flaky auth test", "pnpm test", budget, t0), round: 7, progress: "found the race" };
  const text = renderObjective(g, 3.1, t0 + 42 * 60 * 1000);
  assert.match(text, /fix the flaky auth test/);
  assert.match(text, /pnpm test/);
  assert.match(text, /\$3\.10 \/ \$20\.00/);
  assert.match(text, /7 \/ 300 rounds/);
  assert.match(text, /42m \/ 8h/);
  assert.match(text, /found the race/);
});

test("renderObjective never claims the goal is already complete", () => {
  const g = makeGoal("o", "true", budget, t0);
  const text = renderObjective(g, 0, t0);
  // Mentioning the words in a rule is fine; asserting completion is not.
  assert.doesNotMatch(text, /goal (is )?(complete|done|finished)/i);
  assert.doesNotMatch(text, /^(complete|done)\b/im);
  // And it must say completion is gated on verify.
  assert.match(text, /verify command/);
  assert.match(text, /exits 0/);
});

test("continuationDecision: not running -> stop", () => {
  const s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  const paused = reduce(s, { type: "pause", reason: "human", now: t0 + 1 });
  const d = continuationDecision(paused, { spentUsd: 0, now: t0 + 2, fingerprint: "f" });
  assert.equal(d.kind, "stop");
});

test("continuationDecision: budget exhausted -> stop with reason", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget: { costUsd: 20, rounds: 3, hours: 8 }, now: t0 });
  s = reduce(s, { type: "round", fingerprint: "f", now: t0 + 1 });
  s = reduce(s, { type: "round", fingerprint: "f", now: t0 + 2 });
  s = reduce(s, { type: "round", fingerprint: "f", now: t0 + 3 });
  const d = continuationDecision(s, { spentUsd: 0, now: t0 + 4, fingerprint: "f" });
  assert.equal(d.kind, "budget");
  assert.equal(d.kind === "budget" && d.reason, "rounds");
});

test("continuationDecision: healthy -> continue", () => {
  const s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  const d = continuationDecision(s, { spentUsd: 0.5, now: t0 + 1000, fingerprint: "f" });
  assert.equal(d.kind, "continue");
});

test("continuationDecision: stall at 5 nudges, at 10 pauses", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  // 5 identical fingerprints in history
  for (let i = 0; i < 5; i++) {
    s = reduce(s, { type: "round", fingerprint: "same", now: t0 + i });
  }
  const nudge = continuationDecision(s, { spentUsd: 0, now: t0 + 100, fingerprint: "same" });
  assert.equal(nudge.kind, "continue");
  assert.match(nudge.kind === "continue" ? nudge.extraInstruction : "", /no observable progress/i);

  for (let i = 0; i < 5; i++) {
    s = reduce(s, { type: "round", fingerprint: "same", now: t0 + 10 + i });
  }
  const stop = continuationDecision(s, { spentUsd: 0, now: t0 + 200, fingerprint: "same" });
  assert.equal(stop.kind, "stalled");
});

test("progressFingerprint is stable for identical inputs and order-insensitive", () => {
  const a = progressFingerprint({ gitStatus: " M a.ts", gitDiffStat: "1 file", touchedFiles: ["a.ts", "b.ts"], lastVerifyCode: 1 });
  const b = progressFingerprint({ gitStatus: " M a.ts", gitDiffStat: "1 file", touchedFiles: ["b.ts", "a.ts"], lastVerifyCode: 1 });
  assert.equal(a, b);
});

test("progressFingerprint changes when anything changes", () => {
  const base = { gitStatus: " M a.ts", gitDiffStat: "1 file", touchedFiles: ["a.ts"], lastVerifyCode: 1 };
  const f0 = progressFingerprint(base);
  assert.notEqual(f0, progressFingerprint({ ...base, gitDiffStat: "2 files" }));
  assert.notEqual(f0, progressFingerprint({ ...base, lastVerifyCode: 0 }));
  assert.notEqual(f0, progressFingerprint({ ...base, touchedFiles: ["a.ts", "c.ts"] }));
  assert.notEqual(f0, progressFingerprint({ ...base, gitStatus: " M a.ts\n?? new" }));
});