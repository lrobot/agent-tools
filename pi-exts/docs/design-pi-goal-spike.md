# spike: pi-goal mechanism verification

Date: 2026-11-20
Pi version: 1.5.2
Status: complete — all three pillars verified, one design assumption falsified and corrected

Throwaway artifacts: `spike-goal.ts`, `spike2-goal.ts`, `spike3-goal.ts`, `spike4-goal.ts`,
logs `spike-log.jsonl` … `spike4-log.jsonl`, scratch repo `spike-repo/`.
None of this is product code.

## Assumptions under test

These three carried the whole design. If any failed, design C collapsed.

| # | Assumption |
|---|---|
| A1 | `agent_before_settle` returning `{ continue: true }` produces another provider request even when nothing else demands one. |
| A2 | `before_agent_start` fires for that continuation request, so the objective can be re-injected there. |
| A3 | Per-assistant-message `usage.cost.total` exists and is summable into a budget. |
| B3 | Continuation still works after a turn that used tools. |
| C1 | A new process with `--continue` reconstructs goal state from the session branch. |

## Results

### A1 — PROVEN

`pi --print --no-session` with a prompt "Say READY and nothing else", extension
returning `continue: true` twice:

```
assistant_message 1  -> "READY"
agent_before_settle  settled=1  willContinue=true
assistant_message 2  -> "ACK1"
agent_before_settle  settled=2  willContinue=true
assistant_message 3  -> "ACK2"
agent_before_settle  settled=3  willContinue=false
agent_settled        aborted=false  settledCount=3
```

Three provider requests from one prompt. The continuation mechanism is real and
is exactly as documented. This is the engine.

### A2 — **FALSIFIED**

`before_agent_start` fired exactly once, for the user-initiated run:

```
before_agent_start  messageType=user  prompt="Say READY and nothing else."
  (then 2 continuation requests, no further before_agent_start)
```

The design assumed per-round re-injection via
`systemPromptOptions.sections` at `before_agent_start`. That hook does not run
on continuation requests, so it cannot carry the objective each round. An
objective injected only at the first run is exactly the compaction-fragile
arrangement the design set out to avoid.

**Corrected design**: re-injection must ride on the `custom_message` draft the
boundary handler already returns. `before_agent_start` is downgraded to
first-run-only setup.

This also removes a claimed benefit. The design argued for mutating `sections`
over returning `systemPrompt` because of prompt-cache economy. Since
`before_agent_start` no longer runs per round, that argument is moot for the
per-round path. The economic question becomes: how much does one repeated
`custom_message` cost per round, and does it break the cached prefix?

Evidence below answers it.

### B1/B2/B3 — PROVEN

Spike 2 used a real objective, forced a `read` tool call every round, and
re-injected the objective verbatim in the boundary `custom_message`:

```
before_agent_start  costSoFar=0  assistantMsgs=0
agent_before_settle settled=1  costFromBranch={usd:0.01528,  msgs:2}
agent_before_settle settled=2  costFromBranch={usd:0.02706,  msgs:4}
agent_before_settle settled=3  costFromBranch={usd:0.03855,  msgs:6}
```

- The model read `a.txt` (5 lines) and replied `GOALSIGIL-7F3A 5` — the token
  was only present in the boundary message, so the re-injection path works.
- Tool calls do not block continuation.
- `costFromBranch()` re-derives cost by walking `ctx.sessionManager.getBranch()`
  and summing assistant `usage.cost.total`. Monotonic and matches the growth in
  `assistantMsgs`. No external counter needed.

### C1 — PROVEN

Two processes, same session, `--session-id` then `--continue`:

```
pid 23073  session_start  resumedGoal=null      branchLen=2
pid 23073  continuing     round=1
pid 23073  continuing     round=2
pid 23073  goal_done      round=3  state=done
pid 23073  session_shutdown

pid 23137  session_start  resumedGoal={"round":3,"state":"done","startedAt":1795195053046}
                          costFromBranch=0.0180814  branchLen=14
pid 23137  no_continue    state=done
```

A fresh process reconstructed the goal — including `startedAt` — from
`pi.appendEntry("goal-state", ...)` entries in the branch, and correctly
refused to continue a `done` goal. The supervisor's foundation holds, and
wall-clock budgets survive process death as designed.

## The cache economics question, with numbers

Spike 1, three consecutive continuation rounds, same session:

| Round | input | cacheRead | cacheWrite | cost.total |
|---|---|---|---|---|
| 1 | 23,724 | 0 | 0 | $0.050448 |
| 2 | 519 | 23,552 | 0 | $0.0061984 |
| 3 | 99 | 24,064 | 0 | $0.0052608 |

The prefix is cached across continuation requests — round 2 shows a 23,552-token
cache read, not a re-send. Steady-state cost is ~$0.005–0.006 per round on this
model. At 300 rounds that is roughly **$1.70 of steady-state cost**, far under
the $20 default budget. The budget will realistically bind on wall clock or
rounds, not dollars, unless rounds are doing heavy tool work (spike 2 rounds
averaged ~$0.012 with a read each).

A repeated `custom_message` per round does not break the cache. The design's
cache-economy concern was aimed at the wrong hazard; the real per-round hazard
is tool output volume, not objective re-injection.

## Design changes this forces

1. **§7.2 rewritten.** Per-round re-injection happens in the boundary
   `custom_message`, not `before_agent_start`. `before_agent_start` is used
   only for first-run setup: creating the goal, injecting the initial objective,
   and setting the session name.
2. **§7.2 cache argument removed** as moot for the per-round path, replaced with
   the measured steady-state numbers above.
3. **§9 open item 2 resolved** ("does `before_agent_start` fire for that
   continuation request?") — no.
4. **New constraint recorded**: anything that must be seen every round has to
   travel as a boundary draft entry. Anything placed at `before_agent_start`
   is first-run-only and will silently rot. This is a footgun worth a comment in
   the code.
5. **Budget reality check**: at ~$0.006/round, the $20 default is not the
   binding constraint. Wall clock (8h) and rounds (300) are. Kept as-is for
   safety against pathological rounds, but the defaults are confirmed sane
   rather than merely guessed.

## What was NOT verified

- `--print` mode was used throughout; TUI behavior of the same hooks is assumed
  identical but unproven.
- Abort (Escape) → `paused` transition was not exercised. This needs a TUI run,
  since `--print` has no Escape. It matters because the design makes abort the
  panic button, and a supervisor must not override it.
- `goal_done` running a real verify command with a non-zero exit was not
  exercised end to end; only `verify: "true"` was used.
- Compaction mid-run was not forced. The re-injection design should make it
  irrelevant, but that is reasoning rather than evidence.
- Token-cost estimates per provider may differ; only one model was sampled.

## Verdict

The mechanism is sound and the design is buildable. The one falsified assumption
was caught for the price of a 60-line spike instead of after a state machine was
written around it. Proceed to implementation with the corrected injection path.
---

# Addendum: findings from real end-to-end runs

Date: 2026-11-20 (same day, after implementation started)
Status: three architecture-level corrections

The unit-level spike above verified the mechanism. Building the real extension
then surfaced three problems the spike could not see, because each only appears
when a full agent run actually happens. All three changed the design.

## D1 — `continue: true` with no provider request spins, then hard-aborts

A boundary handler returning an unconditional `continue: true` produced **113
`agent_before_settle` invocations in about 30 seconds with zero provider
requests**, then Pi aborted the run with `Request aborted`.

```
settle n=1 ... settle n=112
{"k":"settled","aborted":true,"n":112}
```

So Pi does have a ceiling, but it is a crash, not a graceful stop. A bounded
`continue` (stopping after N rounds) works perfectly, with correct
`message_start` / `message_end` / `usage` on every round.

**Consequence**: the budget check and the stall detector are not belt-and-braces,
they are the only thing standing between a confused model and a crashed session.
Both must be evaluated before granting a round, and both must be able to stop
without another provider request.

## D2 — a turn started from a command handler corrupts entry bookkeeping

Starting a turn from inside `pi.registerCommand` with `pi.sendUserMessage()`
produces:

```
Extension error (<boundary>): turn_end could not resolve the persisted assistant entry ID
```

and, worse, `message_end` stops firing for the continuation rounds. That silently
zeroes cost accounting, so the cost budget can never trip.

This happened with a minimal reproduction: a command handler that only calls
`sendUserMessage` is enough to trigger it. `appendEntry` and `setSessionName` are
not involved.

**Consequence — architectural**: `/goal` is implemented as an `input` event
transform, not a registered command. The operator's own `/goal set ...` line is
rewritten into the first round's instruction, so no synthetic turn is created.
Verified: all `message_end` events fire, `usage.cost.total` accumulates, and the
goal completes correctly.

```
{"k":"message_end","role":"assistant","cost":0.0091824}
{"k":"message_end","role":"toolResult","cost":null}
{"k":"message_end","role":"assistant","cost":0.015042400000000001}
{"k":"settle","n":1}
```

This also fixes a design bug the original plan had: `/goal set` used to set the
goal and then return, leaving the goal at round 0 forever with nothing running.

## D3 — boundary handlers receive a stale `ctx`

Inside `agent_before_settle`, `ctx.sessionManager` throws:

```
Error: This extension ctx is stale after session replacement or reload.
    at assertActive
    at sessionManager
    at branchEntries (src/index.ts)
    at load (src/index.ts)
```

So the spike's C1 conclusion ("reconstruct from `getBranch()`") is only valid in
`session_start`, `session_tree`, and `before_agent_start` — not in the boundary.

**Consequence**: cost is tracked incrementally from `message_end` (which carries
fresh `usage`) instead of being re-derived from the branch inside the boundary.
The branch remains the source of truth for the goal *definition*, reconciled at
`session_start`; the in-memory copy is authoritative for the round in flight.

## End-to-end verification

Against a scratch repo with a genuinely broken function:

| Test | Result |
|---|---|
| Real bug, `sum(2,3)` broken | Fixed in 1 round, verify exit 0, state `done` |
| Verify always fails, `--rounds 1` | Exactly 1 continuation, then state `budget`, round 1 |
| `--cost 0.05` | Stopped at $0.25 spent, state `budget`, no extra round |
| Impossible objective | Model called `goal_blocked` itself, loop stopped |
| Stall (identical fingerprint) | Nudge at 5 rounds, hard pause at 10 |
| Unbounded `continue` | 113 spins, Pi aborts — guards are load-bearing |

## D4 — the fix costs menu discoverability

`/goal` is an `input` transform, so it works but never appears in Pi's `/`
completion menu. This is not recoverable: every alternative was tested.

| Attempt | Result | Settles | Cost tracks |
|---|---|---|---|
| Input transform (chosen) | works | yes | yes |
| Registered command + `sendUserMessage` | boundary error | yes (~7s gaps, real requests) | **no** |
| Registered command + `sendMessage{triggerTurn}` | no error | **no (n=0)** | no |
| Registered command + `deliverAs: steer/followUp` | boundary error | yes | **no** |
| Registered command + deferred `setTimeout` | **process crash** | — | — |

The command path also appears not to persist a session file, while the input path
does. Given "unattended overnight runs with a cost budget" is the whole
requirement, correct accounting wins over menu discoverability.

## Rule for future work

Anything that must be seen every round travels in a boundary `custom_message`.
Anything that starts a turn must not come from a command handler. Anything read
from `ctx` inside a boundary must assume the ctx may be stale. These three are
now commented at their call sites and in the README.
