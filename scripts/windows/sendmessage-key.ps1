# Send one key (optionally with modifiers) to a window with SendMessageW
# (synchronous, no foreground needed).
#
# Why a synchronous window message and not the driver / not PostMessage:
#   * the CUA driver's background click/invoke is accepted by UIA but ignored by
#     WeChat's self-drawn Qt widgets (measured 2026-10-12: no send happened)
#   * a posted (asynchronous) key queues behind the focus model and is also ignored
#   * SendMessageW delivers the message straight to the window procedure, and Qt
#     routes it to its own focused widget without requiring foreground
#
# Measured: VK_RETURN (13) on WeChat 4.1.11.55 sends the composer content while
# GetForegroundWindow() is a different window, and an in-process observer sees the
# serialized SendMsgRequestNew carrying that exact text.
#
# `-Modifiers ctrl` exists because the client can be configured to send with
# Ctrl+Enter ("单回车则为换行"). Qt computes a key event's modifiers from the key
# messages it receives, so the modifier is delivered as its own down/up pair around
# the key - a bare Return on that configuration only inserts a newline and sends
# nothing (measured 2026-10-14: the composer kept the reply and gained a break).
#
# usage: powershell -File sendmessage-key.ps1 -TargetPid <WeChat main pid> [-Vk 13] [-Modifiers ctrl,shift]
#
# NOTE: the parameter is NOT called -Pid: the PowerShell automatic variable $PID is
# read-only, and binding it aborts the script with "VariableNotWritable".

param(
  [Parameter(Mandatory = $true)][int]$TargetPid,
  [int]$Vk = 13,
  [string]$Modifiers = ""
)

Add-Type -Namespace Cyberboss -Name Win -MemberDefinition @'
[DllImport("user32.dll")]
public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
[DllImport("user32.dll")]
public static extern IntPtr GetForegroundWindow();
'@

$proc = Get-Process -Id $TargetPid -ErrorAction Stop
$hwnd = $proc.MainWindowHandle
if ($hwnd -eq [IntPtr]::Zero) {
  Write-Error "no main window handle for pid $TargetPid"
  exit 1
}

$WM_KEYDOWN = 0x0100
$WM_KEYUP = 0x0101
$lParamDown = [IntPtr]0x001C0001
$lParamUp = [IntPtr]0xC01C0001

$vkOf = @{ ctrl = 0x11; shift = 0x10; alt = 0x12; win = 0x5B }
$modifierVks = @()
foreach ($name in ($Modifiers -split ',')) {
  $trimmed = $name.Trim().ToLowerInvariant()
  if (-not $trimmed) { continue }
  if (-not $vkOf.ContainsKey($trimmed)) {
    Write-Error "unknown modifier '$trimmed' (expected ctrl, shift, alt or win)"
    exit 1
  }
  $modifierVks += $vkOf[$trimmed]
}

# Modifiers down first, key in the middle, modifiers up last - the reverse order of
# the downside would leave Qt with a held modifier for the next event.
foreach ($modifierVk in $modifierVks) {
  [Cyberboss.Win]::SendMessage($hwnd, $WM_KEYDOWN, [IntPtr]$modifierVk, $lParamDown) | Out-Null
}
Start-Sleep -Milliseconds 20
[Cyberboss.Win]::SendMessage($hwnd, $WM_KEYDOWN, [IntPtr]$Vk, $lParamDown) | Out-Null
Start-Sleep -Milliseconds 40
[Cyberboss.Win]::SendMessage($hwnd, $WM_KEYUP, [IntPtr]$Vk, $lParamUp) | Out-Null
foreach ($modifierVk in $modifierVks) {
  Start-Sleep -Milliseconds 20
  [Cyberboss.Win]::SendMessage($hwnd, $WM_KEYUP, [IntPtr]$modifierVk, $lParamUp) | Out-Null
}

$fg = [Cyberboss.Win]::GetForegroundWindow()
"hk=$hwnd vk=$Vk modifiers=$($Modifiers) wechat_foreground=$($fg -eq $hwnd)"

