import assert from "node:assert";
import { test } from "node:test";
import {
  budgetsExhausted,
  type Goal,
  type GoalBudget,
  type GoalState,
  initialState,
  isTerminal,
  makeGoal,
  reduce,
  shouldContinue,
  stallLevel,
} from "../src/state.ts";

const budget: GoalBudget = { costUsd: 20, rounds: 300, hours: 8 };
const t0 = 1_800_000_000_000;

function running(over: Partial<Goal> = {}): Goal {
  return { ...makeGoal("fix the tests", "pnpm test", budget, t0), ...over };
}

test("initialState has no goal", () => {
  const s = initialState();
  assert.equal(s.state, "idle");
  assert.equal(s.goal, null);
});

test("set moves idle -> running and records the objective verbatim", () => {
  const s = reduce(initialState(), {
    type: "set",
    objective: "  fix the flaky test in auth  ",
    verify: "pnpm test",
    budget,
    now: t0,
  });
  assert.equal(s.state, "running");
  assert.equal(s.goal?.objective, "fix the flaky test in auth");
  assert.equal(s.goal?.verify, "pnpm test");
  assert.equal(s.goal?.startedAt, t0);
  assert.equal(s.goal?.round, 0);
});

test("objective is never mutated after set", () => {
  const s = reduce(initialState(), {
    type: "set",
    objective: "original",
    verify: "true",
    budget,
    now: t0,
  });
  const next = reduce(s, { type: "update", progress: "did stuff", now: t0 + 1000 });
  assert.equal(next.goal?.objective, "original");
  assert.equal(next.goal?.progress, "did stuff");
});

test("pause stops continuation, resume restores it", () => {
  let s = reduce(initialState(), {
    type: "set",
    objective: "o",
    verify: "true",
    budget,
    now: t0,
  });
  assert.equal(shouldContinue(s, t0), true);

  s = reduce(s, { type: "pause", reason: "human", now: t0 + 1 });
  assert.equal(s.state, "paused");
  assert.equal(shouldContinue(s, t0 + 2), false);
  assert.equal(s.goal?.pausedReason, "human");

  s = reduce(s, { type: "resume", now: t0 + 3 });
  assert.equal(s.state, "running");
  assert.equal(shouldContinue(s, t0 + 4), true);
  assert.equal(s.goal?.pausedReason, undefined);
});

test("abort always pauses and never auto-resumes", () => {
  let s = reduce(initialState(), {
    type: "set",
    objective: "o",
    verify: "true",
    budget,
    now: t0,
  });
  s = reduce(s, { type: "abort", now: t0 + 10 });
  assert.equal(s.state, "paused");
  assert.equal(s.goal?.pausedReason, "abort");
  // Even a resume-shaped event without an explicit type must not restart.
  assert.equal(shouldContinue(s, t0 + 11), false);
});

test("resume is allowed after abort, but only explicitly", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  s = reduce(s, { type: "abort", now: t0 + 1 });
  s = reduce(s, { type: "resume", now: t0 + 2 });
  assert.equal(s.state, "running");
});

test("clear returns to idle and drops the goal", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  s = reduce(s, { type: "clear", now: t0 + 1 });
  assert.equal(s.state, "idle");
  assert.equal(s.goal, null);
});

test("done is terminal and stops continuation", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  s = reduce(s, { type: "done", summary: "all green", now: t0 + 5 });
  assert.equal(s.state, "done");
  assert.equal(isTerminal(s.state), true);
  assert.equal(shouldContinue(s, t0 + 6), false);
  assert.equal(s.goal?.summary, "all green");
});

test("budget exhaustion is terminal, not paused", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  s = reduce(s, { type: "budget_exceeded", reason: "rounds", now: t0 + 7 });
  assert.equal(s.state, "budget");
  assert.equal(isTerminal(s.state), true);
  assert.equal(shouldContinue(s, t0 + 8), false);
  assert.equal(s.goal?.budgetReason, "rounds");
});

test("blocked is non-terminal: the operator can resume", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  s = reduce(s, { type: "blocked", reason: "needs credentials", now: t0 + 9 });
  assert.equal(s.state, "blocked");
  assert.equal(isTerminal(s.state), false);
  assert.equal(shouldContinue(s, t0 + 10), false);
  s = reduce(s, { type: "resume", now: t0 + 11 });
  assert.equal(s.state, "running");
});

test("terminal states reject resume, pause and update", () => {
  const done = reduce(
    reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 }),
    { type: "done", summary: "s", now: t0 + 1 },
  );
  for (const ev of [
    { type: "resume", now: t0 + 2 },
    { type: "pause", reason: "human", now: t0 + 3 },
    { type: "update", progress: "x", now: t0 + 4 },
  ] as const) {
    const after = reduce(done, ev);
    assert.equal(after.state, "done", `state must stay done after ${ev.type}`);
  }
});

test("budgetsExhausted reports which budget tripped, or null", () => {
  const g = running();
  assert.equal(budgetsExhausted(g, budget, 0, t0 + 1000), null);

  assert.equal(
    budgetsExhausted({ ...g, round: 300 }, budget, 0, t0),
    "rounds",
  );
  assert.equal(
    budgetsExhausted(g, budget, 20.01, t0),
    "cost",
  );
  assert.equal(
    budgetsExhausted(g, budget, 0, t0 + 8 * 3600 * 1000),
    "hours",
  );
});

test("budget check precedes continuation", () => {
  // A goal that has spent its rounds must not be granted one more.
  const g = running({ round: 300 });
  const s: GoalState = { goal: g, state: "running" };
  assert.equal(shouldContinue(s, t0), false);
});

test("stallLevel counts consecutive identical fingerprints", () => {
  assert.equal(stallLevel([], "a"), 0);
  assert.equal(stallLevel(["a"], "a"), 1);
  assert.equal(stallLevel(["a", "a"], "a"), 2);
  assert.equal(stallLevel(["a", "a", "b"], "b"), 1);
  assert.equal(stallLevel(["a", "a", "b"], "a"), 0);
});

test("fingerprint history is capped", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  for (let i = 0; i < 40; i++) {
    s = reduce(s, { type: "round", fingerprint: `f${i % 3}`, now: t0 + i });
  }
  assert.ok((s.goal?.fingerprints.length ?? 0) <= 12);
});

test("rounds increment through reduce, not through the caller", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  s = reduce(s, { type: "round", fingerprint: "a", now: t0 + 1 });
  s = reduce(s, { type: "round", fingerprint: "b", now: t0 + 2 });
  assert.equal(s.goal?.round, 2);
});

test("goal round resets only on set, not on resume", () => {
  let s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  s = reduce(s, { type: "round", fingerprint: "a", now: t0 + 1 });
  s = reduce(s, { type: "pause", reason: "human", now: t0 + 2 });
  s = reduce(s, { type: "resume", now: t0 + 3 });
  assert.equal(s.goal?.round, 1);
});

test("set on a running goal is rejected unless forced", () => {
  const s = reduce(initialState(), { type: "set", objective: "o", verify: "true", budget, now: t0 });
  assert.throws(() => reduce(s, { type: "set", objective: "o2", verify: "true", budget, now: t0 + 1 }));
  const forced = reduce(s, {
    type: "set",
    objective: "o2",
    verify: "true",
    budget,
    now: t0 + 2,
    force: true,
  });
  assert.equal(forced.goal?.objective, "o2");
});