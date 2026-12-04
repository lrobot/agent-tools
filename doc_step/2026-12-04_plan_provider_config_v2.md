# Provider configuration v2 implementation plan

Date: 2026-12-04
Design: `doc_step/2026-12-04_design_provider_config_v2.md`
Status: implemented and verified

## Constraints

- Preserve the existing YAML behavior through a legacy adapter.
- Do not reset, commit, clean, or overwrite unrelated uncommitted work.
- Keep API secrets out of fixtures, logs, and generated configuration.
- Make URL derivation independent from wire enablement.
- Reuse Pi's native Anthropic, Chat Completions, and Responses streams.
- Keep cld's standalone binary dependency-free; use `yq -p=toml` there.

## Implementation steps

1. Add parser-neutral v2 types and normalization:
   - `super_base_url` field derivation;
   - provider/instance/model defaults;
   - `wires` and optional boolean-table normalization;
   - strict validation with actionable errors;
   - YAML/TOML parsing by file extension and legacy YAML adaptation.
2. Add v2 model/catalog construction:
   - provider-supported, instance-enabled, and model-supported wire intersection;
   - stable primary/non-primary registration IDs;
   - include/exclude/visible filtering over live, cache, and static models;
   - public aliases mapped to upstream IDs;
   - static fallback using the same normalized rules.
3. Add native payload translation for aliases and safe registration reload:
   - compose existing `onPayload` hooks;
   - test all three wire payloads;
   - track extension-owned registration IDs;
   - unregister only stale owned IDs after a successful rebuild.
4. Refactor limit resolution into independent context/output ladders:
   - direct model overrides and catalog IDs;
   - per-field source, fuzzy state, and matched ID;
   - compatibility projection for existing consumers and tests;
   - expanded `/modelcontext` and read-only catalog diagnostics.
5. Add shared TOML/path support:
   - generic config path resolvers with legacy env fallback;
   - ambiguous dual-file discovery errors;
   - cld TOML-to-JSON reading through yq;
   - setup-link support for TOML and YAML;
   - non-destructive migration/normalized-equivalence checker.
6. Add examples and update existing documentation without rewriting live user
   provider or instance configuration.
7. Verify:
   - focused yaml-provider tests;
   - ts-lib and cld tests/build;
   - YAML/TOML normalized parity;
   - alias payload captures for all three wires;
   - legacy registration golden tests;
   - final diff review separating pre-existing user edits from this work.

## Main file boundaries

- New v2 normalization, registration, alias, and test modules under
  `pi-exts/pi-yaml-providers/` where practical.
- Targeted edits to existing `config.ts`, `index.ts`, `models.ts`, and tests.
- Shared per-field resolution in `ts-lib/limits.ts` with tests in both ts-lib
  and the extension.
- Generic config path/format helpers in `ts-lib/lib.ts`.
- Minimal coordinated changes in `cld-ts/core.ts` and setup scripts.

## Completion criteria

The approved schema works in TOML and versioned YAML, legacy YAML keeps its
current behavior, all three wires can be enabled per instance, aliases send the
official upstream ID, model visibility and metadata are auditable, cld can read
TOML, and all affected focused test suites pass.

## Verification results (2026-12-04)

- `pi-exts/pi-yaml-providers`: 78 tests passed; focused TypeScript check passed.
- `ts-lib` + `cld-ts`: 53 tests passed.
- Standalone `cld` bytecode/native compilation passed without bundling a TOML
  library.
- YAML/TOML migration CLI write and normalized `--check` smoke tests passed.
- Real Pi host loaded isolated TOML and listed Anthropic, Chat, and Responses
  registrations with correct limits.
- Real Pi host selected public alias `work/fast`; the local capture server
  received `model: "vendor/gpt"` and returned a successful streaming response.
- Native serializer capture tests verified official upstream IDs for Anthropic,
  Chat Completions, and Responses.
- POSIX setup-link idempotence, PowerShell syntax, TOML syntax, and
  `git diff --check` passed.
- No external commercial provider was called; live network behavior was tested
  only against local fixtures.

## Live migration (2026-12-04)

- Captured the real legacy Pi listing before migration: 35 provider/model rows.
- Migrated `providers.yaml`, `~/.agent_instances.yaml`, and `model_limits.yaml`
  to TOML with `wire_selection = "legacy-model-name"` and Responses disabled.
- Pre-activation and post-activation comparisons both matched all 35
  provider/model identities exactly, with no missing or added registrations.
- Activated `~/.local/bin/providers.toml -> providers.toml` and
  `~/.agent_instances.toml`; setup-link idempotence passed.
- Rebuilt the installed cld binary and verified all 21 instances through TOML
  discovery.
- Normal installed Pi startup (without an explicit extension override) loaded
  51 total rows and retained all 35 migrated identities.
- Simplified `providers.toml` from 8606 to 6061 bytes using equivalent
  `super_base_url`, shared `defaults.wire_selection`, default names/auth, and
  model shorthand. Normal Pi startup still matches all 51 rows exactly.
  Pre-simplify backup: `.cache/provider-config-simplify-20261205-000256/`.
- Legacy inputs and the old provider symlink were moved to the gitignored backup
  `.cache/provider-config-migration-20261204-235106/` for rollback.
