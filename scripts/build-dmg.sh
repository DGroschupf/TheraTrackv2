#!/usr/bin/env bash
# Build macOS DMG and clear electron-builder cache afterward.
#
# Usage:
#   scripts/build-dmg.sh              # pilot build, seeds keys from backend/.env
#   scripts/build-dmg.sh --plain      # plain build, no keys baked in
#   scripts/build-dmg.sh /path/to/env.file  # pilot build, seeds keys from this file instead
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CACHE_DIR="$HOME/Library/Caches/electron-builder"
DEFAULT_ENV_FILE="$REPO_ROOT/backend/.env"

if [ "${1:-}" = "--plain" ]; then
  PILOT_ENV_FILE=""
else
  PILOT_ENV_FILE="${1:-$DEFAULT_ENV_FILE}"
fi

cd "$REPO_ROOT/electron"

if [ -n "$PILOT_ENV_FILE" ]; then
  if [ ! -f "$PILOT_ENV_FILE" ]; then
    echo "PILOT_ENV_FILE not found: $PILOT_ENV_FILE" >&2
    exit 1
  fi
  echo "==> Building DMG (PILOT build — keys from $PILOT_ENV_FILE will be baked in)"
  PILOT_ENV_FILE="$PILOT_ENV_FILE" npm run build:mac
else
  echo "==> Building DMG (plain build, no keys baked in)"
  npm run build:mac
fi

echo "==> Deleting electron-builder cache: $CACHE_DIR"
rm -rf "$CACHE_DIR"

echo "==> Done. DMG in dist-electron/"
