@echo off
chcp 65001 >nul
setlocal
where node >nul 2>&1
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 20 或以上版本后重试。
  pause
  exit /b 1
)
set "SCRIPT_DIR=%~dp0"
if "%~1"=="" (
  node "%SCRIPT_DIR%scripts\web-mcp-launcher.mjs" --open
) else (
  node "%SCRIPT_DIR%scripts\web-mcp-launcher.mjs" --open %*
)
if errorlevel 1 (
  echo.
  echo [提示] 启动异常，请检查 Node.js (>= 20) 是否已安装。
  pause
)
