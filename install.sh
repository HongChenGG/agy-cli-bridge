#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TARGET_DIR="${HOME}/.gemini/config/plugins/agy-cli-bridge"

echo "=== 安装 Antigravity 插件：驭码 CodePilot (agy-cli-bridge) ==="

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先安装 Node.js >= 20（建议 >= 22）。"
  exit 1
fi
NODE_VER="$(node -v)"
MODERN_NODE="$(node "$SRC_DIR/scripts/node-bootstrap.cjs" --find-node 2>/dev/null || true)"
if [ -z "$MODERN_NODE" ]; then
  echo "[错误] 当前 Node.js 为 $NODE_VER，且未找到 >= 20 的可用运行时（NVM / fnm / Volta / PATH）。"
  exit 1
fi
echo "[OK] 检测到 Node.js: $NODE_VER（插件运行时: $MODERN_NODE）"

mkdir -p "$TARGET_DIR"
TARGET_REAL="$(cd "$TARGET_DIR" && pwd -P)"
if [ "$SRC_DIR" = "$TARGET_REAL" ]; then
  echo "[OK] 源码已在目标插件目录内，跳过文件复制: $TARGET_DIR"
else
  for item in plugin.json mcp_config.json README.md README_EN.md LICENSE start-web-mcp.cmd start-web-mcp.ps1 start-web-mcp.sh assets lib scripts sidecars skills rules; do
    if [ -d "$SRC_DIR/$item" ]; then
      mkdir -p "$TARGET_DIR/$item"
      cp -R "$SRC_DIR/$item/." "$TARGET_DIR/$item/"
    elif [ -e "$SRC_DIR/$item" ]; then
      cp -f "$SRC_DIR/$item" "$TARGET_DIR/$item"
    fi
  done
  echo "[OK] 插件已安装至: $TARGET_DIR"
fi

chmod +x "$TARGET_DIR/start-web-mcp.sh" "$TARGET_DIR/scripts/node-bootstrap.cjs" "$TARGET_DIR/scripts/cli-bridge-cli.mjs" "$TARGET_DIR/scripts/web-mcp-launcher.mjs" "$TARGET_DIR/scripts/self-test.mjs" 2>/dev/null || true

echo ""
echo "--- 探测本机可用编程 CLI 引擎 ---"
for cli in dsh pi codex claude opencode gemini kimi qwen codebuddy mcode hermes grok; do
  if p="$(command -v "$cli" 2>/dev/null)"; then
    printf "  [已安装] %-10s -> %s\n" "$cli" "$p"
  else
    printf "  [未安装] %-10s\n" "$cli"
  fi
done

SYNC_OUT="$(node "$TARGET_DIR/scripts/node-bootstrap.cjs" "$TARGET_DIR/scripts/cli-bridge-cli.mjs" install-sync)"
echo ""
echo "[DSH 配置检查] $SYNC_OUT"

echo ""
echo "安装完成！重启 Antigravity 后在右侧栏打开「驭码」面板即可使用。"
