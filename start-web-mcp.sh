#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ "$#" -eq 0 ]; then
  exec node "${SCRIPT_DIR}/scripts/web-mcp-launcher.mjs" --workspace "$(pwd)"
else
  exec node "${SCRIPT_DIR}/scripts/web-mcp-launcher.mjs" "$@"
fi
