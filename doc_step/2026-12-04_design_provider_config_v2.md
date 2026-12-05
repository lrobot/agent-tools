# Provider configuration v2: wires, model policy, aliases, and TOML

Status: **implemented; legacy YAML compatibility retained**

Date: 2026-12-04

Scope: `pi-exts/pi-yaml-providers`, its shared configuration consumers in
`cld-ts` / `ts-lib`, and the per-key instance configuration.

Terminology: “OpenAI wire” below means either **OpenAI Chat Completions** or
**OpenAI Responses**, not an OpenAPI schema document.

Implementation note: the pure normalized schema lives in `ts-lib/v2-config.ts`;
Pi-specific YAML/TOML parsing and registration live in
`pi-exts/pi-yaml-providers/v2-config.ts` and `v2-provider.ts`. Native alias
translation is in `alias-stream.ts`, cld adaptation in `cld-ts/config.ts`, and
non-destructive migration in `migrate-config.ts`. The examples and runtime tests
are executable references for the final behavior.

## 1. Recommendation

Do not add three provider-wide booleans to the current YAML and do not perform a
YAML-to-TOML text conversion as the first step.

Instead:

1. Separate **provider capabilities** from **per-key choices**, with concise
   defaults:
   - `super_base_url` derives conventional discovery and wire URLs;
   - authentication, display names, catalog URLs, visibility, and model fields
     have deterministic defaults;
   - explicit provider fields override only non-standard exceptions;
   - an instance (one API key) explicitly enables the wires it wants to expose.
2. Replace model-name-based API guessing with explicit per-model wire rules.
3. Keep model visibility per instance, with an allowlist, a denylist, and an
   audit command that explains why a model is visible or hidden.
4. Resolve context-window and output-limit metadata independently, with
   independent provenance.
5. Support true public model aliases while always sending the official upstream
   model ID in requests.
6. Introduce a normalized, versioned schema first, then add TOML as an equal
   input format. Keep YAML working through a legacy adapter; never merge two
   configuration files implicitly.

This gives one API key access to all three wires without making unsupported or
unwanted wire/model combinations visible.

## 2. What the current implementation does

| Area | Current behavior | Limitation |
|---|---|---|
| Provider endpoints | `ProviderEntry` has `base_url`, `base_url_v1`, and `models_url` | `resolveBaseUrlV1()` deliberately returns `base_url`; `base_url_v1` is currently unused |
| Documented wire URLs | Several providers have `x-anthropic_url`, `x-openai_completion_url`, and `x-openapi_response_url` | `x-` fields are documentation only and cannot affect registration |
| Wire selection | `groupModelsByApi()` sends names beginning with `gpt` or `codex` to `openai-completions`; everything else goes to `anthropic-messages` | It guesses from a display name, partitions rather than multi-exposes models, and has no Responses group |
| Per-key configuration | `InstanceEntry` owns `secret_key_name`, profiles, and exclusions | There is no per-instance wire enablement |
| Model hiding | Per-instance `pi_models_exclude` regexes and global exact `exclude_models` already cover live, cache, and static sources | There is no allowlist, no friendly glob form, and no single view explaining the effective catalog |
| Static models | `providers.yaml` maps a custom key to an official ID | Pi passes only `Object.values(provider.models)` to fallback discovery, so the custom key is discarded |
| cld aliases | cld reads static mapping keys as display names and values as official IDs | This behavior is not shared with Pi |
| Context/output metadata | Live data, `model_limits.yaml`, models.dev, rewrites, provider defaults, fallbacks, and `/modelcontext` already exist | Provenance is combined for both fields; a partial result can prevent a later source from filling the other field |
| Configuration format | Pi uses the `yaml` package; cld reads the same provider file through `yq` | Renaming only the Pi file to TOML would break cld and the existing path/setup contract |

The extension’s focused baseline currently passes: **48 tests, 0 failures**.

### Metadata problem worth fixing

`ts-lib/limits.ts` already merges partial live and alias values, but the overall
resolver returns one `source` and one `fuzzy` flag for the pair. For example, a
live listing that supplies only context can return before the catalog is asked
for output. A literal override containing only context similarly leaves output
to the final default in `resolveAll()` rather than continuing through the full
output-field ladder.

The v2 resolver should therefore run the complete ladder once per field.

## 3. Configuration ownership

Keep these concerns separate:

| Configuration | Owner | Examples |
|---|---|---|
| Provider | Shared endpoint and catalog definition | `super_base_url`, optional wire/auth overrides, model discovery URL, upstream model capabilities, catalog metadata |
| Instance | One credential and one user’s exposure policy | Secret reference, profiles, enabled wires, primary wire, include/exclude rules |
| Limits compatibility table | Shared optional fallback rules | Global ID rewrites, legacy overrides, last-resort defaults |

No API key value should be added to either TOML or YAML. Continue storing only
`secret_key_name` and resolving it through the existing secret command.

## 4. Wire model

Use three short configuration names mapped directly to Pi API implementations:

| Config name | Pi `api` | Typical path served by the configured base URL |
|---|---|---|
| `anthropic` | `anthropic-messages` | Anthropic Messages |
| `chat` | `openai-completions` | OpenAI Chat Completions |
| `responses` | `openai-responses` | OpenAI Responses |

A wire needs a resolved `base_url`, but most URLs should not need to be written.
The provider may set `supported_wires` as an optional constraint; if omitted,
every wire whose URL can be resolved is configurable. This does **not** enable
all of them at startup.

The instance selects the desired subset. If instance `wires` is omitted, use
`provider.default_wires` when present; otherwise a provider with exactly one
supported wire defaults to that wire. A multi-wire provider without
`default_wires` requires an explicit instance `wires` array. This keeps the
common single-wire case short without silently exposing three copies of every
model on a multi-wire gateway.

A model can further restrict the wires on which it is known to work:

```text
effective model wires
  = provider-supported wires
  ∩ instance-enabled wires
  ∩ model-supported wires (when specified)
```

If a model has no explicit `wires` rule, it inherits the instance-enabled wires.
Consequently, enabling all three can intentionally list an unconfigured model
three times. Use per-model `wires` to prevent that where the gateway does not
support every model on every wire.

URL derivation and wire enablement are deliberately separate: deriving a
Responses URL does not claim that the service implements Responses. Do not
auto-enable Responses from the existence of `/models`, and do not send billable
probe requests during startup. Wire enablement must be explicit or come from an
explicit `default_wires` setting.

### Conventional derivation

Trim trailing `/` characters from `super_base_url`, then derive each omitted
field independently:

| Resolved field | Default when `super_base_url = "https://api.example.com"` |
|---|---|
| provider `name` | provider table key (`example`) |
| `models_url` | `https://api.example.com/v1/models` |
| Anthropic `base_url` | `https://api.example.com` (conventional request: `/v1/messages`) |
| Chat `base_url` | `https://api.example.com/v1` |
| Responses `base_url` | `https://api.example.com/v1` |
| Anthropic `auth` | `x-api-key` |
| Chat / Responses `auth` | `bearer` |
| `catalog_url` | built-in `https://models.dev/api.json`, unless globally overridden |

An explicit `models_url`, `wires.<wire>.base_url`, or `wires.<wire>.auth`
overrides only that field; all other defaults still apply. A gateway whose
Anthropic endpoint lives under `/anthropic`, or whose model catalog uses a
non-standard path, must override that exception rather than relying on a more
aggressive guess.

### Provider registration IDs

Pi model identity includes the provider registration ID. Enabling another wire
must not unexpectedly rename existing model references.

Recommended v2 rule:

- the primary wire keeps the bare instance ID;
- non-primary Anthropic uses `<instance>-anthropic`;
- non-primary Chat Completions uses `<instance>-openai` to retain the existing
  suffix convention;
- non-primary Responses uses `<instance>-responses`;
- reserved built-in collisions retain the existing `dotc-` protection.

`primary_wire` is optional. When omitted, every wire uses its explicit suffix:
`<instance>-anthropic`, `<instance>-openai`, and `<instance>-responses`.
Array order never selects a primary wire. When `primary_wire` is explicitly
set, that wire keeps the bare instance ID and every other enabled wire uses
its suffix. This is an intentional opt-in to a short ID: changing the primary
wire changes saved `provider/model` references; omitting it makes every ID
wire-explicit and stable under wire reordering.

The legacy adapter keeps the current registration behavior for configurations
that do not opt into v2.

## 5. Proposed TOML schema

The same v2 data model can be represented in YAML during the transition. TOML
is shown here because conventional settings stay compact while exceptional
endpoint overrides and typed booleans remain explicit.

### `providers.toml`

```toml
version = 2

[providers.example]
super_base_url = "https://api.example.com"

# Everything below is derived or uses its normal default:
# name = "example"
# models_url = "https://api.example.com/v1/models"
# anthropic.base_url = "https://api.example.com"
# chat.base_url = "https://api.example.com/v1"
# responses.base_url = "https://api.example.com/v1"
# anthropic auth = x-api-key; OpenAI auth = bearer
# catalog_url = "https://models.dev/api.json"

# Optional string shorthand: public alias = official upstream ID. It preserves
# the meaning of the current providers.yaml models mapping.
[providers.example.models]
short-name = "official-id"

# A rich model entry uses a table. The public model ID is the table key. If
# `upstream` is omitted, the key is also the official upstream ID. This entry
# exposes `fast` in Pi and sends `vendor/gpt-5.2` to the gateway.
[providers.example.models.fast]
upstream = "vendor/gpt-5.2"
wires = ["chat", "responses"]
catalog_id = "openai/gpt-5.2"
context_window = 400000
max_output_tokens = 128000

# Defaults not written above include:
# name = "fast", visible = true, expose_upstream = false
# Other metadata continues through live/catalog resolution.

# No alias here: public ID, display name, and upstream ID all default to the
# table key. Only the non-default wire restriction needs to be written.
[providers.example.models."claude-sonnet-4-5"]
wires = ["anthropic"]
catalog_id = "anthropic/claude-sonnet-4-5"
```

Only exceptional endpoints need the expanded form. In this example Chat still
uses derived values, while Anthropic and discovery are overridden:

```toml
[providers.special]
super_base_url = "https://special.example.com"
name = "Special Gateway"
models_url = "https://special.example.com/custom/models"
supported_wires = ["anthropic", "chat"]
default_wires = ["chat"]

[providers.special.wires.anthropic]
base_url = "https://special.example.com/anthropic"
auth = "bearer"
```

Model entries have two roles, matching the current discovery philosophy:

1. when live discovery succeeds, entries overlay matching upstream IDs with
   aliases, visibility, wires, and metadata;
2. when live discovery and cache both fail, entries form the static fallback
   catalog.

A live model with no matching entry remains visible under its upstream ID,
subject to instance filters. An entry whose upstream ID is absent from a
successful live listing is not automatically added as an extra available model.
`expose_upstream = true` can list the official ID in addition to an alias when
that is explicitly wanted.

Field meanings and defaults:

- `upstream`: official model ID sent to the provider; defaults to the table key.
- `name`: human display label; defaults to the public table key and is not the
  request model ID.
- `wires`: supported/exposed wires; defaults to the effective instance wires.
- `catalog_id`: models.dev lookup target; defaults to the normal upstream-ID
  catalog lookup and is unrelated to the public Pi alias.
- `context_window` / `max_output_tokens`: optional human overrides; normally
  omitted so live/catalog resolution can supply them.
- `reasoning` / `image_input`: optional capability overrides; normally omitted
  so live/catalog metadata and conservative defaults apply.
- `visible`: defaults to `true`; set `false` to hide this entry everywhere.
- `expose_upstream`: defaults to `false` for an alias; set `true` to list both
  the alias and its official ID.

`context_window = 0` should consistently mean “not a chat model” and prevent
chat registration, rather than merely registering a model with a zero window.

### `instances.toml`

This is the TOML counterpart of `~/.agent_instances.yaml`; existing field names
are retained where practical.

```toml
version = 2

[instances.work]
provider_name = "example"
secret_key_name = "example-work"
wires = ["anthropic", "chat", "responses"]

# Omitted defaults:
# pi_profile = ["default"]
# Omit primary_wire to give every registration an explicit wire suffix.
# Set primary_wire explicitly only when that wire should use the short ID.

[instances.work.models]
# Empty or omitted include means all discovered models.
include = ["fast", "claude-*", "deepseek-*"]
# Exclude always wins over include. Only `*` is special; entries without `*`
# are exact IDs. Legacy regex exclusion remains available during migration.
exclude = ["*-2025-*", "text-embedding-*"]
```

Visibility processing should be identical for live, cache, and static models:

1. apply provider `visible = false`;
2. apply instance `include`, when non-empty;
3. apply instance `exclude` (it wins over `include`);
4. apply the legacy global hard exclusions during the compatibility period;
5. intersect model wires with instance-enabled wires.

For convenience, include/exclude patterns match both the public alias and the
official upstream ID. Filtering and metadata lookup must nevertheless retain
the upstream ID internally so an alias cannot detach a model from its catalog
entry.

### Why not only three booleans?

An instance table such as this is possible:

```toml
[instances.work.wire_enabled]
anthropic = true
chat = true
responses = false
```

It is a reasonable alternative. The concern is not the syntax itself, but
undefined inheritance behavior. Suppose a provider enables Anthropic by
default and an instance writes only:

```toml
[instances.work.wire_enabled]
chat = true
```

Does omitted `anthropic` mean "inherit the provider default" or "disable it"?
At each wire there are potentially **three** states: explicitly `true`,
explicitly `false`, or absent/inherit. That is the “tri-state inheritance rule”
referred to above.

The `wires` array has simpler semantics:

- the whole field is absent: inherit the documented default;
- the field is present: listed wires are enabled and unlisted wires are disabled.

It also maps directly to the internal `Set<Wire>` used for the provider /
instance / model intersection and extends to another wire without adding new
per-boolean inheritance logic. `primary_wire` is independent: it controls the
short registration ID, not set membership.

If direct toggling is the main UI goal, the boolean table can be accepted as
input syntax. When the whole table is present, normalize `true` to set
membership and treat `false` or omitted entries as non-members; when the whole
table is absent, apply the same default as an omitted `wires` field. Both syntax
forms must then produce exactly the same `Set<Wire>` and behavior. The boolean
form must not introduce a second inheritance or registration model.

## 6. True model aliases

Pi’s `model.id` is sent upstream; `model.name` is only a label. Therefore these
are different features:

- display label: `name = "Fast GPT"`, while users still select the official ID;
- true alias: users select `fast`, while the upstream request contains
  `model = "vendor/gpt-5.2"`.

The proposed model table supports the second, which is what the current custom
mapping appears intended to express.

### Implementation direction

Register the public alias as Pi’s model ID, then wrap the selected native Pi API
stream so its outgoing payload replaces only the top-level `model` field with
the official upstream ID. Use Pi’s native Anthropic, Chat Completions, and
Responses implementations; do not copy their serializers or streaming code.

The wrapper must:

- compose any existing `options.onPayload` hook and apply the alias mapping to
  its returned payload;
- leave payloads without an alias unchanged;
- preserve streaming events, tool calls, usage, cancellation, and response
  instrumentation;
- use the same mapping in every enabled wire registration;
- never log the API key or complete payloads.

The existing `createPayloadStream` pattern in
`pi-exts/pi-multi-account/provider-payload-stream.ts` demonstrates the required
hook composition and native API delegation. The yaml-provider implementation
should have its own focused, tested wrapper or a deliberately shared helper,
not an implicit runtime dependency on another extension being loaded.

A virtual model is not the first choice for a simple alias: it requires a
physical upstream model to remain registered and adds routing/stickiness
semantics that a one-to-one rename does not need.

## 7. Better context-window and output metadata

Keep the existing multi-source idea, but normalize these names:

- `max_context_ref` → `catalog_url`;
- `max_context_vendor` → `catalog_vendor`;
- metadata `alias` → `catalog_id` (to avoid confusion with public model aliases);
- `prefer_alias` → `prefer_catalog_id`.

Legacy names remain accepted by the adapter.

Resolve **each field independently** in this order:

| Order | Source | Meaning |
|---|---|---|
| 1 | direct model override, then legacy `overrides` | Human-stated value for this exact upstream model |
| 2 | live `/models` field | Platform’s report for this key |
| 3 | `catalog_id` / legacy metadata alias | Human-selected catalog row |
| 4 | exact catalog lookup | Upstream ID, with optional vendor pinning |
| 5 | non-recursive rewrite, then catalog lookup | Explicitly marked as fuzzy |
| 6 | provider default for that field | Explicitly marked as a guess |
| 7 | global fallback | Explicitly marked as unknown |

`prefer_catalog_id` may swap steps 2 and 3, preserving the current opt-in
behavior. All automatic lookups use the official upstream ID, never the public
alias.

The result shape should conceptually be:

```ts
{
  context: { value: number, source: Source, fuzzy: boolean, matched?: string },
  output: { value: number, source: Source, fuzzy: boolean, matched?: string }
}
```

This fixes both partial-value fallback and misleading provenance. For example,
`/modelcontext` should be able to print:

```text
work fast  ctx=400000 (override)  out=128000 (catalog:openai/gpt-5.2)
```

A `--missing` or `--unknown` report should flag a row when **either** field is a
provider default or global fallback, not only when the pair’s single combined
source is `fallback`.

Do not automatically write observed values back into human configuration.
Continue making guesses visible instead of silently learning possibly incorrect
limits.

## 8. Model and reload audit surface

Add a read-only `/modelcatalog [instance]` command (name subject to implementation
review) that shows:

- public ID and upstream ID;
- visible/hidden state and the rule responsible;
- enabled/effective wires and registration IDs;
- context and output values with independent sources;
- discovery source: live, fresh cache, stale cache, or static fallback.

Keep `/modelcontext` as the focused limits report.

Enhance `/modelreload`, or add a separate configuration reload command, so it:

1. rereads and validates provider, instance, visibility, wire, and alias config;
2. builds the complete next registration set before changing the active set;
3. keeps the last known-good configuration if validation fails;
4. re-registers changed providers and calls `pi.unregisterProvider()` only for
   removed registration IDs owned by this extension;
5. never unregisters built-ins or providers owned by another extension.

This is necessary for wire disabling and model muting to take effect without
leaving stale registrations behind. The current reload path refreshes models
but does not reload the configuration files or remove disappeared wire groups.

Interactive commands may suggest TOML lines, but should not rewrite TOML in the
first implementation. Comment-preserving, concurrent-safe editing is a separate
problem.

## 9. TOML migration strategy

### Feasibility

TOML is a good fit for this schema: typed booleans/integers, explicit tables,
quoted model IDs, and no anchor/merge semantics. It does not itself provide any
new provider capability; the normalized schema is the important change.

The installed `yq` supports `-p=toml`, so cld can parse TOML to JSON without
adding a dependency to its standalone binary. Pi should use a maintained TOML
parser compatible with its Node/jiti host (for example, evaluate `smol-toml`
with a loading smoke test). Do not rely on `Bun.TOML`, because the extension is
loaded by Pi rather than guaranteed to run inside Bun.

### Required compatibility rules

1. Introduce `version = 2` and strict validation before format migration.
2. Parse YAML and TOML into the same normalized internal structures.
3. Accept legacy YAML through a separate adapter that preserves current wire
   grouping, model IDs, filters, and provider registration names.
4. Add generic path overrides such as `AGENT_PROVIDERS_CONFIG` and
   `AGENT_INSTANCES_CONFIG`; retain the existing `*_YAML` variables.
5. Never merge `providers.yaml` with `providers.toml`. An explicit path wins.
   Without one, exactly one discovered file may be selected; if both exist,
   fail with an actionable ambiguity error.
6. Update the setup-link scripts and cld in the same change that enables TOML
   discovery. Changing only the Pi loader is not sufficient.
7. Provide a migration command that writes a new file only with explicit
   confirmation, refuses to overwrite, and compares normalized before/after
   data. A formatter conversion may lose comments; schema migration must not
   lose behavior.
8. Eventually support `model_limits.toml` through the same parser-neutral path,
   or normalize its still-needed rules into v2 without changing their meaning.

### Suggested delivery phases

| Phase | Deliverable | Compatibility gate |
|---|---|---|
| 1 | Versioned normalizer, legacy adapter, strict validation | Existing YAML produces the same registrations |
| 2 | Conventional `super_base_url` derivation, explicit provider/instance wires, per-model wire rules, stable IDs | Default/override combinations and all single-wire and multi-wire combinations tested |
| 3 | Visibility allow/deny rules, audit view, correct reload removal | Live/cache/static parity and no stale owned providers |
| 4 | True aliases and independent per-field limits | Payload tests for all three wires; partial metadata tests |
| 5 | TOML readers for Pi and cld, generic paths, migration checker | YAML/TOML normalized parity and current cld tests |
| 6 | Documentation and deprecation notices | No legacy removal until an explicit later decision |

Phases 2–4 can be implemented against the versioned YAML representation first,
which keeps parser migration from obscuring behavioral regressions.

## 10. Acceptance tests

At minimum:

- legacy YAML golden tests preserve current registrations and IDs;
- `super_base_url` derives every conventional URL exactly as documented;
- an explicit URL/auth override changes only that field and leaves the other
  derived values intact;
- derived URLs alone do not enable a wire;
- omitted instance wires select `default_wires` or the sole supported wire, and
  ambiguous multi-wire omission is a validation error;
- omitted `primary_wire` gives every wire an explicit suffix;
- each wire works alone and in every enabled combination;
- enabling a wire excluded by `supported_wires`, or one without a resolvable
  `base_url`, is a clear validation error;
- one instance retrieves its secret once and uses it for all enabled wires;
- model wire intersection works and unsupported combinations are not listed;
- enabling/disabling a non-primary wire does not rename existing registrations;
- include/exclude and `visible = false` behave identically for live, cache, and
  static fallback, including aliased models;
- reload removes only stale provider IDs owned by this extension;
- public aliases appear in Pi while all three outgoing payload types contain
  the official upstream ID;
- alias wrapping composes existing payload hooks and preserves tool streaming,
  usage, aborts, and errors;
- live-only context plus catalog output resolves both fields and reports
  `live` / `catalog` independently;
- context-only and output-only overrides do not suppress later sources for the
  other field;
- fuzzy/default/fallback states are reported independently per field;
- equivalent YAML and TOML produce deeply equal normalized configs and the same
  Pi and cld behavior;
- duplicate YAML/TOML discovery fails safely instead of choosing silently;
- no test or diagnostic prints secret values or complete provider payloads.

Unit tests should use local fixtures and payload capture. Any real wire smoke
test must be a separate opt-in step because it can incur cost and provider-side
effects.

## 11. Decisions to confirm before implementation

The recommended defaults are:

1. **Convention-based derivation**, with `super_base_url` and deterministic
   defaults for ordinary providers; explicit fields are reserved for exceptions.
2. **True selectable aliases**, implemented by outgoing model-ID translation,
   not display-name-only aliases.
3. **Per-instance explicit wire arrays for multi-wire providers**, with
   `default_wires` or single-wire inference for concise unambiguous cases and
   per-model restrictions to avoid unwanted listings.
4. **Backward-compatible dual-format migration**, eventually covering providers,
   instances, and limits rather than converting only one file.
5. **Config-driven visibility first**, with a read-only audit command; no
   interactive rewriting of TOML in the initial implementation.

Implementation should begin only after these choices and the proposed public
schema are confirmed.
