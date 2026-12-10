#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BOOTSTRAP="${SCRIPT_DIR}/scripts/node-bootstrap.cjs"
LAUNCHER="${SCRIPT_DIR}/scripts/web-mcp-launcher.mjs"

if [ "$#" -eq 0 ]; then
  exec node "$BOOTSTRAP" "$LAUNCHER" --workspace "$(pwd)"
else
  exec node "$BOOTSTRAP" "$LAUNCHER" "$@"
fi
