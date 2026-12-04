#!/usr/bin/env bash
# POSIX (mac/Linux) half of the `setup-providers-link` task. Creates the
# per-machine symlink that lets the cld binary and the yaml-providers pi
# extension find providers.yaml without any machine-specific absolute path
# in the code:
#
#   ~/.local/bin/providers.yaml -> <this repo>/pi-exts/pi-yaml-providers/providers.yaml
#
# The repo may be cloned anywhere on each machine; ~/.local/bin (i.e.
# %USERPROFILE%\.local\bin on Windows) is the one stable location every
# machine already has on PATH. Override with AGENT_PROVIDERS_CONFIG (generic)
# or AGENT_PROVIDERS_YAML (legacy) instead of/in addition to this link.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG_DIR="$REPO_ROOT/pi-exts/pi-yaml-providers"
TOML_SRC="$CONFIG_DIR/providers.toml"
YAML_SRC="$CONFIG_DIR/providers.yaml"
if [ -f "$TOML_SRC" ] && [ -f "$YAML_SRC" ]; then
  echo "ERROR: both $TOML_SRC and $YAML_SRC exist; select one explicitly with AGENT_PROVIDERS_CONFIG." >&2
  exit 1
fi
if [ -f "$TOML_SRC" ]; then
  SRC="$TOML_SRC"
  DEST="$HOME/.local/bin/providers.toml"
  OTHER_DEST="$HOME/.local/bin/providers.yaml"
else
  SRC="$YAML_SRC"
  DEST="$HOME/.local/bin/providers.yaml"
  OTHER_DEST="$HOME/.local/bin/providers.toml"
fi

if [ -e "$OTHER_DEST" ] || [ -L "$OTHER_DEST" ]; then
  echo "ERROR: $OTHER_DEST would make YAML/TOML discovery ambiguous." >&2
  echo "Move it aside before linking $DEST, or set AGENT_PROVIDERS_CONFIG explicitly." >&2
  exit 1
fi

mkdir -p "$HOME/.local/bin"
if [ ! -e "$DEST" ]; then
  ln -s "$SRC" "$DEST"
  echo "linked $DEST -> $SRC"
elif [ -L "$DEST" ] && [ "$(readlink "$DEST")" = "$SRC" ]; then
  echo "$DEST already linked"
else
  echo "ERROR: $DEST exists and is not the expected symlink to $SRC" >&2
  echo "Remove it or set AGENT_PROVIDERS_CONFIG to override." >&2
  exit 1
fi
