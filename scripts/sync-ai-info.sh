#!/usr/bin/env bash
# POSIX (mac/Linux) half of the `sync-ai-info` task; sync-ai-info.ps1 beside
# this file is the Windows half.
#
# Provider type definitions are shared reference data, not this repo's source,
# so they live in their own repo (lrobot/ai-info) and are fetched into the user
# cache rather than vendored. The extension reads them from
# ${XDG_CACHE_HOME:-~/.cache}/ai-info/provider-types.toml and falls back to the
# bundled types.toml when that file is absent, so a failed sync never blocks Pi.
#
# Offline by design: if the network is down the existing checkout is left
# untouched and the command exits 0 with a note. An explicit AGENT_PROVIDER_TYPES
# override bypasses this cache entirely.
set -euo pipefail

REPO_URL="${AI_INFO_REPO:-https://github.com/lrobot/ai-info.git}"
CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}"
DEST="$CACHE_ROOT/ai-info"
FILE="$DEST/provider-types.toml"

if [ -n "${AGENT_PROVIDER_TYPES:-}" ]; then
  echo "AGENT_PROVIDER_TYPES is set ($AGENT_PROVIDER_TYPES); skipping ai-info sync"
  exit 0
fi

mkdir -p "$CACHE_ROOT"

if [ -d "$DEST/.git" ]; then
  if git -C "$DEST" pull --ff-only --quiet 2>/dev/null; then
    echo "updated $DEST"
  else
    echo "warning: could not update $DEST (offline or diverged); keeping existing copy" >&2
  fi
elif [ -e "$DEST" ]; then
  echo "warning: $DEST exists but is not a git checkout; leaving it untouched" >&2
  exit 0
elif git clone --quiet --depth 1 "$REPO_URL" "$DEST" 2>/dev/null; then
  echo "cloned $REPO_URL -> $DEST"
else
  echo "warning: could not clone $REPO_URL; the bundled types.toml will be used" >&2
  exit 0
fi

if [ -f "$FILE" ]; then
  echo "provider types: $FILE"
else
  echo "warning: $FILE missing after sync; bundled copy will be used" >&2
fi
