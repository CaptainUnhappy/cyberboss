[CmdletBinding()]
param(
  # Status: print one JSON object, no writes. Once: log only when the verdict changes.
  [ValidateSet("Status", "Once")]
  [string]$Mode = "Once",
  [string]$InvokedBy = "manual"
)

$ErrorActionPreference = "Stop"

# Environment guard for the 2026-11-30 maintenance window: another session moved
# C:\Users\<user>\.cyberboss to D: behind a junction and temporarily disabled the
# scheduled tasks. A dead bridge and a deliberately stopped stack look identical
# from the outside, so this check records the *environment* facts instead of
# guessing from process state alone.
# See .agents/notes/implemented/process/2026-11-30-cyberboss-env-self-check.md

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$StateDir = Join-Path $HOME ".cyberboss"
$LogDir = Join-Path $StateDir "logs"
$OwnLog = Join-Path $LogDir "cyberboss-env-check.log"
$WatchdogLog = Join-Path $StateDir "cyberboss-watchdog.log"
$BridgePidFile = Join-Path $LogDir "shared-wechat.pid"
$StateFile = Join-Path $StateDir "cyberboss-env-check.json"
$ExpectedTaskNames = @(
  "Cyberboss Heartbeat Watchdog",
  "Cyberboss Hook Guard",
  "Cyberboss Service Console"
)

function Write-EnvCheckLog {
  param([string]$Message, [string]$LogFile = $OwnLog)
  try {
    $dir = Split-Path -Parent $LogFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    if ((Test-Path -LiteralPath $LogFile) -and (Get-Item -LiteralPath $LogFile).Length -gt 1MB) {
      Move-Item -LiteralPath $LogFile -Destination "$LogFile.1" -Force
    }
    Add-Content -LiteralPath $LogFile -Value "[$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))] $Message" -Encoding UTF8
  } catch { }
}

function Get-StateDirCheck {
  $item = Get-Item -LiteralPath $StateDir -Force -ErrorAction SilentlyContinue
  if (-not $item) {
    return [ordered]@{ ok = $false; exists = $false; junction = $false; target = ""; detail = "state dir is missing" }
  }
  $isJunction = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
  $target = if ($isJunction) { [string](@($item.Target)[0]) } else { "" }
  $offSystemDrive = $isJunction -and $target -and -not ($target.ToUpperInvariant().StartsWith("C:"))
  $detail = if (-not $isJunction) {
    "state dir is a plain directory (still on C:?)"
  } elseif (-not $offSystemDrive) {
    "junction points back to the system drive: $target"
  } else {
    "junction -> $target"
  }
  return [ordered]@{
    ok = [bool]$offSystemDrive
    exists = $true
    junction = $isJunction
    target = $target
    detail = $detail
  }
}

function Get-ScheduledTaskChecks {
  $rows = @()
  foreach ($name in $ExpectedTaskNames) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    $state = if ($task) { [string]$task.State } else { "missing" }
    $rows += [pscustomobject][ordered]@{
      name = $name
      exists = [bool]$task
      state = $state
      ok = [bool]($task -and $state -ne "Disabled")
    }
  }
  return $rows
}

function Get-BridgeCheck {
  $pidValue = 0
  if (Test-Path -LiteralPath $BridgePidFile) {
    $raw = ([string](Get-Content -LiteralPath $BridgePidFile -Raw -ErrorAction SilentlyContinue)).Trim()
    [void][int]::TryParse($raw, [ref]$pidValue)
  }
  $process = if ($pidValue -gt 0) {
    Get-CimInstance Win32_Process -Filter "ProcessId=$pidValue" -ErrorAction SilentlyContinue
  } else { $null }
  $commandOk = [bool]($process -and [string]$process.CommandLine -match "bin[\\/]cyberboss\.js\s+start")
  return [pscustomobject][ordered]@{
    pid = $pidValue
    alive = [bool]$process
    commandOk = $commandOk
    ok = [bool]$process -and $commandOk
  }
}

$stateDirCheck = Get-StateDirCheck
$taskChecks = @(Get-ScheduledTaskChecks)
$bridgeCheck = Get-BridgeCheck
$healthy = [bool]$stateDirCheck.ok -and -not ($taskChecks | Where-Object { -not $_.ok }) -and [bool]$bridgeCheck.ok

$result = [pscustomobject][ordered]@{
  checkedAt = (Get-Date).ToUniversalTime().ToString("o")
  invokedBy = $InvokedBy
  healthy = $healthy
  stateDir = $stateDirCheck
  tasks = $taskChecks
  bridge = $bridgeCheck
}

if ($Mode -eq "Status") {
  $result | ConvertTo-Json -Depth 6
  if ($healthy) { exit 0 }
  exit 1
}

# Once: speak only when the verdict flips, so a 15-minute cadence does not flood
# the watchdog log with "everything is fine" lines.
$previous = $null
if (Test-Path -LiteralPath $StateFile) {
  try { $previous = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json } catch { $previous = $null }
}
$previousHealthy = if ($null -ne $previous) { [bool]$previous.healthy } else { $null }

$failedParts = @()
if (-not $stateDirCheck.ok) { $failedParts += "state=" + $stateDirCheck.detail }
foreach ($task in $taskChecks) { if (-not $task.ok) { $failedParts += "task=" + $task.name + "(" + $task.state + ")" } }
if (-not $bridgeCheck.ok) { $failedParts += "bridge=pid " + $bridgeCheck.pid + " alive=" + $bridgeCheck.alive + " commandOk=" + $bridgeCheck.commandOk }
$reason = if ($failedParts.Count) { $failedParts -join "; " } else { "ok" }

if (-not $healthy -and $previousHealthy -ne $false) {
  Write-EnvCheckLog -Message "env check FAILED invokedBy=$InvokedBy $reason"
  Write-EnvCheckLog -LogFile $WatchdogLog -Message "env check FAILED $reason"
} elseif ($healthy -and $previousHealthy -eq $false) {
  Write-EnvCheckLog -Message "env check recovered invokedBy=$InvokedBy"
  Write-EnvCheckLog -LogFile $WatchdogLog -Message "env check recovered"
}

$snapshot = [pscustomobject][ordered]@{
  checkedAt = $result.checkedAt
  healthy = $healthy
  reason = $reason
  stateTarget = $stateDirCheck.target
  bridgePid = $bridgeCheck.pid
}
try { $snapshot | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $StateFile -Encoding UTF8 } catch { }

Write-Output "env-check healthy=$healthy $reason"
if ($healthy) { exit 0 }
exit 1
