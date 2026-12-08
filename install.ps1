$ErrorActionPreference = "Stop"

$srcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$targetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\agy-cli-bridge"

Write-Host "=== 安装 Antigravity 插件：驭码 CodePilot (agy-cli-bridge) ===" -ForegroundColor Cyan

# 1. 检查 Node.js
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "[错误] 未检测到 Node.js，请先安装 Node.js >= 20（建议 >= 22）。" -ForegroundColor Red
  exit 1
}
$nodeVer = (node -v).Trim()
Write-Host "[OK] 检测到 Node.js: $nodeVer" -ForegroundColor Green

# 2. 复制插件目录到 ~/.gemini/config/plugins/agy-cli-bridge（支持热覆盖升级，不因 sidecar 运行目录占用而失败）
New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
$items = @("plugin.json", "mcp_config.json", "README.md", "LICENSE", "start-web-mcp.cmd", "start-web-mcp.ps1", "start-web-mcp.sh", "assets", "lib", "scripts", "sidecars", "skills", "rules")
foreach ($item in $items) {
  $srcPath = Join-Path $srcDir $item
  $dstPath = Join-Path $targetDir $item
  if (Test-Path $srcPath) {
    if (Test-Path $srcPath -PathType Container) {
      New-Item -ItemType Directory -Force -Path $dstPath | Out-Null
      Copy-Item -Path (Join-Path $srcPath "*") -Destination $dstPath -Recurse -Force
    } else {
      Copy-Item -Force $srcPath $dstPath
    }
  }
}
Write-Host "[OK] 插件已安装至: $targetDir" -ForegroundColor Green

# 3. 自动补齐全局快捷入口（dsh 桌面版桥接 & agy-web-mcp）并探测可用 CLI
$npmGlobalBin = Join-Path $env:APPDATA "npm"
if (Test-Path $npmGlobalBin) {
  $webCmdPath = Join-Path $npmGlobalBin "agy-web-mcp.cmd"
  "@ECHO off`r`nnode `"$targetDir\scripts\web-mcp-launcher.mjs`" --open %*`r`n" | Set-Content -Path $webCmdPath -Encoding ASCII
  if (-not (Get-Command dsh -ErrorAction SilentlyContinue)) {
    $env:AGY_TARGET_DIR = $targetDir
    $dshJson = node --input-type=module -e "import { join } from 'node:path'; import { pathToFileURL } from 'node:url'; const mod = await import(pathToFileURL(join(process.env.AGY_TARGET_DIR, 'lib', 'adapters.mjs')).href); console.log(JSON.stringify(mod.findDshDesktopInstallation()));"
    Remove-Item Env:AGY_TARGET_DIR -ErrorAction SilentlyContinue
    if ($dshJson -and $dshJson.Trim() -ne "null") {
      $dshObj = $dshJson | ConvertFrom-Json
      if ($dshObj.nodeExe -and $dshObj.binJs) {
        $dshCmdPath = Join-Path $npmGlobalBin "dsh.cmd"
        if ($dshObj.isElectronHost) {
          "@ECHO off`r`nsetlocal DisableDelayedExpansion`r`nset `"ELECTRON_RUN_AS_NODE=1`"`r`n`"$($dshObj.nodeExe)`" --expose-internals `"$($dshObj.binJs)`" %*`r`nexit /b %errorlevel%`r`n" | Set-Content -Path $dshCmdPath -Encoding ASCII
        } else {
          "@ECHO off`r`n`"$($dshObj.nodeExe)`" `"$($dshObj.binJs)`" %*`r`n" | Set-Content -Path $dshCmdPath -Encoding ASCII
        }
        Write-Host "[OK] 已自动桥接 DeepSeek Harness 桌面版 CLI -> $dshCmdPath" -ForegroundColor Green
      }
    }
  }
}

Write-Host "`n--- 探测本机可用编程 CLI 引擎 ---" -ForegroundColor Cyan
foreach ($cli in @("dsh", "pi", "codex", "claude", "opencode", "gemini")) {
  $cmd = Get-Command $cli -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) {
    Write-Host ("  [已安装] {0,-10} -> {1}" -f $cli, $cmd.Source) -ForegroundColor Green
  } else {
    Write-Host ("  [未安装] {0,-10}" -f $cli) -ForegroundColor DarkGray
  }
}

# 4. 如果本机已有 dsh desktop/web 配置，自动为 headless 同步路由（不碰密钥明文）
$env:AGY_TARGET_DIR = $targetDir
$syncOut = node --input-type=module -e "import { join } from 'node:path'; import { pathToFileURL } from 'node:url'; const mod = await import(pathToFileURL(join(process.env.AGY_TARGET_DIR, 'lib', 'adapters.mjs')).href); const info = mod.inspectDshConfig(); if (!info.headlessConfigured && info.syncSource) { console.log(JSON.stringify(mod.syncDshHeadlessConfig())); } else { console.log(JSON.stringify({ skipped: true, configured: info.headlessConfigured, model: info.activeModel })); }"
Remove-Item Env:AGY_TARGET_DIR -ErrorAction SilentlyContinue
Write-Host "`n[DSH 配置检查] $syncOut" -ForegroundColor Yellow

Write-Host "`n安装完成！" -ForegroundColor Green
Write-Host "1. 重启 Antigravity（或在设置 -> 插件 中确认启用 '驭码 CodePilot'）。"
Write-Host "2. 在右侧栏点击 '+' 打开 '驭码' 面板即可实时监控所有本地 CLI 任务与 Token 消耗。"
Write-Host "3. 如需在浏览器独立打开面板预览，可运行：node `"$targetDir\sidecars\monitor\main.mjs`" --port 3890"
