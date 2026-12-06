#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSPACE="${1:-$(pwd)}"

exec node "${SCRIPT_DIR}/scripts/web-mcp-launcher.mjs" --workspace "${WORKSPACE}"
