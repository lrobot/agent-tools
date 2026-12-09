#!/usr/bin/env bash
# POSIX (mac/Linux) half of the `setup-providers-link` task.
#
# There is nothing to link any more. Provider config (providers.toml,
# model_limits.toml) is package data: the extension reads it from the package
# directory Pi actually loaded, and cld reads it from the directory baked into
# its binary at build time. Instance config stays a home-dir dotfile:
# ~/.agent_instances.toml.
#
# This task used to create ~/.local/bin/providers.toml -> <repo>/providers.toml.
# That extra hop could point at a different checkout than the loaded extension,
# so it was removed. Re-running this task now cleans up a leftover link left by
# an older install instead of creating one.
set -euo pipefail

LEGACY_TOML="$HOME/.local/bin/providers.toml"
LEGACY_YAML="$HOME/.local/bin/providers.yaml"

removed_any=0
for legacy in "$LEGACY_TOML" "$LEGACY_YAML"; do
  if [ -L "$legacy" ]; then
    target="$(readlink "$legacy")"
    case "$target" in
      *pi-exts/pi-yaml-providers/providers.*)
        rm -f "$legacy"
        echo "removed obsolete link $legacy -> $target"
        removed_any=1
        ;;
      *)
        echo "warning: $legacy points outside the provider package ($target); left untouched" >&2
        ;;
    esac
  elif [ -e "$legacy" ]; then
    echo "warning: $legacy is a regular file, not a symlink; left untouched" >&2
  fi
done

if [ "$removed_any" -eq 0 ]; then
  echo "no provider-config link needed: config is read from the extension package"
fi

if [ ! -f "$HOME/.agent_instances.toml" ] && [ ! -f "$HOME/.agent_instances.yaml" ]; then
  echo "note: no ~/.agent_instances.toml yet; copy pi-exts/pi-yaml-providers/instances.example.toml and edit it" >&2
fi
