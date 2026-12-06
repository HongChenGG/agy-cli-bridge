param(
  [Parameter(Position = 0)]
  [string]$Workspace = ""
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$launcher = Join-Path $scriptDir "scripts\web-mcp-launcher.mjs"

if (-not $Workspace) {
  $Workspace = (Get-Location).Path
}

node $launcher --workspace $Workspace
