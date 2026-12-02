[CmdletBinding()]
param(
  # Once   : probe, repair when needed (this is what the heartbeat watchdog calls)
  # Status : probe only, print one JSON object, never touch the client
  # Repair : operator override; ignore the cooldown and the hourly budget
  [ValidateSet("Once", "Status", "Repair")]
  [string]$Mode = "Once",
  [string]$InvokedBy = "manual"
)

$ErrorActionPreference = "Stop"

# The injected hook lives inside the WeChat client process (2026-10-29). Restarting
# WeChat unloads it while every Cyberboss process keeps running, so this guard owns
# exactly one job: notice that 19088 no longer answers as the pinned account and put
# the hook back. See .agents/notes/implemented/bug-fix/2026-10-29-wechat-hook-auto-reinject.md

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ProjectEnvFile = Join-Path $ProjectRoot ".env"
$UserEnvFile = Join-Path (Join-Path $HOME ".cyberboss") ".env"

function Repair-DuplicateEnvironmentKeys {
  # Start-Process copies the process environment and Windows PowerShell 5.1 throws
  # when two keys differ only by case (measured 2026-09-28 on NO_PROXY/no_proxy).
  # This guard starts the injector, so it needs the same repair as the service script.
  $environment = [Environment]::GetEnvironmentVariables("Process")
  $groups = @($environment.Keys |
    Group-Object { ([string]$_).ToLowerInvariant() } |
    Where-Object { $_.Count -gt 1 })
  foreach ($group in $groups) {
    $keys = @($group.Group | ForEach-Object { [string]$_ })
    $value = ""
    foreach ($key in $keys) {
      $candidate = [string]$environment[$key]
      if (-not [string]::IsNullOrWhiteSpace($candidate)) {
        $value = $candidate
        break
      }
    }
    foreach ($key in $keys) {
      [Environment]::SetEnvironmentVariable($key, $null, "Process")
    }
    $keep = if ($group.Name -eq "path") { "Path" } else { $keys[0] }
    [Environment]::SetEnvironmentVariable($keep, $value, "Process")
  }
}

function Get-EnvValue {
  param(
    [Parameter(Mandatory = $true)][string]$Name,
    [string]$EnvFile = "",
    [string]$UserEnvFile = ""
  )

  $processValue = [Environment]::GetEnvironmentVariable($Name, "Process")
  if (-not [string]::IsNullOrWhiteSpace($processValue)) {
    return $processValue.Trim()
  }
  foreach ($file in @($EnvFile, $UserEnvFile)) {
    if ([string]::IsNullOrWhiteSpace($file) -or -not (Test-Path -LiteralPath $file)) {
      continue
    }
    foreach ($line in Get-Content -LiteralPath $file) {
      if ($line -match "^\s*$([regex]::Escape($Name))\s*=\s*(.*)\s*$") {
        return $Matches[1].Trim().Trim('"').Trim("'")
      }
    }
  }
  return ""
}
function Get-HookGuardConfig {
  param(
    [string]$EnvFile = $ProjectEnvFile,
    [string]$UserEnvFile = $UserEnvFile,
    [string]$Root = $ProjectRoot
  )

  $stateDir = Get-EnvValue -Name "CYBERBOSS_STATE_DIR" -EnvFile $EnvFile -UserEnvFile $UserEnvFile
  if ([string]::IsNullOrWhiteSpace($stateDir)) {
    $stateDir = Join-Path $HOME ".cyberboss"
  }
  $logDir = Join-Path $stateDir "logs"

  $pin = Get-EnvValue -Name "CYBERBOSS_WECHAT_BRIDGE_SELF_WXID" -EnvFile $EnvFile -UserEnvFile $UserEnvFile
  if ([string]::IsNullOrWhiteSpace($pin)) {
    $pin = Get-EnvValue -Name "CYBERBOSS_WECHAT_DB_WXID" -EnvFile $EnvFile -UserEnvFile $UserEnvFile
  }
  $denyRaw = Get-EnvValue -Name "CYBERBOSS_WECHAT_BRIDGE_DENY_WXIDS" -EnvFile $EnvFile -UserEnvFile $UserEnvFile
  $deny = @()
  if (-not [string]::IsNullOrWhiteSpace($denyRaw)) {
    $deny = @($denyRaw -split "[,;]" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  }

  $backend = Get-EnvValue -Name "CYBERBOSS_WECHAT_SEND_BACKEND" -EnvFile $EnvFile -UserEnvFile $UserEnvFile
  if ([string]::IsNullOrWhiteSpace($backend)) {
    $backend = "bridge"
  }

  $bridgeRoot = Get-EnvValue -Name "CYBERBOSS_WECHAT_BRIDGE_ROOT" -EnvFile $EnvFile -UserEnvFile $UserEnvFile
  if ([string]::IsNullOrWhiteSpace($bridgeRoot)) {
    $bridgeRoot = Join-Path $Root "tools\jqr\wx_hook_bridge"
  }

  $probeUrl = Get-EnvValue -Name "CYBERBOSS_WECHAT_BRIDGE_PROBE_URL" -EnvFile $EnvFile -UserEnvFile $UserEnvFile
  if ([string]::IsNullOrWhiteSpace($probeUrl)) {
    $probeUrl = "http://127.0.0.1:19088/api/userInfo"
  }

  $python = ""
  foreach ($candidate in @("python", "py")) {
    $command = Get-Command $candidate -ErrorAction SilentlyContinue
    if ($command -and -not [string]::IsNullOrWhiteSpace([string]$command.Source)) {
      $python = [string]$command.Source
      break
    }
  }

  $cooldownText = Get-EnvValue -Name "CYBERBOSS_HOOK_GUARD_COOLDOWN_SECONDS" -EnvFile $EnvFile -UserEnvFile $UserEnvFile
  $cooldown = if ($cooldownText -match "^\d+$" -and [int]$cooldownText -ge 60) { [int]$cooldownText } else { 300 }
  $budgetText = Get-EnvValue -Name "CYBERBOSS_HOOK_GUARD_MAX_ATTEMPTS_PER_HOUR" -EnvFile $EnvFile -UserEnvFile $UserEnvFile
  $maxAttempts = if ($budgetText -match "^\d+$" -and [int]$budgetText -ge 1) { [int]$budgetText } else { 6 }
  $verifyText = Get-EnvValue -Name "CYBERBOSS_HOOK_GUARD_VERIFY_SECONDS" -EnvFile $EnvFile -UserEnvFile $UserEnvFile
  $verifySeconds = if ($verifyText -match "^\d+$" -and [int]$verifyText -ge 10) { [int]$verifyText } else { 45 }

  return [pscustomobject][ordered]@{
    Pin = $pin
    Deny = @($deny)
    Backend = $backend.Trim().ToLowerInvariant()
    BridgeRoot = $bridgeRoot
    Injector = (Join-Path $bridgeRoot "python\tools\inject_bridge.py")
    Python = $python
    ProbeUrl = $probeUrl
    HeartbeatFile = (Join-Path $bridgeRoot "bridge\control\heartbeat.txt")
    StopFile = (Join-Path $bridgeRoot "bridge\control\stop.txt")
    InjectorOutLog = (Join-Path $logDir "wechat-hook-injector.out.log")
    InjectorErrLog = (Join-Path $logDir "wechat-hook-injector.err.log")
    LogFile = (Join-Path $logDir "cyberboss-hook-guard.log")
    StateFile = (Join-Path $stateDir "cyberboss-hook-guard.json")
    CooldownSeconds = $cooldown
    MaxAttemptsPerHour = $maxAttempts
    VerifyTimeoutSeconds = $verifySeconds
    HeartbeatStaleSeconds = 15
    HeartbeatRepairSeconds = 120
  }
}

function Write-HookGuardLog {
  param(
    [Parameter(Mandatory = $true)][string]$Message,
    [Parameter(Mandatory = $true)][string]$LogFile
  )

  try {
    $directory = Split-Path -Parent $LogFile
    if ($directory -and -not (Test-Path -LiteralPath $directory)) {
      New-Item -ItemType Directory -Force -Path $directory | Out-Null
    }
    if ((Test-Path -LiteralPath $LogFile) -and (Get-Item -LiteralPath $LogFile).Length -gt 2MB) {
      Move-Item -LiteralPath $LogFile -Destination "$LogFile.1" -Force
    }
    Add-Content -LiteralPath $LogFile -Value "[$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))] $Message" -Encoding UTF8
  } catch {
    # A log write must never turn into a repair failure.
  }
}
function Get-IdentityWxid {
  param([object]$Identity = $null)

  if ($null -eq $Identity) {
    return ""
  }
  if ($Identity -is [System.Collections.IDictionary]) {
    foreach ($key in @("wxid", "Wxid", "WXID")) {
      if ($Identity.Contains($key) -and -not [string]::IsNullOrWhiteSpace([string]$Identity[$key])) {
        return [string]$Identity[$key]
      }
    }
    return ""
  }
  foreach ($name in @("wxid", "Wxid", "WXID")) {
    $property = $Identity.PSObject.Properties[$name]
    if ($property -and -not [string]::IsNullOrWhiteSpace([string]$property.Value)) {
      return [string]$property.Value
    }
  }
  return ""
}

function Get-HookIdentity {
  param(
    [string]$ProbeUrl = "http://127.0.0.1:19088/api/userInfo",
    [int]$TimeoutSeconds = 4
  )

  try {
    $response = Invoke-RestMethod -Method Post -Uri $ProbeUrl -ContentType "application/json" -Body "{}" -TimeoutSec $TimeoutSeconds
    if ($response.code -gt 0 -and $null -ne $response.data -and (Get-IdentityWxid -Identity $response.data)) {
      return $response.data
    }
  } catch {
    return $null
  }
  return $null
}

function Get-HookIdentityWithRetry {
  param(
    [string]$ProbeUrl = "http://127.0.0.1:19088/api/userInfo",
    [int]$Attempts = 3,
    [int]$DelayMilliseconds = 1500,
    [int]$TimeoutSeconds = 4
  )

  for ($index = 1; $index -le $Attempts; $index += 1) {
    $identity = Get-HookIdentity -ProbeUrl $ProbeUrl -TimeoutSeconds $TimeoutSeconds
    if ($null -ne $identity) {
      return $identity
    }
    if ($index -lt $Attempts) {
      Start-Sleep -Milliseconds $DelayMilliseconds
    }
  }
  return $null
}

function ConvertFrom-InjectorListOutput {
  param([string]$Text = "")

  $rows = @()
  foreach ($line in ($Text -split "\r?\n")) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed -notmatch "^pid=(\d+)") {
      continue
    }
    $row = [ordered]@{
      pid = [int]$Matches[1]
      wxid = ""
      account = ""
      nickname = ""
      denied = $false
    }
    if ($trimmed -match "wxid=([^\s]+)") { $row.wxid = $Matches[1] }
    if ($trimmed -match "account=([^\s]+)") { $row.account = $Matches[1] }
    if ($trimmed -match "nickname=([^\s]+)") { $row.nickname = $Matches[1] }
    if ($trimmed -match "\[DENIED\]") { $row.denied = $true }
    $rows += [pscustomobject]$row
  }
  return $rows
}

function Get-InjectorRows {
  param([Parameter(Mandatory = $true)]$Config)

  if ([string]::IsNullOrWhiteSpace($Config.Python) -or -not (Test-Path -LiteralPath $Config.Injector)) {
    return @()
  }
  $output = ""
  try {
    $output = (& $Config.Python $Config.Injector "--list" 2>&1 | Out-String)
  } catch {
    $output = ""
  }
  return @(ConvertFrom-InjectorListOutput -Text $output)
}

function Test-HookTargetPresent {
  param(
    [object[]]$Rows = @(),
    [string]$Pin = ""
  )

  if ([string]::IsNullOrWhiteSpace($Pin)) {
    return $false
  }
  foreach ($row in @($Rows)) {
    if ($row -and -not $row.denied -and [string]$row.wxid -eq $Pin) {
      return $true
    }
  }
  return $false
}

function Get-HookGuardDecision {
  param(
    [string]$Backend = "bridge",
    [string]$Pin = "",
    [object]$Identity = $null,
    [bool]$TargetPresent = $false,
    [datetime]$LastAttemptAtUtc = [datetime]::MinValue,
    [int]$AttemptsInWindow = 0,
    [int]$MaxAttemptsPerWindow = 6,
    [int]$CooldownSeconds = 300,
    [string]$LastOutcome = "",
    [bool]$Force = $false,
    [double]$HeartbeatAgeSeconds = -1,
    [int]$HeartbeatStaleRepairSeconds = 120,
    [datetime]$NowUtc = [datetime]::UtcNow
  )

  if ($Backend -ne "bridge") {
    return [pscustomobject][ordered]@{ action = "backend_not_bridge"; reason = "send backend is $Backend"; cooldownRemainingSeconds = 0 }
  }
  if ([string]::IsNullOrWhiteSpace($Pin)) {
    return [pscustomobject][ordered]@{ action = "missing_pin"; reason = "pinned wxid is empty"; cooldownRemainingSeconds = 0 }
  }
  $heartbeatStale = $HeartbeatAgeSeconds -ge 0 -and $HeartbeatAgeSeconds -gt $HeartbeatStaleRepairSeconds
  if ((Get-IdentityWxid -Identity $Identity) -eq $Pin -and -not $heartbeatStale) {
    return [pscustomobject][ordered]@{ action = "healthy"; reason = "hook serves the pinned account"; cooldownRemainingSeconds = 0 }
  }
  if (-not $TargetPresent) {
    return [pscustomobject][ordered]@{ action = "target_missing"; reason = "no running WeChat client is logged in as the pinned account"; cooldownRemainingSeconds = 0 }
  }
  if (-not $Force) {
    if ($AttemptsInWindow -ge $MaxAttemptsPerWindow) {
      return [pscustomobject][ordered]@{ action = "budget_exhausted"; reason = "attempts=$AttemptsInWindow max=$MaxAttemptsPerWindow per hour"; cooldownRemainingSeconds = 0 }
    }
    # A successful repair does not block the next outage: restarting WeChat twice in a
    # row must re-hook twice, and the hourly budget already bounds a flapping client.
    if ($LastAttemptAtUtc -ne [datetime]::MinValue -and $LastOutcome -ne "repaired") {
      $elapsed = ($NowUtc - $LastAttemptAtUtc).TotalSeconds
      if ($elapsed -lt $CooldownSeconds) {
        return [pscustomobject][ordered]@{ action = "cooldown"; reason = "last attempt was $elapsed seconds ago"; cooldownRemainingSeconds = [int][math]::Ceiling($CooldownSeconds - $elapsed) }
      }
    }
  }
  $injectReason = if ($heartbeatStale) {
    "worker heartbeat is stale ($([math]::Round($HeartbeatAgeSeconds, 1))s); the client may answer over HTTP but the injected worker stopped refreshing"
  } else {
    "hook identity is not the pinned account"
  }
  return [pscustomobject][ordered]@{ action = "inject"; reason = $injectReason; cooldownRemainingSeconds = 0 }
}
function Read-HookGuardState {
  param([Parameter(Mandatory = $true)][string]$Path)

  $state = [pscustomobject][ordered]@{
    version = 1
    lastOutcome = ""
    lastAttemptAt = ""
    lastHealthyAt = ""
    attempts = @()
  }
  if (-not (Test-Path -LiteralPath $Path)) {
    return $state
  }
  try {
    $raw = Get-Content -LiteralPath $Path -Raw
    if ([string]::IsNullOrWhiteSpace($raw)) {
      return $state
    }
    $parsed = $raw | ConvertFrom-Json
    foreach ($name in @("lastOutcome", "lastAttemptAt", "lastHealthyAt")) {
      $property = $parsed.PSObject.Properties[$name]
      if ($property -and $null -ne $property.Value) {
        $state.$name = [string]$property.Value
      }
    }
    $attemptsProperty = $parsed.PSObject.Properties["attempts"]
    if ($attemptsProperty -and $null -ne $attemptsProperty.Value) {
      $state.attempts = @($attemptsProperty.Value)
    }
  } catch {
    return $state
  }
  return $state
}

function Save-HookGuardState {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)]$State
  )

  $directory = Split-Path -Parent $Path
  if ($directory -and -not (Test-Path -LiteralPath $directory)) {
    New-Item -ItemType Directory -Force -Path $directory | Out-Null
  }
  $temporary = "$Path.tmp"
  $State | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $temporary -Encoding UTF8
  Move-Item -LiteralPath $temporary -Destination $Path -Force
}

function ConvertTo-UtcDateOrNull {
  param([string]$Value = "")

  if ([string]::IsNullOrWhiteSpace($Value)) {
    return [datetime]::MinValue
  }
  try {
    return ([datetime]::Parse($Value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)).ToUniversalTime()
  } catch {
    return [datetime]::MinValue
  }
}

function Get-AttemptsInWindow {
  param(
    [object[]]$Attempts = @(),
    [datetime]$NowUtc = [datetime]::UtcNow,
    [int]$WindowMinutes = 60
  )

  $count = 0
  foreach ($attempt in @($Attempts)) {
    if ($null -eq $attempt) { continue }
    $at = ConvertTo-UtcDateOrNull -Value ([string]$attempt.at)
    if ($at -ne [datetime]::MinValue -and ($NowUtc - $at).TotalMinutes -lt $WindowMinutes) {
      $count += 1
    }
  }
  return $count
}

function Stop-HookWorker {
  param([Parameter(Mandatory = $true)]$Config)

  try {
    $controlDirectory = Split-Path -Parent $Config.StopFile
    if (-not (Test-Path -LiteralPath $controlDirectory)) {
      New-Item -ItemType Directory -Force -Path $controlDirectory | Out-Null
    }
    Set-Content -LiteralPath $Config.StopFile -Value "stop" -Encoding ASCII
  } catch {
    # The stop signal is a courtesy; the process sweep below is the real guarantee.
  }

  $deadline = (Get-Date).AddSeconds(12)
  while ((Get-Date) -lt $deadline) {
    if (-not (Test-Path -LiteralPath $Config.HeartbeatFile)) { break }
    $age = ((Get-Date) - (Get-Item -LiteralPath $Config.HeartbeatFile).LastWriteTime).TotalSeconds
    if ($age -gt $Config.HeartbeatStaleSeconds) { break }
    Start-Sleep -Milliseconds 500
  }

  $leftovers = @()
  try {
    $leftovers = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        $_.Name -match "^(python|pythonw|py)\.exe$" -and
        $_.CommandLine -and
        $_.CommandLine -match "inject_bridge\.py"
      })
  } catch {
    $leftovers = @()
  }
  foreach ($process in $leftovers) {
    try {
      Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop
    } catch {
      # A worker that will not die cannot answer for the pinned account; the start
      # below fails loudly instead of silently hooking the wrong client.
    }
  }
  return @($leftovers).Count
}

function Start-HookInjector {
  param([Parameter(Mandatory = $true)]$Config)

  Remove-Item -LiteralPath $Config.StopFile -Force -ErrorAction SilentlyContinue
  $injectorArguments = @("python\tools\inject_bridge.py", "--wxid", $Config.Pin)
  foreach ($denied in @($Config.Deny)) {
    $injectorArguments += @("--deny-wxid", $denied)
  }
  $logDirectory = Split-Path -Parent $Config.InjectorErrLog
  if ($logDirectory -and -not (Test-Path -LiteralPath $logDirectory)) {
    New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
  }

  $lastError = ""
  for ($attempt = 1; $attempt -le 3; $attempt += 1) {
    try {
      return Start-Process -FilePath $Config.Python -ArgumentList $injectorArguments -WorkingDirectory $Config.BridgeRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput $Config.InjectorOutLog -RedirectStandardError $Config.InjectorErrLog -ErrorAction Stop
    } catch {
      $lastError = $_.Exception.Message
      Start-Sleep -Seconds 1
    }
  }
  throw "injector did not start: $lastError"
}
function Invoke-HookReinjection {
  param([Parameter(Mandatory = $true)]$Config)

  $result = [pscustomobject][ordered]@{
    action = "repair_failed"
    identity = $null
    injectorPid = 0
    error = ""
  }

  try {
    [void](Stop-HookWorker -Config $Config)
    $process = Start-HookInjector -Config $Config
    $result.injectorPid = [int]$process.Id
  } catch {
    $result.error = $_.Exception.Message
    return $result
  }

  $deadline = (Get-Date).AddSeconds($Config.VerifyTimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    $identity = Get-HookIdentity -ProbeUrl $Config.ProbeUrl -TimeoutSeconds 4
    if ($null -ne $identity) {
      $result.identity = $identity
      if ((Get-IdentityWxid -Identity $identity) -eq $Config.Pin) {
        $result.action = "repaired"
        return $result
      }
    }
    if ($process.HasExited) {
      $result.error = "injector exited with code $($process.ExitCode)"
      break
    }
  }

  if (-not $result.error) {
    $last = Get-IdentityWxid -Identity (Get-HookIdentity -ProbeUrl $Config.ProbeUrl -TimeoutSeconds 3)
    $result.error = "hook did not report the pinned account within $($Config.VerifyTimeoutSeconds)s (last identity=$last)"
  }
  if (Test-Path -LiteralPath $Config.InjectorErrLog) {
    $tail = @(Get-Content -LiteralPath $Config.InjectorErrLog -Tail 3) -join " | "
    if ($tail) { $result.error = "$($result.error); injector log: $tail" }
  }
  return $result
}

if ($env:CYBERBOSS_HOOK_GUARD_LIBRARY_ONLY -eq "1") {
  return
}

Repair-DuplicateEnvironmentKeys

$mutex = New-Object Threading.Mutex($false, "Local\CyberbossHookGuard")
$hasMutex = $false
try {
  $hasMutex = $mutex.WaitOne(0)
  if (-not $hasMutex) {
    exit 0
  }

  $config = Get-HookGuardConfig
  if ($Mode -ne "Status") {
    if ([string]::IsNullOrWhiteSpace($config.Pin)) {
      Write-HookGuardLog -LogFile $config.LogFile -Message "skip action=missing_pin invokedBy=$InvokedBy"
      exit 2
    }
    if ([string]::IsNullOrWhiteSpace($config.Python) -or -not (Test-Path -LiteralPath $config.Injector)) {
      Write-HookGuardLog -LogFile $config.LogFile -Message "skip action=injector_missing python=$($config.Python) injector=$($config.Injector) invokedBy=$InvokedBy"
      exit 2
    }
  }

  $state = Read-HookGuardState -Path $config.StateFile
  $nowUtc = [datetime]::UtcNow

  $identity = $null
  if ($config.Backend -eq "bridge" -and -not [string]::IsNullOrWhiteSpace($config.Pin)) {
    $identity = Get-HookIdentityWithRetry -ProbeUrl $config.ProbeUrl
  }

  # A live HTTP answer is not proof that the injected worker is healthy: on
  # 2026-11-30 the heartbeat had not been refreshed for 24 minutes while
  # /api/userInfo still answered as the pinned account, and every send logged
  # "bridge heartbeat is stale ... sending over HTTP". Treat a stale heartbeat as
  # a repair trigger so the scheduled guard heals that half-dead state too.
  $heartbeatAgeSeconds = -1
  if (Test-Path -LiteralPath $config.HeartbeatFile) {
    $heartbeatAgeSeconds = ((Get-Date) - (Get-Item -LiteralPath $config.HeartbeatFile).LastWriteTime).TotalSeconds
  }
  $heartbeatStale = $heartbeatAgeSeconds -ge 0 -and $heartbeatAgeSeconds -gt $config.HeartbeatRepairSeconds

  $targetPresent = $false
  $rows = @()
  if ($config.Backend -eq "bridge" -and ((Get-IdentityWxid -Identity $identity) -ne $config.Pin -or $heartbeatStale -or $Mode -eq "Status")) {
    $rows = @(Get-InjectorRows -Config $config)
    $targetPresent = Test-HookTargetPresent -Rows $rows -Pin $config.Pin
  }

  $attemptsInWindow = Get-AttemptsInWindow -Attempts @($state.attempts) -NowUtc $nowUtc -WindowMinutes 60
  $decision = Get-HookGuardDecision -Backend $config.Backend -Pin $config.Pin -Identity $identity -TargetPresent $targetPresent -LastAttemptAtUtc (ConvertTo-UtcDateOrNull -Value $state.lastAttemptAt) -AttemptsInWindow $attemptsInWindow -MaxAttemptsPerWindow $config.MaxAttemptsPerHour -CooldownSeconds $config.CooldownSeconds -LastOutcome $state.lastOutcome -Force:($Mode -eq "Repair") -HeartbeatAgeSeconds $heartbeatAgeSeconds -HeartbeatStaleRepairSeconds $config.HeartbeatRepairSeconds -NowUtc $nowUtc

  if ($Mode -eq "Status") {
    $accountText = ""
    if ($null -ne $identity) { $accountText = [string]$identity.account }
    [pscustomobject][ordered]@{
      action = $decision.action
      reason = $decision.reason
      cooldownRemainingSeconds = $decision.cooldownRemainingSeconds
      pin = $config.Pin
      backend = $config.Backend
      identity = (Get-IdentityWxid -Identity $identity)
      identityAccount = $accountText
      targetPresent = $targetPresent
      heartbeatAgeSeconds = [math]::Round($heartbeatAgeSeconds, 1)
      clients = @($rows)
      attemptsInWindow = $attemptsInWindow
      lastAttemptAt = $state.lastAttemptAt
      lastOutcome = $state.lastOutcome
    } | ConvertTo-Json -Depth 5
    if ($decision.action -eq "healthy") { exit 0 }
    exit 1
  }

  if ($decision.action -eq "healthy") {
    if ($state.lastOutcome -ne "healthy") {
      Write-HookGuardLog -LogFile $config.LogFile -Message "healthy wxid=$($config.Pin) invokedBy=$InvokedBy (was $($state.lastOutcome))"
    }
    $state.lastOutcome = "healthy"
    $state.lastHealthyAt = $nowUtc.ToString("o")
    Save-HookGuardState -Path $config.StateFile -State $state
    Write-Output "healthy wxid=$($config.Pin)"
    exit 0
  }

  if ($decision.action -in @("backend_not_bridge", "missing_pin", "target_missing")) {
    if ($state.lastOutcome -ne $decision.action) {
      Write-HookGuardLog -LogFile $config.LogFile -Message "skip action=$($decision.action) reason=$($decision.reason) invokedBy=$InvokedBy"
    }
    $state.lastOutcome = $decision.action
    Save-HookGuardState -Path $config.StateFile -State $state
    Write-Output "skip $($decision.action) $($decision.reason)"
    exit 2
  }

  if ($decision.action -in @("cooldown", "budget_exhausted")) {
    if ($state.lastOutcome -ne $decision.action) {
      Write-HookGuardLog -LogFile $config.LogFile -Message "deferred action=$($decision.action) reason=$($decision.reason) invokedBy=$InvokedBy"
    }
    $state.lastOutcome = $decision.action
    Save-HookGuardState -Path $config.StateFile -State $state
    Write-Output "deferred $($decision.action) $($decision.reason)"
    exit 1
  }

  $outcome = Invoke-HookReinjection -Config $config
  $attemptedAt = [datetime]::UtcNow
  $entry = [pscustomobject][ordered]@{
    at = $attemptedAt.ToString("o")
    outcome = [string]$outcome.action
    identity = (Get-IdentityWxid -Identity $outcome.identity)
    injectorPid = [int]$outcome.injectorPid
    detail = [string]$outcome.error
    invokedBy = $InvokedBy
  }
  $state.lastAttemptAt = $attemptedAt.ToString("o")
  $state.lastOutcome = [string]$outcome.action
  $state.attempts = @(@($state.attempts) + $entry | Select-Object -Last 50)
  Save-HookGuardState -Path $config.StateFile -State $state

  if ($outcome.action -eq "repaired") {
    Write-HookGuardLog -LogFile $config.LogFile -Message "repaired wxid=$($config.Pin) injectorPid=$($outcome.injectorPid) invokedBy=$InvokedBy"
    Write-Output "repaired wxid=$($config.Pin) injectorPid=$($outcome.injectorPid)"
    exit 0
  }
  Write-HookGuardLog -LogFile $config.LogFile -Message "repair_failed injectorPid=$($outcome.injectorPid) error=$($outcome.error) invokedBy=$InvokedBy"
  Write-Output "repair_failed $($outcome.error)"
  exit 1
} finally {
  if ($hasMutex) {
    $mutex.ReleaseMutex()
  }
  $mutex.Dispose()
}
