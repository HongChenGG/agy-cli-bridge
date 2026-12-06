@echo off
chcp 65001 >nul
setlocal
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
