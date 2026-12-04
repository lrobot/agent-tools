# model alias table + context limits (design)

A human-owned alias/override table is the authority for model context and
output limits. models.dev (`max_context_ref`) is demoted to a *seed source*
consulted only for ids the table doesn't cover.

Extends `docs/design_cld_context_window.md` (what claude does with the number
once resolved) and replaces the exact-match-only behavior in
`ts-lib/lib.ts:507`.

## Problem

`lookupContextRef` is **exact-id only**. Any id a platform respelled misses and
falls to hardcoded `DEFAULT_CONTEXT_WINDOW = 128000` / `DEFAULT_MAX_TOKENS =
8192` (`pi-exts/pi-yaml-providers/index.ts:54`).

Measured on the real caches (17 instances, 788 ids) vs the 2026-11 models.dev
catalog:

| source | ids |
|---|---|
| live `/models` publishes a window | 92 |
| catalog **exact** hit | 385 |
| **falls to the 128000 guess** | **403 (51%)** |

Worst offenders: `tencent` 93/121, `aliyuncs` 118/176, `globalaijc` 55/164,
`openrouter` 20/20. Most of those misses are 1M-window models recorded as 128K,
so the agent compacts ~8x too early on them.

Exact matching is also wrong in the *opposite* direction. `lookupContextRef`
takes the mode across all resold vendors, so a correct platform-specific value
loses to a reseller typo:

| id | mode across vendors | the platform's own vendor tree |
|---|---|---|
| `deepseek-v4-pro` | 1000000 | 1048576 (`deepseek`) |
| `glm-5` | 202752 | 204800 (`zhipuai`) |
| `doubao-seed-2-0-code-preview-260215` | 256000 | 262144 (`volcengine`) |

Being able to say "for *this* provider, read *that* catalog entry" is the main
thing exact matching cannot express.

Two confirmed defects found while measuring (fixed in the same change):

1. `[1m]` suffix is stripped before lookup in `cld-ts/core.ts:230` but **not**
   in `pi-exts/pi-yaml-providers/index.ts:65`, so `...-1017[1m]` ids can never
   hit.
2. `providers.yaml:147` spells the key `max_context_ref1` (typo) under
   `wodelou`; that provider's catalog has never loaded.

## The table

One file, `model_limits.yaml`, sitting next to `providers.yaml` (same
`realpathSync` treatment so the symlinked path lands in the repo dir; env
override `AGENT_MODEL_LIMITS_YAML`). Keyed by **provider** name to match
`providers.yaml`. Three blocks, all optional:

```yaml
# model_limits.yaml — authority for context/output limits.
# Everything here beats models.dev. Delete a line and models.dev resumes.
# Top level = provider names; a `global:` section applies to every provider.

global:
  # Cross-platform rewrite rules: id decoration is every gateway's own invention.
  # Ordered, applied once each, never recursively.
  rewrite:
    - pattern: "\\[1m\\]$"
      to: ""
    - pattern: "-(20\\d{6}|\\d{4}-\\d{2}-\\d{2})$"
      to: ""
    - pattern: "-(thinking|reasoning|nothinking|highspeed|fast|preview|beta|latest)$"
      to: ""
    - pattern: ":free$"
      to: ""
    - pattern: "^[A-Z]+/"          # ZHIPU/GLM-5.3 -> GLM-5.3
      to: ""

tencent:
  # Literal values. Beat every other source, live /models included.
  # "context: 0" means "not a chat model" -> leave at 0, and exclude it.
  overrides:
    deepseek-v4-pro-202606: { context: 1048576, output: 393216 }
    hy-3d-express:          { context: 0, output: 0 }

  # Alias: KEY = platform spelling (source), VALUE = catalog id (target).
  # "<vendor>/<id>" pins the vendor subtree, which is how you beat the
  # cross-vendor mode without hardcoding numbers.
  alias:
    hy3: tencent-token-plan/hy3
    deepseek-v4-pro-202606: deepseek/deepseek-v4-pro

  # Per-provider floor for ids that resolved to nothing. Reported as
  # source `default` (a guess), not `override` (a fact).
  default_limits: { context: 262144, output: 65536 }

aliyuncs:
  alias:
    ZHIPU/GLM-5.3-FlashX: zhipuai/glm-5.3-flashx
    vanchin/deepseek-v4.1-flash: deepseek/deepseek-v4.1-flash
```

`alias` values accept bare ids (searched across all vendors) or
`vendor/id` (pinned). A pinned alias is the precise, re-readable form of an
override, so prefer it when the number itself isn't in dispute. Only the KEY is
matched: the reverse direction is deliberately not honoured.

### Scope

Same file supports a `global:` key whose `overrides`/`alias`/`rewrite` entries
apply to every provider before the per-provider ones, since `[1m]` and
dated-snapshot decoration are cross-platform problems. Per-provider entries win
on conflict; per-provider `rewrite` rules run after the global ones.

## Resolution order

Single implementation in `ts-lib/limits.ts`, consumed by both the pi extension
and `cld`:

| # | stage | origin |
|---|---|---|
| 1 | `overrides[id]` literal | human |
| 2 | live `/models` value | platform |
| 3 | `alias[id]` target -> catalog (`vendor/id` pins) | human + catalog |
| 4 | catalog, exact id (`max_context_vendor` first, then all vendors by mode) | models.dev |
| 5 | `rewrite` rules, then alias/catalog again | human |
| 6 | provider `default_limits` | human (reported as `default`, still a guess) |
| 7 | `128000 / 8192` | last resort (reported as `fallback`) |

Stage 1 above stage 2 is the requested "override models.dev": a human writing
`overrides` is answering exactly the case where the reported number is wrong or
absent. Stage 2 above stage 3 keeps the platform's own live report authoritative
when it exists — an alias is a lookup aid, not a claim about *this* key. A
provider that wants the alias to win as well sets `prefer_alias: true` in
`providers.yaml`.

`canonical_model_id` was considered for a stage between 4 and 5 and then
dropped: measured against the real caches it added exactly **1** id over
exact + rewrite, because the ids it would rescue are the ones the rewrite rules
already clean up. It is not worth doubling the catalog cache format (the raw
field is ~6.8MB upstream vs the 780KB flattened projection) for one id.

### Rules

- **`rewrite` is single-pass and non-recursive**: an id rewritten to something
  still unknown does not get rewritten again, so a loose rule can't walk an id
  into an unrelated model.
- **A rewritten hit is not held to unanimity.** The first implementation of this
  stage abandoned any rewrite whose result had conflicting vendor rows; measured
  against the real caches that threw away 82 ids (every
  `vanchin/deepseek-v4.1-flash -> deepseek-v4.1-flash` case, where vendors
  differ by a few thousand tokens) to recover 46. So the rewrite stage uses the
  same answer exact matching already uses - mode across vendors, tie toward the
  smaller number - because under-estimating costs headroom while over-estimating
  risks a context-length-exceeded error mid-task.
- **Non-human stages are marked**: every result carries its `source` and a
  `fuzzy` flag, so the UI can show `id -> ctx` vs `id -> ctx ~`. Nothing is
  silent.
- **`default_limits` is a guess, not an override**: it is reported as source
  `default` with `fuzzy: true`, because the number was chosen for the platform
  rather than for this id. Only `overrides` claims a stated fact.

## Finding the holes

Nobody should have to type 200 entries blind. The visible surface is
`/modelcontext [--missing] [instance]` in pi, which prints
`instance / id / ctx / out / source` for every registered model with a leading
marker: `(space)` = a number somebody stated for this id, `~` = derived by
rewriting the id, `!` = the provider default or the 128000 placeholder.
`--missing` narrows it to the last two, which is exactly the worklist.

A `--draft` generator that writes a pre-filled `model_limits.yaml` skeleton is
not implemented yet: with the shipped rewrite defaults the residual is 48 ids
across 17 instances, and `default_limits` (one line per provider) already covers
most of what a draft would propose. Revisit if a catalog change ever makes the
residual large again.

Measured end-to-end against the real caches with the shipped example table
(756 ids across the active instances):

| source | ids |
|---|---|
| catalog (exact) | 322 |
| `default_limits` - covered but still a guess | 201 |
| rewritten | 119 |
| live | 60 |
| `overrides` | 4 |
| `alias` | 2 |
| **still on the 128000 placeholder** | **48 (6%)** |

So 708 of 756 resolve to a number, but only 386 of those are numbers somebody
actually stated for that id - the 201 on `default_limits` are a better-informed
guess, and are reported as such. The 48 that remain are the ones worth an
`overrides` line or a `pi_models_exclude` regex.

Going from 51% unstated to 6% unstated is what the ladder buys; the visibility
(`/modelcontext`, the `~` and `!` markers) is what makes the remaining guesses
findable rather than mysterious.

## V2 independent per-field resolution

Provider config v2 uses `resolveModelLimitsDetailed()` for new registrations.
It runs the same ladder independently for context and output, with direct
`context_window` / `max_output_tokens` overrides and `catalog_id` supplied by a
model rule. Each field carries its own value, source, fuzzy marker, and matched
catalog ID. A live-only context no longer prevents catalog output resolution,
and a context-only override does not force output directly to the placeholder.
The legacy `resolveModelLimits()` / `resolveAll()` contract remains unchanged
for unversioned YAML consumers; v2 exposes the detailed values through
`/modelcontext` and uses them in both Pi and cld.

## Implementation notes

- `ts-lib/limits.ts` (split out of lib.ts — it is a whole subsystem): the
  ladder, `parseModelLimitsTable`, `loadModelLimitsTable`, `compileRewrite`,
  `rewriteId`, `resolveModelLimits`, `resolveAll`. The yaml parser is a
  *parameter*, not an import, because `cld` compiles to a standalone binary that
  must build with zero node_modules (verified: adding `import "yaml"` to
  cld-ts/core.ts fails `bun build --compile`). pi passes the `yaml` package;
  cld passes a yq-backed reader (`yqToJson` in lib.ts, which shells out to
  `yq -o=json`).
- `parseContextRefCatalog` retains vendor identity: rows become
  `{ vendor, context, output }`. The disk cache reader tolerates rows written by
  an older build (no vendor), which only disables `alias: "<vendor>/<id>"`
  pinning against a stale cache until the next refresh.
- `pi-exts/pi-yaml-providers/index.ts` `toModelConfigs`: takes a `limitsOpts`
  object instead of the old `contextRefFor` callback; appends `~` to the model's
  display `name` only (never the `id`, which goes on the wire) when a
  non-human stage won.
- `cld-ts/core.ts` `resolveWindow`: same resolver, so `_modelselect` keeps
  writing `[1m]` / `context:` exactly as today. One difference from pi: cld
  returns `undefined` for a `fallback` result rather than passing 128000 along,
  because `resolveClaudeContextWindow` treats "unknown" as "write the id as-is"
  while treating a number as a measured fact worth exporting into
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS`.
- Fixed along the way: the `max_context_ref1` typo in providers.yaml (that
  provider's catalog had never loaded), and `[1m]` is now stripped inside the
  resolver so the pi path stops missing ids the cld path already handled.

## Out of scope

- No automatic writes back into `model_limits.yaml` from observed traffic; the
  file is human-authored.
- No `--draft` generator yet (see "Finding the holes").
- No alias matching for embedding/image/video families by default: a wrong
  window there is cosmetic and those are usually excluded anyway.

## providers.yaml `defaults:` (considered, kept minimal)

`max_context_ref` points at the same models.dev URL for every provider that
uses it, which invites a general "base provider config" so it can be written
once. Measured and rejected in that form:

- `base_url` is unique for **22 of 23** providers, `models_url` for **13 of 14**.
  A base block would carry one field and every provider would override
  everything else - the shape of an abstraction with nothing to abstract.
- A YAML merge key (`<<: *anchor`) needs `{merge: true}` in the `yaml` package,
  because the default parse returns a literal `{"<<": {...}}` key. `yq` does
  expand it, but prints `--yaml-fix-merge-anchor-to-spec is false` on stderr on
  every invocation, which is the same class of noise `yq()` already captures to
  keep it out of cld's output.
- Anchors copy rather than inherit: changing the anchor silently revalues every
  provider that pulls it in, with nothing at the point of use saying so.

What shipped instead is one reserved key, `defaults.max_context_ref`, applied by
`resolveProviderDefault` (pi path) / `yqProviderDefault` (cld path) with the
same rule: **the provider's own key wins, and an empty string is a real value
that opts out**. `hasOwnProperty` rather than truthiness is what makes the
opt-out possible. Measured across 823 live ids: the shared catalog takes **442**
ids off the 128000 placeholder, so this one key is worth having - a general
scheme still is not.

Also folded in: `documentation`, `anthropic_url`, `anthorpic_url`,
`openai_completion_url` and `openapi_response_url` were read by **no** code
path (0 hits across cld-ts, ts-lib and the extension). They are now `x-`
prefixed so editing them is visibly inert rather than silently ineffective.