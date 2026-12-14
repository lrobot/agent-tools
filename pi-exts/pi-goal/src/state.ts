/**
 * pi-goal state machine.
 *
 * Pure functions and immutable data only. No Pi imports here: every rule in
 * this file is unit-testable without an agent session, and the extension layer
 * in src/index.ts is a thin adapter over `reduce`.
 *
 * Design invariants (see docs/design-pi-goal.md):
 *  - The objective is the operator's words and is never mutated after `set`.
 *  - Abort always pauses. Nothing resumes without an explicit `resume`.
 *  - Budget is evaluated BEFORE granting continuation.
 *  - `done` and `budget` are terminal. `paused` and `blocked` are not.
 */

export type GoalStatus = "idle" | "running" | "paused" | "blocked" | "done" | "budget";

export type BudgetReason = "cost" | "rounds" | "hours";

export type PausedReason = "human" | "abort" | "stalled";

export type GoalBudget = {
  /** Maximum spend in USD. */
  costUsd: number;
  /** Maximum continuation rounds. */
  rounds: number;
  /** Maximum wall-clock hours since the goal started. */
  hours: number;
};

export const DEFAULT_BUDGET: GoalBudget = { costUsd: 20, rounds: 300, hours: 8 };

export type Goal = {
  objective: string;
  verify: string;
  startedAt: number;
  budget: GoalBudget;
  /** Completed continuation rounds. One counter, not two: `round` and
   * `roundsSpent` used to be separate and could drift. */
  round: number;
  progress?: string;
  nextStep?: string;
  summary?: string;
  pausedReason?: PausedReason;
  budgetReason?: BudgetReason;
  blockedReason?: string;
  /** Rolling history of progress fingerprints, capped. */
  fingerprints: string[];
};

export type GoalState = {
  state: GoalStatus;
  goal: Goal | null;
};

const FINGERPRINT_CAP = 12;

export function initialState(): GoalState {
  return { state: "idle", goal: null };
}

export function makeGoal(
  objective: string,
  verify: string,
  budget: GoalBudget,
  now: number,
): Goal {
  return {
    objective,
    verify,
    startedAt: now,
    budget,
    round: 0,
    fingerprints: [],
  };
}

export function isTerminal(state: GoalStatus): boolean {
  return state === "done" || state === "budget";
}

/** True when the loop may issue another provider request. */
export function shouldContinue(s: GoalState, now: number): boolean {
  if (s.state !== "running" || !s.goal) return false;
  return budgetsExhausted(s.goal, s.goal.budget, 0, now) === null;
}

/** Returns the first exhausted budget, or null. Order is deterministic. */
export function budgetsExhausted(
  goal: Goal,
  budget: GoalBudget,
  spentUsd: number,
  now: number,
): BudgetReason | null {
  if (goal.round >= budget.rounds) return "rounds";
  if (spentUsd >= budget.costUsd) return "cost";
  if (now - goal.startedAt >= budget.hours * 3600 * 1000) return "hours";
  return null;
}

/** Consecutive trailing rounds whose fingerprint equals `current`. */
export function stallLevel(history: string[], current: string): number {
  let n = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i] !== current) break;
    n++;
  }
  return n;
}

export type GoalEvent =
  | {
      type: "set";
      objective: string;
      verify: string;
      budget: GoalBudget;
      now: number;
      force?: boolean;
    }
  | { type: "pause"; reason: PausedReason; now: number }
  | { type: "resume"; now: number }
  | { type: "clear"; now: number }
  | { type: "done"; summary: string; now: number }
  | { type: "blocked"; reason: string; now: number }
  | { type: "budget_exceeded"; reason: BudgetReason; now: number }
  | { type: "abort"; now: number }
  | { type: "update"; progress: string; nextStep?: string; now: number }
  | { type: "round"; fingerprint: string; now: number };

export function reduce(s: GoalState, ev: GoalEvent): GoalState {
  switch (ev.type) {
    case "set": {
      if (s.state === "running" && !ev.force) {
        throw new Error(
          "a goal is already running; pass force to replace it, or clear it first",
        );
      }
      return {
        state: "running",
        goal: makeGoal(ev.objective.trim(), ev.verify, ev.budget, ev.now),
      };
    }

    case "clear":
      return initialState();

    case "abort": {
      if (!s.goal || isTerminal(s.state)) return s;
      if (s.state !== "running") return s;
      return {
        state: "paused",
        goal: { ...s.goal, pausedReason: "abort" },
      };
    }

    case "pause": {
      if (!s.goal || isTerminal(s.state) || s.state !== "running") return s;
      return {
        state: "paused",
        goal: { ...s.goal, pausedReason: ev.reason },
      };
    }

    case "resume": {
      if (!s.goal || isTerminal(s.state)) return s;
      if (s.state === "running") return s;
      const { pausedReason: _p, blockedReason: _b, ...rest } = s.goal;
      return { state: "running", goal: rest };
    }

    case "done": {
      if (!s.goal || isTerminal(s.state)) return s;
      return { state: "done", goal: { ...s.goal, summary: ev.summary } };
    }

    case "blocked": {
      if (!s.goal || isTerminal(s.state)) return s;
      return {
        state: "blocked",
        goal: { ...s.goal, blockedReason: ev.reason },
      };
    }

    case "budget_exceeded": {
      if (!s.goal || isTerminal(s.state)) return s;
      return { state: "budget", goal: { ...s.goal, budgetReason: ev.reason } };
    }

    case "update": {
      // Progress is model-reportable; the objective is not.
      if (!s.goal) return s;
      return {
        state: s.state,
        goal: { ...s.goal, progress: ev.progress, nextStep: ev.nextStep },
      };
    }

    case "round": {
      if (!s.goal) return s;
      const fingerprints = [...s.goal.fingerprints, ev.fingerprint].slice(
        -FINGERPRINT_CAP,
      );
      return {
        state: s.state,
        goal: {
          ...s.goal,
          round: s.goal.round + 1,
          fingerprints,
        },
      };
    }
  }
}