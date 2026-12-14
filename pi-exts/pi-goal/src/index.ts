/**
 * pi-goal - attached code
 *
 * Wires the pure state machine (src/state.ts) and loop policy (src/loop.ts) to
 * Pi's lifecycle. Keep this file thin: decisions belong in the pure modules so
 * they stay testable without an agent session.
 *
 * Two hard-won rules from the spike (docs/design-pi-goal-spike.md):
 *
 *   1. `before_agent_start` does NOT fire on continuation requests. It is used
 *      here ONLY for first-run setup. Anything that must be seen every round
 *      travels in the boundary `custom_message`. If you add per-round state to
 *      `before_agent_start`, it will silently stop appearing after round 1.
 *
 *   2. Errors and aborts are hard exits at the boundary. `continue: true`
 *      cannot resurrect a failed run, so crash recovery is the supervisor's job
 *      (bin/pi-goal.mjs), not this file's.
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { continuationDecision, costFromBranch, progressFingerprint, renderObjective } from "./loop.ts";
import { type Beacon, type BranchEntry, makeBeacon, reconcile, reconstruct } from "./persist.ts";
import {
  DEFAULT_BUDGET,
  type GoalBudget,
  type GoalState,
  initialState,
  reduce,
} from "./state.ts";

const GOAL_ENTRY = "goal-state";

function now(): number {
  return Date.now();
}

const DEBUG = process.env.PI_GOAL_DEBUG === "1";
function dbg(kind: string, data: Record<string, unknown> = {}): void {
  if (!DEBUG) return;
  try {
    appendFileSync("/tmp/pi-goal-debug.jsonl", JSON.stringify({ t: Date.now(), kind, ...data }) + "\n");
  } catch {
    // diagnostics must never break the loop
  }
}

function formatStop(s: GoalState): string {
  const g = s.goal;
  if (!g) return "pi-goal: no goal";
  switch (s.state) {
    case "done":
      return `pi-goal: goal done. ${g.summary ?? ""} verify \`${g.verify}\` passed.`;
    case "budget":
      return `pi-goal: stopped, budget exhausted (${g.budgetReason}). ${g.round} rounds, objective: ${g.objective}`;
    case "paused":
      return `pi-goal: paused (${g.pausedReason}). Resume with /goal resume.`;
    case "blocked":
      return `pi-goal: blocked. ${g.blockedReason ?? ""} Resume with /goal resume.`;
    default:
      return `pi-goal: ${s.state}`;
  }
}

export default function (pi: ExtensionAPI) {
  let state: GoalState = initialState();
  let lastTouchedFiles: string[] = [];
  let lastVerifyCode: number | null = null;
  // The boundary handler receives a stale ctx (its sessionManager throws), so
  // spend cannot be re-derived from the branch there. Track it from message_end,
  // which does carry fresh usage, and reconcile with the branch whenever a live
  // ctx is available.
  let spentUsd = 0;

  const beaconPath = (ctx: ExtensionContext) => join(ctx.cwd, ".pi", "goal.json");

  function readBeacon(ctx: ExtensionContext): Beacon | null {
    try {
      return JSON.parse(readFileSync(beaconPath(ctx), "utf8")) as Beacon;
    } catch {
      return null;
    }
  }

  function writeBeacon(ctx: ExtensionContext, s: GoalState): void {
    if (!s.goal) return;
    try {
      const p = beaconPath(ctx);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, JSON.stringify(makeBeacon(s, now(), process.pid), null, 2));
    } catch {
      // The beacon is best-effort by design: it reports liveness, and a failure
      // to write it must never break the loop.
    }
  }

  function branchEntries(ctx: ExtensionContext): BranchEntry[] {
    return ctx.sessionManager.getBranch() as unknown as BranchEntry[];
  }

  function persist(s: GoalState): void {
    state = s;
    // appendEntry enters the session, not the LLM context. That is what makes
    // reconstruct() cheap and compaction-proof.
    pi.appendEntry(GOAL_ENTRY, s);
  }

  /**
   * Inside `agent_before_settle` Pi owns entry resolution: calling
   * pi.appendEntry() there yields "turn_end could not resolve the persisted
   * assistant entry ID". So a boundary records the new state as a draft entry
   * and only updates the in-memory copy.
   */
  function boundaryCommit(s: GoalState) {
    state = s;
    return { type: "custom" as const, customType: GOAL_ENTRY, data: s };
  }

  function load(ctx: ExtensionContext): void {
    // A boundary handler gets a stale ctx whose sessionManager throws. Fall back
    // to the in-memory copy there rather than failing the round.
    let branch: BranchEntry[];
    try {
      branch = branchEntries(ctx);
    } catch {
      // Boundary handlers get a stale ctx whose sessionManager throws. The
      // in-memory copy is authoritative for the round in flight.
      return;
    }
    state = reconcile({ branch: reconstruct(branch), beacon: readBeacon(ctx), now: now() });
  }

  // ---------------------------------------------------------------- lifecycle

  pi.on("session_start", async (event, ctx) => {
    load(ctx);
    dbg("session_start", { reason: event.reason, state: state.state, hasGoal: !!state.goal });
    if (state.goal && state.state === "running") {
      pi.setSessionName(`goal: ${state.goal.objective.slice(0, 48)}`);
    }
  });

  pi.on("message_end", async (event) => {
    const m = event.message as { role?: string; usage?: { cost?: { total?: number } } };
    if (m.role !== "assistant") return;
    spentUsd += m.usage?.cost?.total ?? 0;
  });

  pi.on("session_tree", async (_event, ctx) => {
    // /tree switches the active branch. The goal lives in the branch, so
    // re-read it rather than trusting the in-memory copy.
    load(ctx);
  });

  // First-run only. See rule 1 at the top of this file.
  pi.on("before_agent_start", async (event, ctx) => {
    load(ctx);
    if (state.goal && state.state === "running" && event.messageType === "user") {
      pi.setSessionName(`goal: ${state.goal.objective.slice(0, 48)}`);
    }
  });

  pi.on("tool_call", async (event) => {
    const name = (event as { toolName?: string }).toolName;
    if (!name) return;
    const input = (event as { input?: Record<string, unknown> }).input;
    const path = typeof input?.path === "string" ? input.path : undefined;
    if (path && (name === "edit" || name === "write")) {
      lastTouchedFiles = [...new Set([...lastTouchedFiles, path])].slice(-40);
    }
  });

  // ---------------------------------------------------------- the continuation

  pi.on("agent_before_settle", settle);

  async function settle(event: any, ctx: ExtensionContext): Promise<any> {
    load(ctx);

    const stop = (s2: GoalState, notice: string) => {
      const entry = boundaryCommit(s2);
      writeBeacon(ctx, state);
      return {
        entries: [
          ...(event.entries ?? []),
          entry,
          { type: "custom" as const, customType: "goal-notice", data: { text: notice } },
        ],
      };
    };

    if (event.outcome === "aborted") {
      // The panic button. Always pause; never rely on the supervisor to guess.
      stop(reduce(state, { type: "abort", now: now() }), formatStop(reduce(state, { type: "abort", now: now() })));
      return;
    }

    if (state.state !== "running" || !state.goal) {
      dbg("settle_skip", { state: state.state, hasGoal: !!state.goal });
      return;
    }

    const fp = await fingerprint(ctx);
    const decision = continuationDecision(state, { spentUsd, now: now(), fingerprint: fp });
    if (decision.kind === "stop") return;

    if (decision.kind === "budget") {
      const s2 = reduce(state, { type: "budget_exceeded", reason: decision.reason, now: now() });
      return stop(s2, formatStop(s2));
    }

    if (decision.kind === "stalled") {
      const s2 = reduce(state, { type: "pause", reason: "stalled", now: now() });
      return stop(
        s2,
        `pi-goal: paused, no observable progress for several rounds. Objective: ${state.goal.objective}`,
      );
    }

    // The current round has already run. Granting the next one is the decision,
    // and the check is "is there room for one more": round 0 came from the
    // operator's own message, so allowing `budget.rounds` continuations means
    // stopping when round + 1 would exceed the limit.
    const advanced = reduce(state, { type: "round", fingerprint: fp, now: now() });
    const after = advanced.goal!;
    const roundEntry = boundaryCommit(advanced);
    writeBeacon(ctx, state);

    if (after.round >= after.budget.rounds) {
      const s2 = reduce(state, { type: "budget_exceeded", reason: "rounds", now: now() });
      return stop(s2, formatStop(s2));
    }

    const body = renderObjective(after, spentUsd, now());
    const extra = decision.extraInstruction ? `\n\n${decision.extraInstruction}` : "";

    return {
      entries: [
        ...(event.entries ?? []),
        roundEntry,
        {
          type: "custom_message" as const,
          customType: "goal-objective",
          content: `${body}${extra}`,
          display: true,
        },
      ],
      continue: true,
    };
  }

  async function fingerprint(ctx: ExtensionContext): Promise<string> {
    const git = async (args: string[]) => {
      try {
        const r = await pi.exec("git", args, { cwd: ctx.cwd, timeout: 10_000 });
        return r.code === 0 ? r.stdout : "";
      } catch {
        return "";
      }
    };
    return progressFingerprint({
      gitStatus: await git(["status", "--porcelain"]),
      gitDiffStat: await git(["diff", "--stat"]),
      touchedFiles: lastTouchedFiles,
      lastVerifyCode,
    });
  }

  // ---------------------------------------------------------------- the tools

  pi.registerTool({
    name: "goal_update",
    label: "Goal Update",
    description:
      "Record progress on the current pi-goal objective. Call this when you have made concrete progress, so the loop can tell progress from spinning.",
    promptSnippet: "Record progress toward the current objective",
    promptGuidelines: [
      "Call goal_status first if you do not know the current objective.",
      "Only call goal_done when you believe the verify command will pass; pi-goal runs it and refuses completion on a non-zero exit.",
    ],
    parameters: Type.Object({
      progress: Type.String({ description: "What you accomplished, one or two sentences" }),
      nextStep: Type.Optional(Type.String({ description: "What you plan to do next" })),
    }),
    async execute(_id, params) {
      persist(reduce(state, { type: "update", progress: params.progress, nextStep: params.nextStep, now: now() }));
      return {
        content: [{ type: "text" as const, text: `Recorded. Round ${state.goal?.round ?? 0}.` }],
        details: { progress: params.progress },
      };
    },
  });

  pi.registerTool({
    name: "goal_status",
    label: "Goal Status",
    description: "Report the current pi-goal objective, state, round, and budget.",
    promptSnippet: "Read the current objective and remaining budget",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _update, ctx) {
      const g = state.goal;
      if (!g) {
        return { content: [{ type: "text" as const, text: "No goal is set." }], details: {} };
      }
      const spent = costFromBranch(branchEntries(ctx));
      return {
        content: [
          {
            type: "text" as const,
            text: [
              `state: ${state.state}`,
              `objective: ${g.objective}`,
              `verify: ${g.verify}`,
              `round: ${g.round} / ${g.budget.rounds}`,
              `spent: $${spent.toFixed(2)} / $${g.budget.costUsd.toFixed(2)}`,
              `last progress: ${g.progress ?? "(none reported)"}`,
            ].join("\n"),
          },
        ],
        details: { state: state.state, round: g.round, spent },
      };
    },
  });

  pi.registerTool({
    name: "goal_done",
    label: "Goal Done",
    description:
      "Request completion. pi-goal runs the goal's verify command; the goal is only marked done when it exits 0. Otherwise you get the failure output and must continue.",
    promptSnippet: "Request goal completion; the verify command decides",
    parameters: Type.Object({
      summary: Type.String({ description: "What was accomplished" }),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      const g = state.goal;
      if (!g) {
        return { content: [{ type: "text" as const, text: "No goal is set." }], details: {} };
      }
      let code = 1;
      let out = "";
      try {
        const r = await pi.exec("/bin/sh", ["-c", g.verify], { cwd: ctx.cwd, timeout: 15 * 60_000 });
        code = r.code;
        out = `${r.stdout}\n${r.stderr}`.trim().slice(-4000);
      } catch (err) {
        out = `verify failed to run: ${(err as Error).message}`;
      }
      lastVerifyCode = code;

      if (code === 0) {
        persist(reduce(state, { type: "done", summary: params.summary, now: now() }));
        writeBeacon(ctx, state);
        return {
          content: [{ type: "text" as const, text: `Verify passed. Goal done.` }],
          details: { code, output: out },
        };
      }

      // Not done. The loop continues; the model gets the failure to work from.
      return {
        content: [
          {
            type: "text" as const,
            text: `Verify command exited ${code}. The goal is NOT done. Output:\n${out}\n\nFix the failure and call goal_done again.`,
          },
        ],
        details: { code, output: out },
        isError: true,
      };
    },
  });

  pi.registerTool({
    name: "goal_blocked",
    label: "Goal Blocked",
    description:
      "Report that you cannot proceed and stop the loop. Use this instead of spinning on the same failing action.",
    promptSnippet: "Stop the loop because the objective cannot proceed",
    parameters: Type.Object({
      reason: Type.String({ description: "What is blocking, and what a human would need to do" }),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      persist(reduce(state, { type: "blocked", reason: params.reason, now: now() }));
      writeBeacon(ctx, state);
      return {
        content: [{ type: "text" as const, text: `Marked blocked. The loop stops; a human will resume it.` }],
        details: { reason: params.reason },
      };
    },
  });

  // -------------------------------------------------------------- the command

  // ---------------------------------------------------------------------
  // /goal is an INPUT TRANSFORM, not a registered command.
  //
  // A command handler consumes the input, so any turn it starts with
  // pi.sendUserMessage() leaves Pi unable to resolve the persisted assistant
  // entry ("turn_end could not resolve the persisted assistant entry ID") and
  // message_end stops firing, which silently breaks cost accounting. Handling
  // /goal in the input event instead means the operator's own message becomes
  // the first round: no synthetic turn, no lost events.
  // ---------------------------------------------------------------------
  pi.on("input", async (event, ctx) => {
    const text = event.text ?? "";
    dbg("input_seen", { text, starts: text.startsWith("/goal") });
    if (!text.startsWith("/goal")) return { action: "continue" } as const;
    if (/^\/goal[\s]*$/.test(text)) return { action: "transform", text: statusText() } as const;

    const [sub = "status"] = text.slice(5).trim().split(/\s+/);
    const tail = text.slice(5).trim().slice(sub.length).trim();

    switch (sub) {
      case "set": {
        const parsed = parseSetArgs(tail);
        if (!parsed.objective) {
          return {
            action: "transform",
            text: 'pi-goal usage: /goal set <objective> --verify "<cmd>" [--cost 20] [--rounds 300] [--hours 8] [--force]',
          } as const;
        }
        if (!parsed.budget.verify) {
          return {
            action: "transform",
            text: 'pi-goal: a verify command is required (--verify "<cmd>"). It is the only thing that can end a goal.',
          } as const;
        }
        try {
          persist(
            reduce(state, {
              type: "set",
              objective: parsed.objective,
              verify: parsed.budget.verify,
              budget: parsed.budget.budget,
              now: now(),
              force: parsed.force,
            }),
          );
        } catch (err) {
          return { action: "transform", text: `pi-goal: ${(err as Error).message}` } as const;
        }
        writeBeacon(ctx, state);
        pi.setSessionName(`goal: ${parsed.objective.slice(0, 48)}`);
        // The operator's message becomes round 0's instruction.
        return {
          action: "transform",
          text: `${renderObjective(state.goal!, 0, now())}\n\nBegin work now.`,
        } as const;
      }

      case "pause":
        persist(reduce(state, { type: "pause", reason: "human", now: now() }));
        writeBeacon(ctx, state);
        return { action: "transform", text: `pi-goal: ${statusText()}` } as const;

      case "resume":
        persist(reduce(state, { type: "resume", now: now() }));
        writeBeacon(ctx, state);
        return { action: "transform", text: `pi-goal: ${statusText()}` } as const;

      case "clear":
        persist(reduce(state, { type: "clear", now: now() }));
        writeBeacon(ctx, state);
        return { action: "transform", text: "pi-goal: goal cleared." } as const;

      case "status":
      default:
        return { action: "transform", text: statusText() } as const;
    }
  });

  function statusText(): string {
    const g = state.goal;
    if (!g) return 'pi-goal: no goal set. /goal set <objective> --verify "<cmd>"';
    return [
      "pi-goal status",
      `state: ${state.state}`,
      `objective: ${g.objective}`,
      `verify: ${g.verify}`,
      `round ${g.round}/${g.budget.rounds}  $${spentUsd.toFixed(2)}/$${g.budget.costUsd.toFixed(2)}  ${Math.floor((now() - g.startedAt) / 60000)}m/${g.budget.hours}h`,
      g.progress ? `last: ${g.progress}` : "",
      g.pausedReason ? `paused: ${g.pausedReason}` : "",
      g.budgetReason ? `budget: ${g.budgetReason}` : "",
      g.blockedReason ? `blocked: ${g.blockedReason}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  pi.registerEntryRenderer("goal-notice", (entry) =>
    new Text(String((entry.data as { text?: string })?.text ?? "pi-goal")),
  );

  pi.registerEntryRenderer("goal-state", (entry) => {
    const s = entry.data as GoalState | undefined;
    const g = s?.goal;
    if (!s || !g) return new Text("goal: none");
    return new Text(
      `goal ${s.state}  r${g.round}/${g.budget.rounds}  ${g.progress ?? ""}`.trimEnd(),
    );
  });
}

type ParsedSet = {
  objective: string;
  force: boolean;
  budget: { verify: string; budget: GoalBudget };
};

function parseSetArgs(tail: string): ParsedSet {
  const budget: GoalBudget = { ...DEFAULT_BUDGET };
  let verify = "";
  let force = false;

  // Split on --flags while keeping the objective, which may contain anything.
  const flagRe = /--(verify|cost|rounds|hours|force)\b/g;
  const flags: { name: string; value: string }[] = [];
  let lastIndex = tail.length;
  const matches = [...tail.matchAll(flagRe)];

  let objective = tail;
  if (matches.length > 0) {
    objective = tail.slice(0, matches[0].index).trim();
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]!;
      const start = m.index! + m[0].length;
      const end = i + 1 < matches.length ? matches[i + 1]!.index! : lastIndex;
      flags.push({ name: m[1]!, value: tail.slice(start, end).trim() });
    }
  }

  for (const f of flags) {
    const v = f.value.replace(/^["']|["']$/g, "");
    switch (f.name) {
      case "verify":
        verify = v;
        break;
      case "cost":
        budget.costUsd = Number(v);
        break;
      case "rounds":
        budget.rounds = Number(v);
        break;
      case "hours":
        budget.hours = Number(v);
        break;
      case "force":
        force = true;
        break;
    }
  }

  // A verify command is mandatory: it is the only thing that can end a goal.
  if (!verify) verify = "";

  return { objective, force, budget: { verify, budget } };
}