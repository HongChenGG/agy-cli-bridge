$ErrorActionPreference = "Stop"

$srcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$targetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\agy-cli-bridge"

Write-Host "=== 安装 Antigravity 插件：驭码 CodePilot (agy-cli-bridge) ===" -ForegroundColor Cyan

# 1. 检查 Node.js 并定位 Node >= 20 运行时（兼容 nvm use 10/14 等老项目环境）
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "[错误] 未检测到 Node.js，请先安装 Node.js >= 20（建议 >= 22）。" -ForegroundColor Red
  exit 1
}
$nodeVer = (node -v).Trim()
$bootstrapSrc = Join-Path $srcDir "scripts\node-bootstrap.cjs"
$modernNode = (& node $bootstrapSrc --find-node 2>$null | Select-Object -First 1)
if (-not $modernNode) {
  Write-Host "[错误] 当前 Node.js 为 $nodeVer，且未找到 >= 20 的可用运行时（NVM / fnm / Volta / DSH）。" -ForegroundColor Red
  exit 1
}
$modernNode = $modernNode.Trim()
if ($nodeVer -match '^v?(\d+)\.' -and [int]$Matches[1] -lt 20) {
  Write-Host "[OK] 全局 Node 为 $nodeVer（老项目环境），已自动关联高版本运行时: $modernNode" -ForegroundColor Green
} else {
  Write-Host "[OK] 检测到 Node.js: $nodeVer" -ForegroundColor Green
}

# 2. 复制插件目录到 ~/.gemini/config/plugins/agy-cli-bridge（支持同目录就地重装与热覆盖升级）
$normSrc = [System.IO.Path]::GetFullPath($srcDir).TrimEnd('\', '/')
$normDst = [System.IO.Path]::GetFullPath($targetDir).TrimEnd('\', '/')
if ($normSrc -ieq $normDst) {
  Write-Host "[OK] 源码已在目标插件目录内，跳过文件复制: $targetDir" -ForegroundColor Green
} else {
  New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
  $items = @("plugin.json", "mcp_config.json", "README.md", "README_EN.md", "LICENSE", "start-web-mcp.cmd", "start-web-mcp.ps1", "start-web-mcp.sh", "assets", "lib", "scripts", "sidecars", "skills", "rules")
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
}

$bootstrapDst = Join-Path $targetDir "scripts\node-bootstrap.cjs"
$cliDst = Join-Path $targetDir "scripts\cli-bridge-cli.mjs"

function Format-CmdPath([string]$p) {
  if ([string]::IsNullOrWhiteSpace($p)) { return $p }
  $normalized = $p.Replace('/', '\')
  $mappings = @(
    @{ EnvVal = $env:APPDATA;      Token = "%APPDATA%" },
    @{ EnvVal = $env:LOCALAPPDATA; Token = "%LOCALAPPDATA%" },
    @{ EnvVal = $env:USERPROFILE;  Token = "%USERPROFILE%" }
  )
  foreach ($m in $mappings) {
    $prefix = [string]$m.EnvVal
    if ([string]::IsNullOrWhiteSpace($prefix)) { continue }
    $prefix = $prefix.Replace('/', '\').TrimEnd('\')
    if ($normalized.Equals($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $m.Token
    }
    if ($normalized.StartsWith("$prefix\", [System.StringComparison]::OrdinalIgnoreCase)) {
      return $m.Token + $normalized.Substring($prefix.Length)
    }
  }
  return $normalized
}

function Write-CmdShimUtf8NoBom([string]$cmdPath, [string]$cmdContent) {
  [System.IO.File]::WriteAllText($cmdPath, $cmdContent, (New-Object System.Text.UTF8Encoding($false)))
}

# 3. 自动补齐全局快捷入口（dsh 桌面版桥接 & agy-web-mcp）并探测可用 CLI
$npmGlobalBin = Join-Path $env:APPDATA "npm"
if (Test-Path $npmGlobalBin) {
  $webCmdPath = Join-Path $npmGlobalBin "agy-web-mcp.cmd"
  $cmdBootstrap = Format-CmdPath $bootstrapDst
  $cmdWebLauncher = Format-CmdPath (Join-Path $targetDir "scripts\web-mcp-launcher.mjs")
  $webCmdContent = "@ECHO off`r`nchcp 65001 >nul`r`nnode `"$cmdBootstrap`" `"$cmdWebLauncher`" --open %*`r`n"
  Write-CmdShimUtf8NoBom $webCmdPath $webCmdContent

  $dshCmdCandidate = Join-Path $npmGlobalBin "dsh.cmd"
  $existingDsh = Get-Command dsh -ErrorAction SilentlyContinue | Select-Object -First 1
  $shouldBridgeDsh = (-not $existingDsh)
  if (-not $shouldBridgeDsh -and $existingDsh.Source -ieq $dshCmdCandidate) {
    $rawExistingDsh = Get-Content -Raw -Path $dshCmdCandidate -ErrorAction SilentlyContinue
    if ($rawExistingDsh -match '\?|\.dsh[\\/]dsh-runtimes') {
      $shouldBridgeDsh = $true
    }
  }
  if ($shouldBridgeDsh) {
    $dshJson = & node $bootstrapDst $cliDst dsh-desktop
    if ($dshJson -and $dshJson.Trim() -ne "null") {
      $dshObj = $dshJson | ConvertFrom-Json
      if ($dshObj.nodeExe -and $dshObj.binJs) {
        $cmdDshNode = Format-CmdPath ([string]$dshObj.nodeExe)
        $cmdDshBin = Format-CmdPath ([string]$dshObj.binJs)
        if ($dshObj.isElectronHost) {
          $dshCmdContent = "@ECHO off`r`nchcp 65001 >nul`r`nsetlocal DisableDelayedExpansion`r`nset `"ELECTRON_RUN_AS_NODE=1`"`r`n`"$cmdDshNode`" --expose-internals `"$cmdDshBin`" %*`r`nexit /b %errorlevel%`r`n"
        } else {
          $dshCmdContent = "@ECHO off`r`nchcp 65001 >nul`r`n`"$cmdDshNode`" `"$cmdDshBin`" %*`r`n"
        }
        Write-CmdShimUtf8NoBom $dshCmdCandidate $dshCmdContent
        Write-Host "[OK] 已自动桥接 DeepSeek Harness 桌面版 CLI -> $dshCmdCandidate" -ForegroundColor Green
      }
    }
  }
}

Write-Host "`n--- 探测本机可用编程 CLI 引擎 ---" -ForegroundColor Cyan
foreach ($cli in @("dsh", "pi", "codex", "claude", "opencode", "gemini", "kimi", "qwen", "codebuddy", "mcode", "hermes", "grok")) {
  $cmd = Get-Command $cli -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) {
    Write-Host ("  [已安装] {0,-10} -> {1}" -f $cli, $cmd.Source) -ForegroundColor Green
  } else {
    Write-Host ("  [未安装] {0,-10}" -f $cli) -ForegroundColor DarkGray
  }
}

# 4. 如果本机已有 dsh desktop/web 配置，自动为 headless 同步路由（不碰密钥明文）
$syncOut = & node $bootstrapDst $cliDst install-sync
Write-Host "`n[DSH 配置检查] $syncOut" -ForegroundColor Yellow

# 5. 若独立控制台 (:3890) 正在运行旧版本且无活跃任务/网页桥，自动热切换到新版
try {
  $prevInstallDir = $env:AGY_INSTALL_TARGET_DIR
  $prevConEnc = [Console]::OutputEncoding
  $prevOutEnc = $OutputEncoding
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $OutputEncoding = [Console]::OutputEncoding
  $env:AGY_INSTALL_TARGET_DIR = $targetDir
  $recycleJs = @'
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.AGY_INSTALL_TARGET_DIR;
const { resolveDataDir } = await import(pathToFileURL(join(root, 'lib', 'store.mjs')).href);
const { ensureStandaloneDashboardUrl, isMonitorHealthCurrent, probeMonitorHealth } = await import(pathToFileURL(join(root, 'scripts', 'cli-bridge-mcp.mjs')).href);
const port = Number(process.env.AGY_CLI_BRIDGE_PORT || 3890) || 3890;
const h = await probeMonitorHealth(port);
if (!h.ok) process.exit(0);
if (isMonitorHealthCurrent(h)) {
  console.log('[独立控制台] http://127.0.0.1:' + port + '/ 已是最新 v' + h.version);
  process.exit(0);
}
await ensureStandaloneDashboardUrl(resolveDataDir(), { autoSpawn: true, startWebMcp: false, openBrowser: false, issueTicket: false });
const after = await probeMonitorHealth(port);
if (isMonitorHealthCurrent(after)) {
  console.log('[独立控制台] 已热重启至最新 v' + after.version + ' -> http://127.0.0.1:' + port + '/');
} else {
  console.log('[独立控制台] 检测到活动任务或网页桥代理仍在运行，暂跳过重启；空闲后重开面板将自动升级');
}
'@
  $recycleOut = $recycleJs | & $modernNode --input-type=module - 2>$null
  if ($recycleOut) {
    Write-Host ($recycleOut -join "`n") -ForegroundColor Cyan
  }
} catch {} finally {
  $env:AGY_INSTALL_TARGET_DIR = $prevInstallDir
  if ($prevConEnc) { [Console]::OutputEncoding = $prevConEnc }
  if ($prevOutEnc) { $OutputEncoding = $prevOutEnc }
}

Write-Host "`n安装完成！" -ForegroundColor Green
Write-Host "1. 重启 Antigravity（或在设置 -> 插件 中确认启用 '驭码 CodePilot'）。"
if ($nodeVer -match '^v?(\d+)\.' -and [int]$Matches[1] -lt 20) {
  Write-Host "2. 平时老项目可继续保留 nvm $nodeVer，插件会自动通过 node-bootstrap.cjs 热切至 $modernNode。"
} else {
  Write-Host "2. 运行时已就绪 ($nodeVer)，支持 Node 20+ 原生直跑及 nvm 多版本无缝共存。"
}
Write-Host "3. 在右侧栏点击 '+' 打开 '驭码' 面板即可实时监控所有本地 CLI 任务与 Token 消耗。"
Write-Host "4. 如需在浏览器独立打开面板预览，可运行：node `"$bootstrapDst`" `"$targetDir\sidecars\monitor\main.mjs`" --port 3890"
