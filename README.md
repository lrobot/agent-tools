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
├── ts-lib/               shared helpers (lib.ts) + cross-machine yaml path resolvers
├── cfg/                  (reserved; providers.yaml lives in pi-exts/pi-yaml-providers)
└── pi-exts/
    ├── include-rule.ts   loaded via settings.json "extensions" (file path)
    ├── pi-yaml-providers/ pi extension: yaml-defined providers (plain files, this repo)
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
| `~/.local/bin/providers.yaml` | symlink -> `pi-exts/pi-yaml-providers/providers.yaml` (setup-providers-link) |
| `~/.agent_instances.yaml` | instance definitions, synced between machines via dotfiles |

Env overrides: `AGENT_PROVIDERS_YAML`, `AGENT_INSTANCES_YAML`, `AGENT_MODEL_LIMITS_YAML`
(read by `resolveProvidersYaml()` / `resolveInstancesYaml()` / `resolveModelLimitsYaml()`
in `ts-lib/lib.ts`).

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
and the pi extension, and `model_limits.yaml` (next to `providers.yaml`) is the
human-owned authority in front of it:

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
felt as "compaction is acting weird today". The annotated reference is
`pi-exts/pi-yaml-providers/model_limits.example.yaml`; the live table beside it
(`model_limits.yaml`) starts minimal and grows as `/modelcontext --missing`
points at real ids. Design and the measurements behind each stage:
`docs/design_model_limits_resolution.md`.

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
                      # builds cld into ~/.local/bin, links providers.yaml,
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
