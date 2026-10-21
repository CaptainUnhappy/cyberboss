<#
.SYNOPSIS
  把注入桥只挂到「服务端账号」（默认 Ally），重启 Cyberboss 服务，并核对桥对外报的身份。

.DESCRIPTION
  多开微信时，旧注入器按「第一个可见窗口」选进程，hook 会落到错的账号里：心跳、发送回执
  全都正常，回信却从另一个号发出去（2026-10-15 事故）。本脚本把现场摆正，顺序是：

    1. 打印桌面上每个微信客户端及其登录账号（--list）
    2. 摘掉现有 worker（stop.txt + 结束残留的 inject_bridge.py 进程）
    3. 按 pin 重新注入（--wxid <pin> --deny-wxid <名单>），注入器以隐藏窗口常驻
    4. 轮询桥的 /api/userInfo，确认它服务的正是 pin 的账号
    5. 重启 Cyberboss 服务（scripts\cyberboss-service.ps1 -Mode Restart）
    6. 默认再跑一次 scripts\repair-verify.js 做端到端验证（-SkipVerify 可跳过）

  pin 与 deny 名单来自项目 .env：
    CYBERBOSS_WECHAT_BRIDGE_SELF_WXID（缺省回落 CYBERBOSS_WECHAT_DB_WXID）
    CYBERBOSS_WECHAT_BRIDGE_DENY_WXIDS

  用法（仓库根目录，或直接双击 Cyberboss-Fix-WeChat-Hook.bat）：
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\cyberboss-fix-wechat-hook.ps1
    ... -SkipVerify            # 只修 hook + 重启服务，不跑端到端验证
    ... -HookWaitSeconds 90    # 等 worker 起来的时间上限
    ... -WriteEnvPin           # .env 缺 pin/deny 时直接补写（默认只提示）
#>
# Note: 多开下的账号 pin 与 fail-closed 选择见 .agents/notes/implemented/bug-fix/2026-10-15-bridge-hook-serves-pinned-account.md
[CmdletBinding()]
param(
  [switch]$SkipVerify,
  [int]$VerifyTimeoutSeconds = 300,
  [int]$HookWaitSeconds = 60,
  [switch]$WriteEnvPin
)

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
$EnvPath = Join-Path $Root '.env'
$HeartbeatMaxAgeSeconds = 15
$HttpIdentityUrl = 'http://127.0.0.1:19088/api/userInfo'
$LogDir = Join-Path $env:USERPROFILE '.cyberboss\logs'

function Write-Step([string]$Text) { Write-Host ''; Write-Host "=== $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host "  [ok] $Text" -ForegroundColor Green }
function Write-Warn2([string]$Text) { Write-Host "  [!!] $Text" -ForegroundColor Yellow }
function Write-Bad([string]$Text) { Write-Host "  [xx] $Text" -ForegroundColor Red }

function Read-DotEnv([string]$Path) {
  $map = @{}
  if (-not (Test-Path $Path)) { return $map }
  foreach ($line in (Get-Content -Path $Path -Encoding UTF8)) {
    if ($line -match '^\s*#') { continue }
    $m = [regex]::Match($line, '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$')
    if ($m.Success) { $map[$m.Groups[1].Value] = $m.Groups[2].Value.Trim() }
  }
  return $map
}

function Get-EnvOr([hashtable]$Map, [string]$Name, [string]$Fallback) {
  if ($Map.ContainsKey($Name) -and $Map[$Name]) { return [string]$Map[$Name] }
  $value = [Environment]::GetEnvironmentVariable($Name)
  if ($value) { return [string]$value }
  return $Fallback
}

function Get-BridgeHttpIdentity {
  try {
    $resp = Invoke-RestMethod -Method Post -Uri $HttpIdentityUrl -ContentType 'application/json' -Body '{}' -TimeoutSec 5
    if ($resp.code -gt 0 -and $resp.data -and $resp.data.wxid) {
      return [pscustomobject]@{ wxid = [string]$resp.data.wxid; account = [string]$resp.data.account; nickname = [string]$resp.data.nickname }
    }
    return $null
  } catch {
    return $null
  }
}

function Get-HeartbeatAgeSeconds([string]$BridgeRoot) {
  $file = Join-Path $BridgeRoot 'bridge\control\heartbeat.txt'
  if (-not (Test-Path $file)) { return $null }
  $stamp = (Get-Item -Path $file).LastWriteTime
  $age = (New-TimeSpan -Start $stamp -End (Get-Date)).TotalSeconds
  return [math]::Round($age, 1)
}

function Stop-HookWorkers([string]$BridgeRoot) {
  $control = Join-Path $BridgeRoot 'bridge\control'
  New-Item -ItemType Directory -Force -Path $control | Out-Null
  Set-Content -Path (Join-Path $control 'stop.txt') -Value 'stop' -Encoding ASCII
  Write-Ok "wrote stop.txt (remote worker exits on it)"
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    $age = Get-HeartbeatAgeSeconds $BridgeRoot
    if ($null -eq $age -or $age -gt $HeartbeatMaxAgeSeconds) { break }
    Start-Sleep -Milliseconds 500
  }
  # Any inject_bridge.py still alive would rewrite the heartbeat and hold the DLL open.
  $leftover = @()
  try {
    $leftover = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^(python|pythonw|py)\.exe$' -and $_.CommandLine -and $_.CommandLine -match 'inject_bridge\.py' }
  } catch {
    Write-Warn2 "could not enumerate python processes: $($_.Exception.Message)"
  }
  foreach ($p in $leftover) {
    try {
      Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
      Write-Ok "stopped leftover injector pid=$($p.ProcessId)"
    } catch {
      Write-Warn2 "could not stop injector pid=$($p.ProcessId): $($_.Exception.Message)"
    }
  }
  $age = Get-HeartbeatAgeSeconds $BridgeRoot
  if ($null -eq $age) { Write-Ok 'heartbeat file gone: no worker for this bridge root' }
  elseif ($age -gt $HeartbeatMaxAgeSeconds) { Write-Ok "heartbeat stale (${age}s): worker gone" }
  else { Write-Warn2 "heartbeat still fresh (${age}s): a worker is still alive" }
}

Write-Host "Cyberboss - fix WeChat hook account + restart" -ForegroundColor White
Write-Host "root: $Root"

if (-not (Test-Path $EnvPath)) { Write-Bad "missing $EnvPath"; exit 2 }
$envMap = Read-DotEnv $EnvPath

$Pin = Get-EnvOr $envMap 'CYBERBOSS_WECHAT_BRIDGE_SELF_WXID' ''
if (-not $Pin) { $Pin = Get-EnvOr $envMap 'CYBERBOSS_WECHAT_DB_WXID' '' }
if (-not $Pin) { Write-Bad 'no pin: set CYBERBOSS_WECHAT_BRIDGE_SELF_WXID (or CYBERBOSS_WECHAT_DB_WXID) in .env'; exit 2 }

$DenyRaw = Get-EnvOr $envMap 'CYBERBOSS_WECHAT_BRIDGE_DENY_WXIDS' ''
$Deny = @()
if ($DenyRaw) { $Deny = @($DenyRaw -split '[,;]' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }

$BridgeRoot = Get-EnvOr $envMap 'CYBERBOSS_WECHAT_BRIDGE_ROOT' (Join-Path $Root 'tools\jqr\wx_hook_bridge')
$Injector = Join-Path $BridgeRoot 'python\tools\inject_bridge.py'
if (-not (Test-Path $Injector)) { Write-Bad "missing injector: $Injector"; exit 2 }

$Python = $null
foreach ($candidate in @('python', 'py')) {
  $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
  if ($cmd) { $Python = $cmd.Source; break }
}
if (-not $Python) { Write-Bad 'python not found on PATH'; exit 2 }

Write-Step 'target'
Write-Host "  pin  (must serve) : $Pin"
if ($Deny.Count -gt 0) { Write-Host "  deny (never hook) : $($Deny -join ', ')" } else { Write-Warn2 'deny list empty: any account could be chosen if the pin ever disappears' }
Write-Host "  bridge root       : $BridgeRoot"
Write-Host "  python            : $Python"

if (-not $envMap.ContainsKey('CYBERBOSS_WECHAT_BRIDGE_SELF_WXID')) {
  Write-Warn2 'CYBERBOSS_WECHAT_BRIDGE_SELF_WXID is not in .env: the send-side identity guard stays off'
  Write-Host '       add these two lines to .env (or re-run with -WriteEnvPin):'
  Write-Host "       CYBERBOSS_WECHAT_BRIDGE_SELF_WXID=$Pin"
  Write-Host '       CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE=strict'
  if ($WriteEnvPin) {
    Add-Content -Path $EnvPath -Encoding UTF8 -Value @(
      '',
      '# 2026-10-15: bridge must serve this account; see .agents/notes/implemented/bug-fix/2026-10-15-bridge-hook-serves-pinned-account.md',
      "CYBERBOSS_WECHAT_BRIDGE_SELF_WXID=$Pin",
      'CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE=strict'
    )
    Write-Ok "appended pin to $EnvPath"
  }
}

Write-Step 'wechat clients on this desktop'
& $Python $Injector --list
$listExit = $LASTEXITCODE
if ($listExit -ne 0) { Write-Warn2 "inject_bridge.py --list exited $listExit (no client running?)" }

Write-Step 'stop the current hook worker(s)'
Stop-HookWorkers -BridgeRoot $BridgeRoot

Write-Step "inject into $Pin"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$outLog = Join-Path $LogDir 'wechat-hook-injector.out.log'
$errLog = Join-Path $LogDir 'wechat-hook-injector.err.log'
$injectorArgs = @('python\tools\inject_bridge.py', '--wxid', $Pin)
foreach ($d in $Deny) { $injectorArgs += @('--deny-wxid', $d) }
$started = $null
try {
  $started = Start-Process -FilePath $Python -ArgumentList $injectorArgs -WorkingDirectory $BridgeRoot `
    -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog -ErrorAction Stop
  Write-Ok "injector started pid=$($started.Id) (hidden); log: $errLog"
} catch {
  Write-Bad "could not start the injector: $($_.Exception.Message)"
  exit 3
}

$served = $null
$deadline = (Get-Date).AddSeconds($HookWaitSeconds)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
  $identity = Get-BridgeHttpIdentity
  if ($identity -and $identity.wxid) { $served = $identity.wxid; break }
  if ($started -and $started.HasExited) { break }
}
if (-not $served) {
  Write-Bad "the bridge never reported its account within ${HookWaitSeconds}s"
  if (Test-Path $errLog) { Write-Host '  --- injector log (tail) ---'; Get-Content $errLog -Tail 20 }
  Write-Host '  if every client prints identity=unknown, the login anchor did not read on this build:'
  Write-Host '    python python\tools\inject_bridge.py --list'
  Write-Host '    python python\tools\inject_bridge.py --pid <Ally 客户端的 PID> --allow-unverified'
  Write-Host '  no hook is running now, and CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE=strict will refuse to'
  Write-Host '  send rather than send as the wrong account, so fix this before expecting replies.'
  exit 3
}
if ($served -ne $Pin) {
  Write-Bad "bridge serves $served, expected $Pin (the injector should have unloaded it)"
  if (Test-Path $errLog) { Write-Host '  --- injector log (tail) ---'; Get-Content $errLog -Tail 20 }
  exit 3
}
Write-Ok "bridge serves $served (account=$($identity.account) nickname=$($identity.nickname))"
if (Test-Path $errLog) {
  Write-Host '  --- injector log (tail) ---'
  Get-Content $errLog -Tail 15
}

Write-Step 'restart the Cyberboss service'
$service = Join-Path $Root 'scripts\cyberboss-service.ps1'
$serviceExit = 1
try {
  & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive `
    -ExecutionPolicy Bypass -File $service -Mode Restart
  $serviceExit = $LASTEXITCODE
} catch {
  Write-Bad "service restart threw: $($_.Exception.Message)"
}
if ($serviceExit -eq 0) { Write-Ok 'service Restart exit=0' } else { Write-Bad "service Restart exit=$serviceExit" }

$newestLog = $null
if (Test-Path $LogDir) {
  $newestLog = Get-ChildItem -Path $LogDir -Filter 'shared-*.out.log' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
}
if ($newestLog) {
  Write-Host "  --- $($newestLog.Name) (tail) ---"
  Get-Content $newestLog.FullName -Tail 12
}

$verifyExit = 0
if ($SkipVerify) {
  Write-Step 'end-to-end verification skipped (-SkipVerify)'
} else {
  Write-Step 'end-to-end verification (repair-verify.js)'
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) {
    Write-Warn2 'node not found: verification skipped'
  } else {
    & $node (Join-Path $Root 'scripts\repair-verify.js') --timeout-seconds $VerifyTimeoutSeconds
    $verifyExit = $LASTEXITCODE
    if ($verifyExit -eq 0) { Write-Ok 'repair-verify exit=0: the bot answered through the whole pipeline' }
    else { Write-Warn2 "repair-verify exit=$verifyExit (check the window state / logs; the hook itself is already right)" }
  }
}

Write-Step 'verdict'
Write-Host "  hook    : serves $served (pinned $Pin)"
Write-Host "  service : Restart exit=$serviceExit"
if ($SkipVerify) { Write-Host '  verify  : skipped' } else { Write-Host "  verify  : repair-verify exit=$verifyExit" }
Write-Host ''
Write-Host '  re-check any time:'
Write-Host "    cd $BridgeRoot"
Write-Host '    python python\tools\inject_bridge.py --status'

if ($serviceExit -ne 0) { exit 4 }
if (-not $SkipVerify -and $verifyExit -ne 0) { exit 5 }
exit 0
