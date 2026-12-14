# design: pi-goal — persistent objectives for unattended Pi runs

Status: awaiting approval
Date: 2026-11-20
Owner: operator
Target location: `pi-exts/pi-goal/`

## 1. Intent and the why

Codex ships a `/goal` command: it attaches a durable objective to the current
thread, then runs a plan -> act -> test -> review -> iterate loop until the
objective is met, with pause / resume / clear, token and time budgets, and
`create_goal` / `get_goal` / `update_goal` tools so the model can judge its own
standing.

The operator's pain is the third of three possible pains, quoted from the
intake conversation: **unattended overnight runs**, not merely "I am tired of
typing 'continue'" and not merely "the model forgets the objective after a
compaction". Those two are consequences we must also solve, but the driving
requirement is: *start it in the evening, close the laptop lid's worth of
attention, and find a correct result in the morning.*

That requirement is what makes this hard. A loop is easy. A loop that survives
its own failures, that stops on real completion, that cannot silently burn
money, and that a human can trust while asleep is an engineering problem.

### What Pi already gives us

Verified against Pi 1.5.2 docs (`docs/extensions.md`):

| Mechanism | What it buys |
|---|---|
| `agent_before_settle` returning `{ entries, continue: true }` | Force one more provider request at the end of a run. Documented as the final actionable boundary. Docs explicitly warn that an unconditional `continue: true` re-evaluates and can loop forever. That warning is the engine, and the guardrails are the work. |
| `turn_end` returning `{ entries, continue: true }` | Same continuation, one turn earlier. |
| `before_agent_start` | **First-run only.** Fires for the run started by the operator's prompt; does NOT fire for continuation requests — see the spike. Good for creating the goal, injecting the initial objective, and setting the session name. Unusable for per-round re-injection. |
| Boundary `custom_message` draft (returned from `turn_end` / `agent_before_settle`) | The only reliable per-round channel. A `custom_message` draft contributes a user-role model message that is extension-authored, so it does not run human input hooks or slash commands. This is where the objective must ride. |
| `pi.appendEntry(customType, data)` | Persist state into the session branch. Does **not** enter LLM context. Survives resume; `getBranch()` rebuilds it; abandoned `/tree` branches do not leak in. Verified across processes: `--continue` in a new process reconstructs the goal including `startedAt`. || `pi.registerTool` | `goal_status`, `goal_update`, `goal_done`, matching Codex's tool triple. |
| `pi.registerCommand` | `/goal set`, `/goal status`, `/goal pause`, `/goal resume`, `/goal clear`. Extension commands take precedence over prompt templates. |
| `pi.registerEntryRenderer` / `pi.registerMessageRenderer` | Status card in the transcript. |
| `pi.exec(cmd, args, { timeout, cwd })` | Run the verify command, and the supervisor's child process. |
| `message.usage.cost.total` per assistant message | Cost accounting straight from the session branch. |

### Hard limits Pi imposes (these shape the design)

1. **Errors and aborts are hard exits.** `continue: true` cannot resurrect a
   failed provider call or an aborted run. An in-process loop dies on the first
   network failure and stays dead.
2. **The process must be alive.** Close the TUI and the loop is gone.
3. **No sandbox.** Extensions and tools run with the operator's OS permissions.
   Unattended means unscoped, unless we deliberately scope it.
4. **An in-process heartbeat cannot be a watchdog.** `pi-schedule-prompt` runs
   inside the same Pi process. When Pi dies, its scheduler dies with it. It is
   useful for an in-session stall nudge, and useless for crash recovery. This
   corrects an early assumption in the intake conversation and is why the
   supervisor below is a separate process.

## 2. Goals

- `/goal set <objective> --verify <cmd>` attaches a persistent objective to the
  current session and starts an autonomous loop.
- The loop re-reads the objective verbatim at every run, so compaction cannot
  erase it.
- The loop terminates on exactly four conditions: verify passes, budget
  exhausts, the agent reports `blocked` with a reason, or a human intervenes.
- `/goal status`, `/goal pause`, `/goal resume`, `/goal clear` behave as the
  operator expects from Codex.
- Cost, round, and wall-clock budgets are hard stops with configurable
  defaults of **$20 / 300 rounds / 8 hours**.
- A supervisor process outside Pi can resume an overnight run after a crash,
  a network failure, or a provider outage, with backoff, and stops when the
  goal reaches a terminal state.
- Unattended mode narrows the blast radius of an unmonitored model.

## 3. Non-goals

- No queue of multiple goals. One goal per session.
- No cross-session goal database. The session branch is the thread, matching
  Codex's per-thread model.
- No changes to Pi core. This is an extension plus one standalone supervisor
  script.
- No goal-level scheduling UI. The existing `pi-schedule-prompt` remains the
  answer for cron-shaped work.
- No multi-agent fan-out. Single main agent loop.

## 4. Anti-goals

Things that would make this a failure even if it technically works:

- **Auto-resuming after the operator pressed Escape.** That turns the panic
  button into a lie. Abort sets `paused` and requires an explicit
  `/goal resume`, always, including under the supervisor.
- **Declaring done without verify passing.** The single most likely overnight
  failure is a model that announces success at round three.
- **Exceeding a budget silently.** Every stop must be visible, with the reason.
- **Mutating the objective on the fly.** The operator's words are the contract;
  the model updates progress, never the objective.
- **Leaving unattended mode with unrestricted shell.** A sleep-time `rm -rf`
  on a mistyped path is unrecoverable.

## 5. Constraints

- Extension code is TypeScript, loaded by Pi from a package manifest. Follows
  the existing `pi-exts/*` layout, 2-space indentation, ASCII filenames.
- Peer dependencies `@earendil-works/pi-*` at `>=1.5.0`.
- Must work on macOS and Linux. Windows out of scope for v1 (the supervisor
  script ships a POSIX shell half; a `.ps1` half can follow the `scripts/`
  convention in `agent-tools`).
- Persisted state must be reconstructible from the session branch. Anything
  the session cannot reconstruct goes in the beacon file, which is allowed to
  be lost.

## 6. Approaches considered

### A. Minimal continuation loop

About 60 lines: on `agent_before_settle`, if a flag is set, return
`continue: true` with a fixed "keep going" nudge.

Cheap, and it proves the continuation hook works after compaction. But it dies
on the first provider error, cannot pause or resume, has no notion of
completion, and cannot be resumed after a crash. It solves pain 1, not pain 3.
Rejected as the deliverable; kept as the first thing to build inside the real
design, because it de-risks the one mechanism everything else stands on.

### B. Full goal state machine, single extension (Codex parity)

Persistent objective, five subcommands, three tools, budgets, stall detection,
status card. Everything runs inside Pi.

This is the bulk of the work and it is genuinely useful at a desk: the operator
watches, presses Escape when it goes wrong. It does not survive the night,
because of hard limits 1 and 2.

### C. B plus an out-of-process supervisor  — **chosen**

B, plus `pi-goal run`, a small supervisor that owns a child `pi --print
--continue` invocation, reads the beacon file for goal state, restarts with
exponential backoff on abnormal exit, and stops on any terminal state or on
`paused`. Budgets are therefore also enforced across process restarts, from the
beacon file plus the session branch.

Why C: the operator's stated pain is overnight unattended work, and only C
addresses the two failure modes that actually end a night — a dead process and
a dead provider, both of which are outside any in-process loop's reach. The
cost is one extra moving part, which is a script the operator can read in one
sitting.

What is genuinely open in B is deferred to C by construction: the extension
never assumes it will keep running.

## 7. The how

### 7.1 State machine

```
                  /goal set
   idle ──────────────────────> running
    ^                             │ │ │
    │  /goal clear                │ │ └── verify pass ────────> done
    │                             │ └──── budget exhausted ──> budget
    │                             └────── agent goal_blocked > blocked
    │                                       │
    │           Escape / /goal pause        v
    └──────────────────────────── paused <──┘
                                  │
                        /goal resume
```

States: `idle`, `running`, `paused`, `blocked`, `done`, `budget`.
Only `running` continues. Every other state stops the loop and is visible.

### 7.2 Objective re-injection (the anti-drift mechanism)

**Verified by spike** (see `design-pi-goal-spike.md`): `before_agent_start` does
*not* fire for continuation requests. Anything injected there is first-run-only.
An objective injected once is exactly the compaction-fragile arrangement this
design exists to avoid. So:

- **Per round**: the boundary handler (`agent_before_settle`) prepends a
  `custom_message` draft carrying the objective verbatim. This is the only
  reliable per-round channel.
- **First run only** (`before_agent_start`): create the goal, inject the initial
  objective, set the session name.

Injected text each round:

```
OBJECTIVE (verbatim, restated every round so compaction cannot erase it):
<verbatim operator text>
verify: <command>
budget: $3.10 / $20.00, 7 / 300 rounds, 42m / 8h
last progress: <agent's own last goal_update text>
Round 8/300. Continue work on the objective.
```

### 7.2b Cache economics (measured, not assumed)

The original design preferred `sections` mutation over whole-prompt replacement
for prompt-cache economy. That argument is moot now: `before_agent_start` no
longer runs per round. What replaced it is measured.

Three consecutive continuation rounds, one model, spike 1:

| Round | input | cacheRead | cost.total |
|---|---|---|---|
| 1 | 23,724 | 0 | $0.050448 |
| 2 | 519 | 23,552 | $0.0061984 |
| 3 | 99 | 24,064 | $0.0052608 |

Round 2's 23,552-token cache read shows the prefix survives across continuation
requests. A repeated `custom_message` per round does **not** break the cache.
Steady state is ~$0.005–0.006 per round, or ~$1.70 across 300 rounds — so the
$20 default will realistically bind on wall clock or rounds, not dollars. The
real per-round cost hazard is tool output volume, not objective re-injection.

**Footgun to comment in the code**: anything that must be seen *every* round has
to travel as a boundary draft entry. Anything placed at `before_agent_start`
is first-run-only and will silently rot.

### 7.3 Continuation

On `agent_before_settle`:

1. If state is not `running`, do nothing.
2. If the abort flag is set for this run, transition to `paused` and stop.
3. Increment round, recompute cost and elapsed. If any budget is exceeded,
   transition to the terminal state and return a visible stop entry.
4. Compute the progress fingerprint. If unchanged for `K = 5` consecutive
   rounds, append a stall directive ("no observable progress; change approach
   or report blocked"). At `2K = 10`, transition to `paused` with reason
   `stalled`.
5. Otherwise return `{ entries: [...event.entries, nudge], continue: true }`.

Budget check before continuation, never after, so an exhausted goal cannot get
one more expensive round in.

### 7.4 Progress fingerprint (stall detection)

A cheap, hard-to-fake signature computed with `pi.exec`:

- `git diff --stat` plus `git status --porcelain` in the project root, hashed
- the sorted set of files touched by tool calls in the last round
- the exit code of the last verify run

Identical fingerprint across `K` rounds means the loop is spinning. This
catches both "model rereads the same files forever" and "model edits and reverts".

### 7.5 Tools exposed to the model

- `goal_status()` — returns state, objective, budget, round, last progress.
- `goal_update({ progress, nextStep })` — records a checkpoint. This is what
  breaks a stall fingerprint, and it is the only way the model can influence
  the injected section's `last progress` line.
- `goal_done({ summary })` — **runs the verify command**. On exit 0, transitions
  to `done`. On non-zero, returns a tool error containing the tail of
  stderr and the loop continues. The model cannot mark the goal done; it can
  only request verification.
- `goal_blocked({ reason })` — transitions to `blocked`, stops the loop, and
  surfaces the reason to the operator.

### 7.6 Verify discipline

The verify command is mandatory in `unattended` mode and strongly recommended
otherwise. It runs with a timeout (default 15 minutes) and its stdout/stderr
tail is stored for the morning report.

`--verify` accepts a shell string executed via the platform shell, because real
verify commands are pipelines (`pnpm test && pnpm lint`). This is operator input,
not model output, so it is not an injection surface in the same way tool calls
are — but it is stored in the session, so `pi.clear` must be as deliberate as
any other destructive act.

### 7.7 Budget accounting

- **Cost**: summed from `message.usage.cost.total` as `message_end` fires, and
  reconciled against the session branch at `session_start`. It cannot be
  re-derived from the branch inside `agent_before_settle`, because that handler
  receives a stale `ctx` whose `sessionManager` throws (spike addendum D3).
- **Rounds**: count of continuation boundaries since the goal started, stored
  in the beacon and also derivable from goal-state entries.
- **Wall clock**: `startedAt` in the beacon, compared to now. Deliberately
  survives process death — an overnight run that crashed for two hours and
  restarted has still spent two hours.

### 7.8 Persistence: two stores, deliberately

| Store | Content | Authority |
|---|---|---|
| Session entry `pi.appendEntry("goal-state", ...)` | objective, verify command, startedAt, terminal state, final summary. Branch-aware. | Source of truth for *what the goal is*. |
| Beacon file `<project>/.pi/goal.json` | goal id, state, round, last heartbeat timestamp, last progress, supervisor pid | Source of truth for *is it alive right now*, which the dead process cannot report. |

The beacon is explicitly allowed to be stale or lost; the supervisor treats a
beacon older than 3 heartbeat intervals as "process gone" and restarts, and the
extension rewrites it on every round. On `session_start`, the extension
reconstructs from the session branch first, then reconciles the beacon
(the beacon wins only on `paused` / terminal states, so a supervisor cannot
override a human's Escape).

Add `.pi/goal.json` to the project's gitignore guidance in the README; it is
runtime state, not source.

### 7.9 Supervisor: `pi-goal run`

A standalone script (`bin/pi-goal.mjs`, works under Node 22 and Bun, invoked
through the `pi-goal` alias added to the operator's PATH convention).

```
pi-goal run [--max-restarts 20] [--backoff 1m] [-- <extra pi args>]
```

Loop:

1. Read beacon. If state is terminal or `paused`, exit 0 with a one-line report.
2. Spawn `pi --print --continue "<continuation prompt>"` in the project root,
   inheriting stdio to a log file under `.pi/goal-logs/`.
3. On exit 0: re-read beacon. Terminal -> exit. `running` -> the loop is
   healthy, restart immediately (round budget is the guard).
4. On non-zero exit: exponential backoff (1m, 2m, 4m, 8m, capped 16m), up to
   `--max-restarts`. Distinguish "provider auth failed" from "transient": if the
   same failure repeats 3 times, stop and report, because a bad API key will
   not fix itself overnight.
5. Never restart after an operator abort. The abort sets `paused` in the
   beacon, which step 1 catches.

`--continue` reattaches to the same session, which is what makes the objective,
budgets, and cost accounting continuous across restarts.

### 7.10 Unattended mode

`--unattended` is opt-in and does three things:

- requires `--verify`
- installs a `tool_call` deny gate for irreversible operations: `rm -rf` on
  paths outside the project, `git push`, `git reset --hard`, `git clean -fdx`,
  `npm publish`, `docker`, `podman`, `sudo`, `curl`/`wget` to non-allowlisted
  hosts. Modeled on `examples/extensions/permission-gate.ts`. Denials are
  logged into the morning report rather than silently dropped — the operator
  needs to know what the run wanted to do.
- constrains `cwd` to the project root for exec-style tools, refusing paths
  that escape it.

This is a blast-radius reduction, not a sandbox. The README states that plainly:
the honest answer to "is it safe to run a model unsupervised overnight" is
"not against hostile input, and this helps against ordinary mistakes".

### 7.11 Operator surface

**Implemented as an `input` transform, not a registered command.** A command
handler that starts a turn breaks Pi's entry bookkeeping and kills `message_end`
(see spike addendum D2), so `/goal` is rewritten in the `input` event and the
operator's own line becomes round 0.

- `/goal set <objective> --verify "<cmd>" [--cost 20] [--rounds 300] [--hours 8] [--force]`
- `/goal` or `/goal status` — state, objective, round, cost, elapsed, last progress
- `/goal pause` / `/goal resume` / `/goal clear`
- Status card via `registerEntryRenderer("goal-state")`, updated each round:
  one line, `goal running  r7/300  $3.10/$20  42m/8h  last: <progress>`
- `pi.setSessionName("goal: <first 40 chars of objective>")` so the session is
  identifiable in `/resume` a week later.

## 8. Decisions made in this design (operator should sanity-check)

1. Verify command is the arbiter of completion; the model can only *request*
   verification. Chosen because unattended self-reporting is unreliable.
2. Abort always pauses, never auto-resumes. Chosen because a panic button that
   does not panic is worse than no panic button.
3. Watchdog is out of process, not `pi-schedule-prompt`. Forced by the fact that
   an in-process scheduler dies with the process.
4. Beacon in `.pi/goal.json`, goal definition in the session branch. Two stores
   because liveness and identity have different failure modes.
5. ~~`sections` mutation for re-injection, not full prompt replacement, for prompt
   cache economy at 300 rounds.~~ **Superseded by the spike.** Per-round
   injection travels as a boundary `custom_message` because
   `before_agent_start` does not fire on continuation requests. Measured
   steady-state cost is ~$0.006/round and the cache prefix survives; the
   original cache argument was aimed at the wrong hazard.
6. Budget check before continuation, not after.
7. Unattended mode is a deny-list, not a sandbox, and is documented as such.

## 9. Left to the builder

Resolved by spike (`design-pi-goal-spike.md`): continuation works; cost is
summable from the branch; cross-process resume works; `before_agent_start` does
not fire on continuations. Remaining open items:

- Confirm the same hooks behave identically in TUI mode, not just `--print`.
- Exercise abort (Escape) → `paused` in a TUI run, and confirm the supervisor
  refuses to restart a paused goal. This is the panic-button guarantee and is
  currently reasoning, not evidence.
- Exact `tool_call` gate shape for the deny list; reuse of `permission-gate.ts`
  patterns is expected, not required.
- Widget vs entry renderer for the status line. Entry renderer is the safer
  default; a widget is nicer if it does not fight the existing widgets from
  `pi-schedule-prompt` and `pi-usage`.
- Whether `goal_blocked` should be a tool or a `goal_update` variant. A separate
  tool is clearer to the model.
- Log rotation for `.pi/goal-logs/`.
- Whether to ship the supervisor as a `.ps1` half immediately.

## 10. Risks

| Risk | Mitigation |
|---|---|
| Infinite continuation loop due to unconditional `continue: true` | Round budget is checked before every continuation; hard ceiling regardless of state. |
| Compaction erases the objective | Objective re-injected every run from the session branch, independent of compaction summaries. |
| Model declares victory early | `goal_done` requires verify exit 0. |
| Overnight spend overrun | Cost budget summed from the branch; supervisor also stops. |
| Supervisor and human fight over state | Beacon never overrides `paused` or terminal states. |
| Unattended mistake damages the repo | Verify gate plus deny list plus cwd constraint, plus a stated non-sandbox disclaimer. |
| Provider outage wastes the night | Backoff plus repeated-failure circuit breaker with a clear morning report. |

## 11. Rollout

0. ~~Spike: prove continuation and re-injection (approach A), throwaway.~~
   **Done.** All pillars verified; one assumption falsified and corrected.
   See `design-pi-goal-spike.md`.
1. Extension with state machine, budgets, tools, no unattended gate.
2. Supervisor and beacon.
3. Unattended deny gate and morning report.
4. One real overnight run on a low-stakes repo, budgets at $2 / 40 rounds.
5. Raise to defaults.