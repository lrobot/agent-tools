/**
 * Persistence: two stores with different jobs.
 *
 *   branch  -> source of truth for WHAT the goal is. Branch-aware, survives
 *              resume, abandoned /tree branches never leak in.
 *   beacon  -> source of truth for WHETHER IT IS ALIVE RIGHT NOW, which a dead
 *              process cannot report. Explicitly allowed to be stale or lost.
 *
 * The reconcile rule that matters: a paused or terminal state on the branch
 * always wins over a running beacon. That is the panic-button guarantee.
 */

import { type GoalState, initialState, isTerminal } from "./state.ts";

export type BranchEntry = {
  type: string;
  customType?: string;
  data?: unknown;
  message?: { role?: string; usage?: { cost?: { total?: number } } };
};

export type Beacon = {
  state: string;
  round: number;
  heartbeatAt: number;
  pid: number;
};

function isGoalState(v: unknown): v is GoalState {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.state !== "string") return false;
  if (o.goal === null) return true;
  if (typeof o.goal !== "object" || o.goal === null) return false;
  const g = o.goal as Record<string, unknown>;
  return (
    typeof g.objective === "string" &&
    typeof g.verify === "string" &&
    typeof g.startedAt === "number" &&
    typeof g.budget === "object" &&
    Array.isArray(g.fingerprints)
  );
}

export function reconstruct(branch: BranchEntry[]): GoalState {
  let found: GoalState = initialState();
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== "goal-state") continue;
    if (isGoalState(entry.data)) found = entry.data;
  }
  return found;
}

export type ReconcileInput = {
  branch: GoalState;
  beacon: Beacon | null;
  now: number;
};

/**
 * Branch wins on paused and terminal. The beacon may only contribute liveness
 * detail (round display) while the branch says the goal is running.
 */
export function reconcile({ branch, beacon }: ReconcileInput): GoalState {
  if (!branch.goal) return initialState();

  // A human pressed pause/abort, or the goal finished. The supervisor does not
  // get a vote.
  if (branch.state !== "running" || isTerminal(branch.state)) return branch;

  if (!beacon || beacon.state !== "running") return branch;

  return {
    state: branch.state,
    goal: { ...branch.goal, round: Math.max(branch.goal.round, beacon.round) },
  };
}

export function makeBeacon(s: GoalState, now: number, pid: number): Beacon {
  return {
    state: s.state,
    round: s.goal?.round ?? 0,
    heartbeatAt: now,
    pid,
  };
}