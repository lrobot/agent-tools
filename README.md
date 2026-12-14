# agent-tools

Cross-machine home for the `cld` launcher sources, shared ts-lib helpers, and
pi extensions. Designed to be cloned anywhere on any machine (mac/Linux today,
Windows later): all runtime paths resolve via `os.homedir()` conventions, never
via machine-specific absolute paths. See `mise.toml` for the layout rationale
and the task list.

## Layout

```text
agent-tools/
├── mise.toml             tasks: build-cld, setup-providers-link, setup-omp-ext
├── scripts/              task scripts (.sh POSIX half + .ps1 Windows half)
├── cld-ts/               cld launcher sources (core.ts compiled to a native binary)
├── ts-lib/               shared helpers, model limits, and pure v2 config normalization
├── cfg/                  (reserved; provider configs live in pi-exts/pi-yaml-providers)
└── pi-exts/
    ├── include-rule.ts   loaded via settings.json "extensions" (file path)
    ├── pi-yaml-providers/ pi extension: YAML/TOML-defined providers (plain files, this repo)
    ├── pi-antigravity/   GIT SUBTREE of github.com:Rahularya01/pi-antigravity (main)
    ├── pi-multi-account/ GIT SUBTREE of github.com:Sarrius/pi-multi-account (main)
    ├── pi-proxy-router/  GIT SUBTREE of github.com:leench/pi-proxy-router (master)
    └── pi-usage/         GIT SUBTREE of github.com:mtrojnar/pi-usage (main)
```

## Runtime paths (all via os.homedir(), portable to Windows)

| Path | What |
|---|---|
| `~/.local/bin/cld(.exe)` | built launcher binary (build.ts output) |
| `~/.local/bin/cld.*.yaml` | per-instance configs (cld resolves them relative to the binary) |
| `pi-exts/pi-yaml-providers/providers.toml` | provider config, read from the package the extension loaded (no symlink) |
| `~/.agent_instances.{yaml,toml}` | instance definitions, synced between machines via dotfiles |

Generic env overrides: `AGENT_PROVIDERS_CONFIG`, `AGENT_INSTANCES_CONFIG`,
`AGENT_MODEL_LIMITS_CONFIG`. Legacy `*_YAML` overrides remain supported. Without
an override, exactly one of `.toml` / `.yaml` is discovered; if both exist, the
loader reports an ambiguity instead of silently merging or choosing one.
`AGENT_PROVIDER_CACHE_DIR` and `AGENT_SECRET_SCRIPT` provide isolated cache and
secret-command overrides.

The Pi YAML provider extension retrieves each instance's `secret_key_name` via
`bash ~/.local/bin/secret.sh get <name>`. The command must write the token to
stdout. Failed or empty lookups skip the instance and produce a warning; the
extension no longer reads `~/.ssh/secret.yaml`. Reloading models retrieves the
secret again.

## providers.yaml shape

Two kinds of keys, and the distinction matters when editing:

- **Read by the code**: `name`, `base_url`, `base_url_v1`, `models_url`, `models`,
  `max_context_ref`, `max_context_vendor`, `prefer_alias`,
  `secret_use_as_auth_token`. Change one of these and behavior changes.
- **`x-` prefixed**: documentation for a human, never parsed. Keeping them
  prefixed makes it visible that editing them does nothing.

A top-level `defaults:` block supplies `max_context_ref` to every provider that
does not set its own; `max_context_ref: ""` on a provider opts it out. That is
the whole inheritance mechanism on purpose - `base_url` is unique for 22 of 23
providers, so a general `base:`/`<<: *anchor` scheme would carry one field
while adding merge-order questions (and the two yaml paths disagree by default:
the `yaml` package needs `{merge: true}` to expand a merge key at all, while
`yq` expands it but warns on stderr on every invocation).

## Provider config v2 (TOML or versioned YAML)

V2 adds explicit per-instance wires, concise URL derivation, model visibility,
true aliases, and independent context/output metadata. TOML is the recommended
new syntax, but the same `version = 2` structure also works in YAML. Existing
unversioned YAML stays on the legacy behavior path; provider and instance files
must both be v2 when opting in.

Start with the validated examples:

- `pi-exts/pi-yaml-providers/providers.example.toml`
- `pi-exts/pi-yaml-providers/instances.example.toml`
- `pi-exts/pi-yaml-providers/model_limits.example.toml`

A conventional provider needs only its root URL:

```toml
version = 2

[providers.example]
super_base_url = "https://api.example.com"

[providers.example.models.fast]
upstream = "vendor/gpt-5.2"
wires = ["chat", "responses"]

[providers.example.models."claude-sonnet-4-5"]
wires = ["anthropic"]
```

This derives `models_url = https://api.example.com/v1/models`, Anthropic's root
base URL, Chat/Responses base URLs ending in `/v1`, the default auth style, the
provider display name, and the models.dev catalog URL. Explicit endpoint fields
override only their own values. Deriving a URL never enables a wire by itself.

`base_url` is a **base URL, not the final operation URL**. Pi appends
`/v1/messages` for Anthropic, `/chat/completions` for Chat, and `/responses`
for Responses. For example, to reach `https://gateway.example/api/v3/responses`,
set `base_url = "https://gateway.example/api/v3"`. Full operation URLs are
rejected during validation with a suggestion for the correct base URL.

Each API-key instance chooses its wires:

```toml
version = 2

[instances.work]
provider_name = "example"
secret_key_name = "example-work"
wires = ["anthropic", "chat", "responses"]

[instances.work.models]
include = ["fast", "claude-*"]
exclude = ["*-2025-*", "text-embedding-*"]
```

- `chat` maps to `openai-completions`; `responses` maps to `openai-responses`.
- `primary_wire` is optional. When explicitly set, that wire uses the short
  instance ID and other wires use suffixes. When omitted, every wire gets a
  suffix: `-anthropic`, `-openai` for Chat, and `-responses`. It is never
  inferred from array order.
- `pi_profile` defaults to `["default"]`. A single-wire instance may omit
  `wires`; `default_wires` can provide an explicit provider-level default.
  `[defaults] default_wires = ["anthropic", "chat", "responses"]` sets the
  global fallback, intersected with each provider's `supported_wires` so an
  unsupported Responses endpoint is never required. Provider-level
  `default_wires` overrides the global value. `[defaults] supported_wires`
  similarly sets the global capability ceiling, intersected with resolvable
  endpoint URLs; it does not itself enable a wire. Provider-level
  `supported_wires` takes precedence.
- Model rules default to visible, public name = table key, upstream = table key,
  and the instance's effective wires. `wire_enabled` boolean-table syntax is
  also accepted and normalized to the same wire set.
- Provider-level exclusions use `[providers.example.models]` with
  `exclude = ["cosyvoice-*", "omnihuman-*"]`. This reserved key applies to all
  instances and wires; instance `models.include` / `exclude` then narrows the
  catalog further for one API key.
- A custom table key such as `fast` is a true Pi alias. Native request payloads
  still send the official `upstream` ID for all three protocols.
- `cld` always requires the Anthropic wire for an instance; its picker displays
  aliases but continues to persist official upstream model IDs.
- Providers migrated from legacy YAML use `wire_selection = "legacy-model-name"`
  to retain the old GPT/Codex-versus-Anthropic partition. Put it under
  `[defaults]` to share it, or on one provider to override the default. To expose
  Responses, add its provider endpoint and `supported_wires` entry, enable it on
  the instance, and set explicit per-model `wires` such as `["chat", "responses"]`.
  Alternatively, `wire_selection = "inherit"` opts into the normal inherited
  multi-wire behavior.

Use `/modelcatalog [instance]` to inspect public/upstream IDs, discovery source,
effective wires, and visibility reasons. `/modelcontext [--missing] [instance]`
shows context and output limits with independent per-field provenance for v2.
`/modelreload [--refresh-catalog] [instance]` rereads config and refreshes
provider model lists, while retaining any valid models.dev cache. Add
`--refresh-catalog` only when you deliberately want a new models.dev download.
Invalid config leaves the last known-good registrations intact.

Discovery uses curl outside Pi's fetch pipeline, so `pi-proxy-router` does not
cover it. Set `discovery_proxy = "socks5h://host:7890"` on a v2/v3 instance to
proxy only that instance's `/models` probes. It does not affect chat requests.
For the shared models.dev catalog download, set
`PI_TOML_PROVIDER_MODEL_DEV_PROXY` in the environment before starting Pi. This
variable is not used for provider model discovery. Catalog downloads are cached
for 24 hours on startup, and `/modelreload` reuses an existing valid cache
unless `--refresh-catalog` is given; a failed refresh can still fall back to
stale cache.

For an actual unversioned legacy setup, use the dedicated compatibility
migration. It preserves existing model-name grouping, primary IDs, endpoints,
auth, filters, and official model IDs, and leaves Responses disabled:

```bash
cd pi-exts/pi-yaml-providers
pnpm config:migrate:legacy          # dry run: print each instance's mapping
pnpm config:migrate:legacy --write  # create providers/instances/limits TOML
```

The legacy migrator refuses overwrites. Validate the explicit TOML paths before
moving the old files aside and linking the new provider config with
`mise run setup-providers-link`. Keep the old YAML files in a backup until the
new Pi and cld model listings have been checked.

For an already versioned v2 YAML document, convert and verify TOML without
overwriting an existing file:

```bash
cd pi-exts/pi-yaml-providers
pnpm config:migrate providers /path/providers.yaml /path/providers.toml
pnpm config:migrate instances /path/instances.yaml /path/instances.toml \
  --providers /path/providers.toml
# Later, verify normalized equivalence without rewriting:
pnpm config:migrate providers /path/providers.yaml /path/providers.toml --check
```

The generic `config:migrate` command deliberately refuses to auto-convert
unversioned legacy YAML; only `config:migrate:legacy` understands the legacy
compatibility mapping.

## Model capability resolution

Limits and capabilities are separate ladders. `ts-lib/limits.ts` resolves
context/output; `ts-lib/capability.ts` resolves `image`, `toolCall`, and
`reasoning` with per-field provenance:

| # | stage | source |
|---|---|---|
| 1 | provider model rule `image_input` / `reasoning` | explicit |
| 2 | live `/models` capability field | live |
| 3 | `catalog_id` mapping into models.dev | catalog-id |
| 4 | exact upstream id in models.dev | catalog |
| 5 | conservative text-only | default |

models.dev is the practical authority here because the official OpenAI
`/v1/models` publishes only `id`/`object`/`created`/`owned_by`, and most reseller
gateways publish even less. The catalog projection now keeps
`modalities.input`, `attachment`, `tool_call`, and `reasoning` alongside the
limits, so 6,820 of 10,013 catalog rows contribute real modality data.

Two rules keep this honest:

- Image support requires `modalities.input` to contain `image`. A bare
  `attachment: true` is not evidence of vision: models.dev also sets it for
  audio and PDF attachments (148 such rows), so it is only used when no modality
  list exists at all.
- Pricing fields are never capability evidence. A gateway advertising
  `image_input_price_per_million_tokens` for a model the catalog lists as
  text-only (`glm-5.3` is exactly this case) must not be read as visual support.

Gateway-invented model ids need a `catalog_id` mapping, otherwise nothing can
name their capabilities:

```toml
[providers.gzlangze.models."cmcc-dsv41017-free"]
catalog_id = "deepseek/deepseek-v4.1-flash"
```

## cld context-window detection

`_modelselect` detects each model's real context window and persists it:
>=1M windows become a `[1m]` suffix on the model ID in `cld.<instance>.yaml`
(client-side selector; claude strips it before the wire), sub-1M windows land in
an optional `context:` section and are exported as `CLAUDE_CODE_MAX_CONTEXT_TOKENS`
at launch. Without this, claude assumes 200K for every unrecognized gateway ID and
auto-compacts there. Full design + wire-capture evidence: `docs/design_cld_context_window.md`.

## Model context limits (renamed models)

Platforms rename models, so an exact-id catalog lookup misses on any respelling
and silently falls back to a 128000 placeholder - which makes a 1M-window model
compact ~8x too early. `ts-lib/limits.ts` implements one ladder shared by cld
and the pi extension, and `model_limits.{yaml,toml}` (next to the provider
config) is the human-owned authority in front of it:

| # | stage | source |
|---|---|---|
| 1 | `overrides` | a number written by hand - always wins |
| 2 | live `/models` | what the platform reports for this key |
| 3 | `alias` | -> which catalog entry to read instead |
| 4 | `max_context_ref` | models.dev, exact id |
| 5 | `rewrite` | clean the id up, retry the catalog |
| 6 | `default_limits` | per-provider floor for unknown ids |
| 7 | 128000 / 8192 | nobody knows - flagged, never silent |

`alias` maps **the platform's spelling (key)** to **a catalog id (value)**;
`<vendor>/<id>` pins one models.dev subtree for platform-specific numbers.
`/modelcontext` prints every model with the source of its value (`~` = guessed
from the id, `!` = placeholder) so a wrong window is visible instead of being
felt as "compaction is acting weird today". V2 resolves context and output
independently and reports each field's own source. The annotated references are
`pi-exts/pi-yaml-providers/model_limits.example.yaml` and
`model_limits.example.toml`; the live table beside them starts minimal and
grows as `/modelcontext --missing` points at real ids. Design and the
measurements behind each stage: `docs/design_model_limits_resolution.md`.

## Git subtrees

The four pi extensions are embedded with full upstream history via
`git subtree add` (no `--squash`), so this repo is self-contained AND can
exchange commits with upstreams:

- Upstream histories appear as ordinary commits in `git log`; each subtree
  arrived in its own merge commit (see `git log --oneline --graph`).
- Each upstream has a named remote in this repo (see `git remote -v`).
- Subtree state verified 2026-11-11 for `pi-exts/pi-usage`: upstream history
  merged via `51fcd4fc` (upstream v0.2.0 + proxy-router bridge) and `98fa21f9`
  (vendor instances + OAuth accounts); all nested-repo commits are ancestors of
  this repo's HEAD and the on-disk tree hash equals `HEAD:pi-exts/pi-usage`,
  so the content is fully contained here (39 tracked files).
- **Local modifications** to a subtree are committed on top, in this repo
  (currently: pi-antigravity per-provider proxy patch, pi-multi-account
  custom-family-registry, pi-proxy-router antigravity OAuth endpoints +
  npm-undici-by-path load so ProxyAgent survives Bun's `undici` builtin
  aliasing — see anti-network-blocking.md in /opt/ops — plus the
  globalThis `__piProxyRouter` bridge (v1.3.0), pi-usage routing its usage
  checks through that bridge — both committed in this repo, see
  docs/design_pi_usage_proxy_router.md in /opt/ops for the design).
  Keep them as separate commits from subtree pulls so both directions stay
  clean.

### Update a subtree from upstream

```bash
git subtree pull --prefix=pi-exts/pi-antigravity pi-antigravity main
git subtree pull --prefix=pi-exts/pi-multi-account pi-multi-account main
git subtree pull --prefix=pi-exts/pi-proxy-router pi-proxy-router master
git subtree pull --prefix=pi-exts/pi-usage pi-usage main
```

### Push local subtree changes upstream (needs a fork + write access)

The upstreams belong to other GitHub accounts, so push to your own fork's
branch first, then open a PR:

```bash
git remote add my-fork git@github.com:<you>/pi-proxy-router.git
git subtree push --prefix=pi-exts/pi-proxy-router my-fork my-feature-branch
```

`git subtree push` replays only the commits touching that prefix, so the
fork branch contains just the extension's own history + your changes.

### Gotchas learned

- `git subtree add` refuses a prefix that exists on disk, even as an
  untracked dir with identical content (git 2.54). Move the dir aside,
  add the subtree, then re-apply local changes.
- A subtree dir must never contain a nested `.git` (e.g. left by a manual
  clone or copy). It turns the dir into an invisible nested repository:
  the parent's `git status` stays silent about it and `git -C <dir>` shows
  the wrong history. Compare the tree hashes first
  (`git -C <dir> rev-parse 'HEAD^{tree}'` vs parent
  `git rev-parse 'HEAD:pi-exts/<name>'`), then delete the nested `.git`
  once they match — the subtree files stay tracked in this repo.
  (Done for pi-usage on 2026-11-11; its nested `.git` had no commits that
  were missing here.)
- Never `--squash` a subtree you intend to `subtree push` later.
- `node_modules/` is gitignored everywhere; after a fresh clone run
  `bun install` in `pi-exts/pi-yaml-providers` (and the subtree dirs that
  need it) before `pi` loads them.

## Machine setup (fresh clone, any OS)

```bash
mise install          # tools + postinstall-all hook:
                      # builds cld into ~/.local/bin, links provider config,
                      # links the extension into oh-my-pi
# pi: register the extensions (settings.json is per-machine)
pi install <clone-path>/pi-exts/pi-antigravity
pi install <clone-path>/pi-exts/pi-multi-account
pi install <clone-path>/pi-exts/pi-proxy-router
pi install <clone-path>/pi-exts/pi-usage
pi install <clone-path>/pi-exts/pi-yaml-providers
# plus: add "<clone-path>/pi-exts/include-rule.ts" to settings.json "extensions"
```

Legacy note: this content lived in `~/.dotc/` (cld sources) and
`~/.pi-extensions/` (pi extensions) before 2026-10-18; `~/.dotc/` now keeps
only the compiled binary's historical docs.
