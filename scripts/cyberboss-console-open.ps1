<#
  Opens the Cyberboss service console in a visible cmd window that does not
  belong to the caller's process tree.

  Why the Task Scheduler: every process an agent session spawns lives in that
  session's job object, and closing the session reaps the whole tree - measured
  2026-10-14 on the old stack and again 2026-10-27 on this one. A one-shot
  interactive task is created and started by the Task Scheduler service instead,
  so the console survives the agent session and still lands on the operator's
  desktop (the interactive principal is what makes the window visible).

  The task is left registered ("Ready" after the window closes) so the same
  entry point can be re-run; -Remove deletes it.
#>
param(
  [string]$TaskName = "Cyberboss Service Console",
  [switch]$Remove,
  [int]$WaitSeconds = 20
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$consoleCmd = Join-Path $PSScriptRoot "cyberboss-console.cmd"
$stateDir = Join-Path $env:USERPROFILE ".cyberboss"
$logDir = Join-Path $stateDir "logs"
$pidFile = Join-Path $logDir "shared-wechat.pid"

if ($Remove) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    if ($existing.State -eq "Running") {
      throw "The console task '$TaskName' is running; close its window before removing the task."
    }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed the scheduled task '$TaskName'."
  } else {
    Write-Host "No scheduled task named '$TaskName'."
  }
  exit 0
}

if (-not (Test-Path $consoleCmd)) {
  throw "Console entry point is missing: $consoleCmd"
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing -and $existing.State -eq "Running") {
  Write-Host "The Cyberboss service console is already open (task '$TaskName' is running)."
  Write-Host "Close that window first if you want a fresh console: closing it stops the bot that window started."
  Write-Host "If the window already says the service exited, closing it is safe - the bot was restarted elsewhere (e.g. by the watchdog)."
  exit 0
}

$action = New-ScheduledTaskAction -Execute "$env:ComSpec" -Argument ('/c "' + $consoleCmd + '"')
$principal = New-ScheduledTaskPrincipal -UserId ("$env:USERDOMAIN\$env:USERNAME") -LogonType Interactive -RunLevel Limited
$settingsArgs = @{
  AllowStartIfOnBatteries = $true
  DontStopIfGoingOnBatteries = $true
  ExecutionTimeLimit = [TimeSpan]::Zero
  MultipleInstances = "IgnoreNew"
}
$settings = New-ScheduledTaskSettingsSet @settingsArgs
$registerArgs = @{
  TaskName = $TaskName
  Description = "Visible Cyberboss service console (owned by the Task Scheduler, not by an agent session)."
  Action = $action
  Principal = $principal
  Settings = $settings
  Force = $true
}
Register-ScheduledTask @registerArgs | Out-Null

$startedAt = Get-Date
Start-ScheduledTask -TaskName $TaskName

$deadline = $startedAt.AddSeconds([Math]::Max(1, $WaitSeconds))
$task = $null
do {
  Start-Sleep -Milliseconds 400
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
} while ((-not $task -or $task.State -ne "Running") -and (Get-Date) -lt $deadline)

if (-not $task -or $task.State -ne "Running") {
  throw "The console task '$TaskName' did not start within $WaitSeconds seconds. Run it from Task Scheduler to see the failure."
}

$consoleLog = $null
$logDeadline = (Get-Date).AddSeconds(5)
do {
  $consoleLog = Get-ChildItem $logDir -Filter "cyberboss-console.*.log" -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -ge $startedAt.AddSeconds(-2) } |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1
  if (-not $consoleLog) {
    Start-Sleep -Milliseconds 250
  }
} while (-not $consoleLog -and (Get-Date) -lt $logDeadline)

Write-Host "Opened the Cyberboss service console."
Write-Host "  task     : $TaskName (running, interactive session)"
Write-Host "  window   : cmd.exe -> scripts\cyberboss-console.cmd"
if ($consoleLog) {
  Write-Host "  log      : $($consoleLog.FullName)"
} else {
  Write-Host "  log      : (pending)"
}
if (Test-Path $pidFile) {
  Write-Host "  bot PID  : $((Get-Content $pidFile -Raw).Trim()) (recorded by the shared launcher)"
}
Write-Host "Close that window to stop the service; Ctrl+C stops it gracefully."
Write-Host "Repository root: $root"
exit 0
