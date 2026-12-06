# Register a per-user logon task that starts the hub, analogous to the macOS LaunchAgent.
# The task runs as the current user so it can read that user's files and connect to the
# Tailscale LocalAPI named pipe. It starts at logon, not before sign-in.
param(
  [switch]$DryRun,
  [string]$Node,
  [string]$EnvFile
)

$ErrorActionPreference = 'Stop'
$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$StartScript = Join-Path $PSScriptRoot 'start-tailnet-console.ps1'
if (-not $EnvFile) {
  $EnvFile = Join-Path $env:USERPROFILE '.config\tailnet-console\env'
}
if (-not $Node) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { throw 'node was not found on PATH. Pass -Node C:\path\to\node.exe' }
  $Node = $nodeCmd.Source
}

$TaskName = 'TailnetConsoleHub'
$Arg = "-NoProfile -ExecutionPolicy Bypass -File `"$StartScript`" -Node `"$Node`" -EnvFile `"$EnvFile`""
Write-Host "Task: $TaskName"
Write-Host "Action: powershell.exe $Arg"
Write-Host "Env file: $EnvFile"
Write-Host "Repo: $RepoDir"

if ($DryRun) { exit 0 }

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $EnvFile) | Out-Null
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $Arg -WorkingDirectory $RepoDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "Registered $TaskName. Start it now with: Start-ScheduledTask -TaskName $TaskName"
