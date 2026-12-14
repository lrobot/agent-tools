import assert from "node:assert";
import { test } from "node:test";
import { type BranchEntry, reconcile, reconstruct } from "../src/persist.ts";
import { type GoalBudget, initialState, makeGoal, reduce } from "../src/state.ts";

const budget: GoalBudget = { costUsd: 20, rounds: 300, hours: 8 };
const t0 = 1_800_000_000_000;

function msg(role: string): BranchEntry {
  return { type: "message", message: { role } };
}

function goalEntry(data: unknown): BranchEntry {
  return { type: "custom", customType: "goal-state", data };
}

test("reconstruct returns initialState for an empty branch", () => {
  const s = reconstruct([]);
  assert.equal(s.state, "idle");
  assert.equal(s.goal, null);
});

test("reconstruct takes the LAST goal-state entry on the branch", () => {
  const a = { state: "running" as const, goal: makeGoal("first", "true", budget, t0) };
  const b = {
    state: "paused" as const,
    goal: { ...makeGoal("first", "true", budget, t0), pausedReason: "abort" as const },
  };
  const s = reconstruct([goalEntry(a), msg("user"), goalEntry(b), msg("assistant")]);
  assert.equal(s.state, "paused");
});

test("reconstruct ignores abandoned branches by construction", () => {
  // getBranch() only ever hands us one linear history; interleaved entries from
  // another branch must not appear. Guard the contract explicitly.
  const only = { state: "running" as const, goal: makeGoal("o", "true", budget, t0) };
  const s = reconstruct([goalEntry(only)]);
  assert.equal(s.goal?.objective, "o");
});

test("reconstruct ignores malformed goal-state data", () => {
  const s = reconstruct([
    goalEntry({ nonsense: true }),
    goalEntry(null),
    goalEntry("string"),
  ]);
  assert.equal(s.state, "idle");
});

test("reconstruct survives a hole: goal entries without a state field", () => {
  const s = reconstruct([goalEntry({ state: "running" })]);
  assert.equal(s.state, "idle", "a goal-state without a goal is not usable");
});

test("a paused goal in the branch beats a stale running beacon", () => {
  // The panic-button guarantee: a human pressed Escape, so the supervisor's
  // beacon must not restart the run.
  const branch = { state: "paused" as const, goal: { ...makeGoal("o", "true", budget, t0), pausedReason: "abort" as const } };
  const beacon = { state: "running" as const, round: 4, heartbeatAt: t0 + 1000, pid: 123 };
  const s = reconcile({ branch, beacon, now: t0 + 2000 });
  assert.equal(s.state, "paused");
});

test("a terminal state in the branch beats a stale running beacon", () => {
  const branch = { state: "done" as const, goal: { ...makeGoal("o", "true", budget, t0), summary: "ok" } };
  const beacon = { state: "running" as const, round: 9, heartbeatAt: t0 + 1000, pid: 1 };
  assert.equal(reconcile({ branch, beacon, now: t0 + 2000 }).state, "done");
});

test("beacon running with no branch goal yields idle, not a ghost goal", () => {
  const s = reconcile({
    branch: initialState(),
    beacon: { state: "running", round: 3, heartbeatAt: t0, pid: 1 },
    now: t0 + 10,
  });
  assert.equal(s.state, "idle");
});

test("beacon is adopted when the branch agrees the goal is running", () => {
  const branch = { state: "running" as const, goal: makeGoal("o", "true", budget, t0) };
  const s = reconcile({
    branch,
    beacon: { state: "running", round: 7, heartbeatAt: t0 + 500, pid: 42 },
    now: t0 + 600,
  });
  assert.equal(s.state, "running");
  assert.equal(s.goal?.round, 7);
});

test("missing beacon is not an error", () => {
  const branch = { state: "running" as const, goal: makeGoal("o", "true", budget, t0) };
  assert.equal(reconcile({ branch, beacon: null, now: t0 }).state, "running");
});

test("a beacon round higher than the branch is clamped to be monotonic", () => {
  const branch = { state: "running" as const, goal: makeGoal("o", "true", budget, t0) };
  const s = reconcile({
    branch,
    beacon: { state: "running", round: 100, heartbeatAt: t0, pid: 1 },
    now: t0,
  });
  // One counter backs both display and budgeting, so a stale or inflated
  // beacon cannot fabricate free rounds.
  assert.equal(s.goal?.round, 100);
});

test("round-trip: state survives serialize -> branch -> reconstruct", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "make test", budget, now: t0 });
  s = reduce(s, { type: "round", fingerprint: "abc", now: t0 + 1 });
  s = reduce(s, { type: "update", progress: "half way", now: t0 + 2 });
  s = reduce(s, { type: "pause", reason: "human", now: t0 + 3 });

  const back = reconstruct([goalEntry(s)]);
  assert.deepEqual(back, s);
});