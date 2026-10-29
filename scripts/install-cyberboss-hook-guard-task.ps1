[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$TaskName = "Cyberboss Hook Guard",
  [switch]$PrintDefinition
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$HiddenLauncher = Join-Path $PSScriptRoot "cyberboss-hook-guard-hidden.vbs"
$WscriptPath = Join-Path $env:SystemRoot "System32\wscript.exe"
# Two minutes: a WeChat restart unloads the hook, and strict account mode refuses
# every outbound send until it is back. See
# .agents/notes/implemented/bug-fix/2026-10-29-wechat-hook-auto-reinject.md
$RepetitionInterval = [TimeSpan]::FromMinutes(2)
$ExecutionTimeLimit = [TimeSpan]::FromMinutes(5)
$ActionArguments = '//B //NoLogo "' + $HiddenLauncher + '"'

$definition = [ordered]@{
  version = 1
  taskName = $TaskName
  executable = $WscriptPath
  arguments = $ActionArguments
  workingDirectory = $ProjectRoot
  logonType = "InteractiveToken"
  runLevel = "Limited"
  repetitionInterval = "PT2M"
  multipleInstances = "IgnoreNew"
  executionTimeLimit = "PT5M"
}

if ($PrintDefinition) {
  $definition | ConvertTo-Json -Compress
  return
}

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
  throw "Cyberboss hook guard task installation requires Windows"
}
if (-not (Test-Path -LiteralPath $WscriptPath -PathType Leaf)) {
  throw "wscript.exe is missing at $WscriptPath"
}
if (-not (Test-Path -LiteralPath $HiddenLauncher -PathType Leaf)) {
  throw "hidden hook guard launcher is missing at $HiddenLauncher"
}

$currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
if ([string]::IsNullOrWhiteSpace($currentIdentity)) {
  throw "the current interactive Windows identity could not be resolved"
}

$action = New-ScheduledTaskAction -Execute $WscriptPath -Argument $ActionArguments -WorkingDirectory $ProjectRoot
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval $RepetitionInterval
$principal = New-ScheduledTaskPrincipal -UserId $currentIdentity -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit $ExecutionTimeLimit -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$task = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description "Hidden Cyberboss hook guardian; re-injects the WeChat hook for the pinned account when it disappears."

if ($PSCmdlet.ShouldProcess($TaskName, "register Cyberboss hook guard task")) {
  Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force | Out-Null
  Write-Output "Registered scheduled task '$TaskName'."
}
