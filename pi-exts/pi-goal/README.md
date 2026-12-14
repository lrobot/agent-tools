# pi-goal

Persistent objectives for Pi. Attach a goal, and Pi keeps working on it until a
verify command passes, a budget runs out, the goal is blocked, or you intervene.

```text
/goal set fix the flaky auth test --verify "pnpm test" --rounds 300 --cost 20 --hours 8
```

## Why

Pi stops after every reply. Three different problems get called "it stopped":

1. you are tired of typing "continue"
2. after a compaction the model forgets what it was doing
3. you want it to run unattended overnight

This extension is built for the third one, which subsumes the other two.

## Install

```bash
pi update /path/to/pi-exts/pi-goal
```

Or load it directly for one run:

```bash
pi -e /path/to/pi-exts/pi-goal/src/index.ts
```

## Usage: `/goal` is a typed line, not a menu command

`/goal` will **not** appear in Pi's `/` completion menu. That is deliberate, and
it is a Pi limitation rather than an oversight.

Pi cannot both (a) show `/goal` in the command menu and (b) correctly start a
turn from it. A registered command handler that starts a turn with
`pi.sendUserMessage()` trips a Pi bookkeeping bug
(`turn_end could not resolve the persisted assistant entry ID`), and in that path
`message_end`, `turn_end`, and `agent_end` never fire — which silently pins cost
accounting at zero, so the cost budget can never trip. Deferring the send with
`setTimeout` crashes the process with a stale-ctx error. `triggerTurn` avoids the
error but produces a turn that never settles, so the loop never advances.

So `/goal` is handled as an `input` transform: type it as a message and your own
line is rewritten into round 0's instruction. Everything works, including cost
budgets; the only loss is menu discoverability. Type `/goal` to see status.

| Command | Effect |
|---|---|
| `/goal set <objective> --verify "<cmd>" [--cost N] [--rounds N] [--hours N] [--force]` | Attach a goal and start working |
| `/goal` or `/goal status` | State, objective, round, spend, elapsed |
| `/goal pause` | Stop the loop |
| `/goal resume` | Continue the loop |
| `/goal clear` | Drop the goal |

A verify command is **required**. It is the only thing that can end a goal, so a
goal without one can never legitimately finish. `--force` replaces a running goal.

Defaults: **$20 / 300 rounds / 8 hours**.

## Tools the model gets

| Tool | Effect |
|---|---|
| `goal_status` | Read objective, state, remaining budget |
| `goal_update({progress, nextStep})` | Record a checkpoint; breaks stall detection |
| `goal_done({summary})` | **Runs the verify command.** Only exits 0 marks the goal done |
| `goal_blocked({reason})` | Stop the loop and surface the reason |

The model cannot mark a goal done. It can only *request* verification. This is
deliberate: unattended self-reporting is unreliable, and "the model said it
finished" is the single most likely overnight failure.

## How the loop works

At the end of every run, `agent_before_settle` decides whether to grant one more
round. If yes, it returns the objective restated verbatim, so compaction cannot
erase it. The budget is checked **before** the round is granted, never after.

The loop stops when:

- the verify command exits 0
- a budget is exhausted (cost, rounds, or wall clock)
- the model calls `goal_blocked`
- progress fingerprints stop changing for 10 rounds (paused as `stalled`)
- you press Escape (pauses; never auto-resumes)

## Unattended runs

The loop lives inside the Pi process, so a crash or a provider outage ends it.
An in-process scheduler cannot help — it dies with the process. For overnight
runs, drive Pi from outside:

```bash
./bin/pi-goal run --max-restarts 20
```

See `bin/pi-goal.mjs`. It restarts a `pi --print --continue` child with
exponential backoff, reads `.pi/goal.json` for liveness, and refuses to restart a
goal that a human paused. **Not yet implemented in this version** — the extension
and the beacon it needs are done; the supervisor is the next step (see
`docs/design-pi-goal.md` rollout).

## Files

- `.pi/goal.json` — liveness beacon (round, heartbeat, pid). Runtime state; add
  it to `.gitignore`.
- Goal definition, budgets, and terminal state live in the **session**, not the
  beacon, so they survive resume, `/tree` branching, and process restarts.

## Safety

Unattended mode (deny-list for destructive commands, cwd constraint) is **not
implemented yet**. Pi does not sandbox tool calls: anything the model can reach,
it can change. Do not run this unattended against a repository you cannot
restore. See `docs/design-pi-goal.md` §7.10 for the planned shape, and §"Risks".

## Debug

```bash
PI_GOAL_DEBUG=1 pi ...
tail -f /tmp/pi-goal-debug.jsonl
```

## Development

```bash
pnpm install
pnpm test      # 40 pure unit tests, no Pi required
pnpm check     # tsc --noEmit
```

The state machine (`src/state.ts`) and loop policy (`src/loop.ts`) are pure and
have no Pi imports, which is why they are testable without an agent session.
`src/index.ts` is the thin adapter over them.

### Two things that will bite you

Both were found by running real sessions, and both are easy to reintroduce:

1. **`before_agent_start` does not fire on continuation requests.** It is
   first-run only. Anything that must be seen *every* round has to travel as a
   boundary `custom_message`. Put per-round state in `before_agent_start` and it
   silently disappears after round 1.

2. **`/goal` is an `input` transform, not a registered command.** A command
   handler consumes the input, so a turn it starts via `pi.sendUserMessage()`
   leaves Pi unable to resolve the persisted assistant entry
   (`turn_end could not resolve the persisted assistant entry ID`) and
   `message_end` stops firing, which silently breaks cost accounting. Handling
   it in the `input` event makes the operator's own message round 0.

Also: boundary handlers receive a **stale `ctx`** whose `sessionManager` throws.
Cost is therefore tracked from `message_end` rather than re-derived from the
branch inside the boundary.