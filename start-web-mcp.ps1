param(
  [Parameter(Position = 0)]
  [string[]]$Workspace = @(),
  [switch]$Open
)

$ErrorActionPreference = "Stop"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$launcher = Join-Path $scriptDir "scripts\web-mcp-launcher.mjs"

$argsList = @($launcher)
if ($Open) { $argsList += "--open" }
if ($Workspace.Count -gt 0) {
  foreach ($w in $Workspace) {
    if ($w) { $argsList += @("--workspace", $w) }
  }
} else {
  $argsList += @("--workspace", (Get-Location).Path)
}

& node @argsList
