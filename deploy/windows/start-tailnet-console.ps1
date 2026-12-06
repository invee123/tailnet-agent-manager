# Load ~/.config/tailnet-console/env and start the hub backend.
# Named-pipe LocalAPI auth is the Windows default; do not put secrets in the env file.
param(
  [string]$Node,
  [string]$EnvFile
)

$ErrorActionPreference = 'Stop'

$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$ResolvedEnvFile = if ($EnvFile) { $EnvFile } elseif ($env:TAILNET_CONSOLE_ENV_FILE) { $env:TAILNET_CONSOLE_ENV_FILE } else { Join-Path $env:USERPROFILE '.config\tailnet-console\env' }
$NodeBin = if ($Node) { $Node } elseif ($env:NODE_BIN) { $env:NODE_BIN } else { (Get-Command node -ErrorAction SilentlyContinue).Source }
$Entry = Join-Path $RepoDir 'packages\backend\dist\index.js'

if (-not $NodeBin) {
  throw 'node was not found on PATH. Set NODE_BIN to the node.exe path.'
}
if (-not (Test-Path -LiteralPath $Entry)) {
  throw "Missing $Entry. Run npm run build first."
}

function Import-TailnetEnvFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  foreach ($raw in Get-Content -LiteralPath $Path) {
    $line = $raw.Trim()
    if ($line.Length -eq 0 -or $line.StartsWith('#')) { continue }
    if ($line.StartsWith('export ')) { $line = $line.Substring(7).Trim() }
    $eq = $line.IndexOf('=')
    if ($eq -lt 1) { continue }
    $key = $line.Substring(0, $eq).Trim()
    $val = $line.Substring($eq + 1)
    if ($key -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { continue }
    if (($val.StartsWith('"') -and $val.EndsWith('"') -and $val.Length -ge 2) -or
        ($val.StartsWith("'") -and $val.EndsWith("'") -and $val.Length -ge 2)) {
      $val = $val.Substring(1, $val.Length - 2)
    }
    Set-Item -Path "Env:$key" -Value $val
  }
}

Import-TailnetEnvFile $ResolvedEnvFile
& $NodeBin $Entry
exit $LASTEXITCODE
