#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/agy-cli-bridge"

echo "=== 安装 Antigravity 插件：驭码 CodePilot (agy-cli-bridge) ==="

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先安装 Node.js >= 20（建议 >= 22）。"
  exit 1
fi
echo "[OK] 检测到 Node.js: $(node -v)"

mkdir -p "$TARGET_DIR"
for item in plugin.json mcp_config.json README.md LICENSE start-web-mcp.cmd start-web-mcp.ps1 start-web-mcp.sh assets lib scripts sidecars skills rules; do
  if [ -d "$SRC_DIR/$item" ]; then
    mkdir -p "$TARGET_DIR/$item"
    cp -R "$SRC_DIR/$item/." "$TARGET_DIR/$item/"
  elif [ -e "$SRC_DIR/$item" ]; then
    cp -f "$SRC_DIR/$item" "$TARGET_DIR/$item"
  fi
done
chmod +x "$TARGET_DIR/start-web-mcp.sh" "$TARGET_DIR/scripts/web-mcp-launcher.mjs" "$TARGET_DIR/scripts/self-test.mjs" 2>/dev/null || true
echo "[OK] 插件已安装至: $TARGET_DIR"

echo ""
echo "--- 探测本机可用编程 CLI 引擎 ---"
for cli in dsh pi codex claude opencode gemini; do
  if p="$(command -v "$cli" 2>/dev/null)"; then
    printf "  [已安装] %-10s -> %s\n" "$cli" "$p"
  else
    printf "  [未安装] %-10s\n" "$cli"
  fi
done

AGY_TARGET_DIR="$TARGET_DIR" node --input-type=module -e "import { join } from 'node:path'; import { pathToFileURL } from 'node:url'; const mod = await import(pathToFileURL(join(process.env.AGY_TARGET_DIR, 'lib', 'adapters.mjs')).href); const info = mod.inspectDshConfig(); if (!info.headlessConfigured && info.syncSource) { console.log('[DSH 同步]', JSON.stringify(mod.syncDshHeadlessConfig())); } else { console.log('[DSH 检查]', JSON.stringify({ configured: info.headlessConfigured, model: info.activeModel })); }"

echo ""
echo "安装完成！重启 Antigravity 后在右侧栏打开「驭码」面板即可使用。"
