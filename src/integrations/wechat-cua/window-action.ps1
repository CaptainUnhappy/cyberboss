# The one Windows helper for "act on a point inside WeChat".
#
# Why this exists at all: on this desktop the foreground belongs to the browser showing
# the agent's own UI, and Windows' foreground lock makes a plain SetForegroundWindow from a
# background process a silent no-op. Measured 2026-10-10:
#
#   SetForegroundWindow(wechat)                       -> foreground stays chrome
#   click at the old (wrong) window origin            -> nothing happens
#   AttachThreadInput(our thread, foreground thread)
#     + SetForegroundWindow                           -> lands
#
# Two further facts came out of the same session and shape this helper:
#
#   * coordinates must be ABSOLUTE SCREEN pixels taken from the UIA tree
#     (BoundingRectangle), not window-local pixels from the driver's PNG - the driver's
#     snapshot is scaled (an 1106x801 window reported as 1104x799) and MainWindowHandle
#     returned a different 898x647 window, so every arithmetic combination of those two was
#     off by tens of pixels and the clicks landed on another application;
#   * the click has to be sent while the raise is still in effect, i.e. from the same
#     process that raised the window.
#
# Input is JSON via -InputJson: {"action":{"type":"click"|"wheel","points":[{"x":..,"y":..}],"clicks":n}}
# Output is a single JSON line on stdout. `raised` reports whether WeChat actually became
# the foreground window, so the caller can tell "WeChat ignored the input" apart from
# "we never got the foreground".

param([string]$InputJson = "")

$ErrorActionPreference = "Stop"

Add-Type -Namespace WAction -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, System.UIntPtr dwExtraInfo);
'@

function Describe([IntPtr]$h) {
  $owner = 0
  [void][WAction.Native]::GetWindowThreadProcessId($h, [ref]$owner)
  $name = ""
  if ($owner -gt 0) {
    $p = Get-Process -Id $owner -ErrorAction SilentlyContinue
    if ($p) { $name = $p.ProcessName }
  }
  return @{ handle = ("0x{0:x}" -f [int64]$h); pid = $owner; process = $name }
}

function Reply($payload) {
  Write-Output ($payload | ConvertTo-Json -Compress -Depth 6)
  exit 0
}

if ([string]::IsNullOrWhiteSpace($InputJson)) {
  $InputJson = [Console]::In.ReadToEnd()
}
try {
  $request = $InputJson | ConvertFrom-Json
} catch {
  Reply @{ ok = $false; error = "input was not JSON: $($_.Exception.Message)" }
}

$proc = Get-Process -Name Weixin -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $proc) { Reply @{ ok = $false; error = "no WeChat main window" } }

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
try {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
  $rect = $root.Current.BoundingRectangle
  $hwnd = [IntPtr]$root.Current.NativeWindowHandle
} catch {
  Reply @{ ok = $false; error = "UIA could not read the WeChat window: $($_.Exception.Message)" }
}

$before = Describe ([WAction.Native]::GetForegroundWindow())

$fg = [WAction.Native]::GetForegroundWindow()
$ownerPid = 0
$fgThread = [WAction.Native]::GetWindowThreadProcessId($fg, [ref]$ownerPid)
$me = [WAction.Native]::GetCurrentThreadId()
[void][WAction.Native]::AttachThreadInput($me, $fgThread, $true)
[void][WAction.Native]::ShowWindow($hwnd, 9)   # SW_RESTORE
[void][WAction.Native]::BringWindowToTop($hwnd)
[void][WAction.Native]::SetForegroundWindow($hwnd)
$afterRaise = [WAction.Native]::GetForegroundWindow()
$landed = ($afterRaise -eq $hwnd)

$action = $request.action
$points = @($action.points)
$performed = @()

if ($landed) {
  $repeat = 1
  if ($action.repeat) { $repeat = [Math]::Max(1, [int]$action.repeat) }
  for ($i = 0; $i -lt $repeat; $i++) {
    foreach ($point in $points) {
      $x = [int]$point.x
      $y = [int]$point.y
      [void][WAction.Native]::SetCursorPos($x, $y)
      Start-Sleep -Milliseconds 120
      if ($action.type -eq "wheel") {
        $delta = [int](120 * [int]$action.clicks)
        # dwData is a UInt32 carrying a SIGNED wheel delta: scrolling down is -120, which
        # only fits after the bit pattern is reinterpreted (a plain [uint32]-600 throws).
        $deltaBits = [System.BitConverter]::ToUInt32([System.BitConverter]::GetBytes($delta), 0)
        [WAction.Native]::mouse_event(0x0800, 0, 0, $deltaBits, [UIntPtr]::Zero)   # MOUSEEVENTF_WHEEL
        Start-Sleep -Milliseconds 120
      } else {
        [WAction.Native]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)        # LEFTDOWN
        Start-Sleep -Milliseconds 60
        [WAction.Native]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)        # LEFTUP
        Start-Sleep -Milliseconds 300
      }
      $performed += @{ x = $x; y = $y }
    }
  }
  Start-Sleep -Milliseconds 250
}

Start-Sleep -Milliseconds 300
[void][WAction.Native]::AttachThreadInput($me, $fgThread, $false)
$after = Describe ([WAction.Native]::GetForegroundWindow())

Reply @{
  ok = $true
  hwnd = ("0x{0:x}" -f [int64]$hwnd)
  window = @{ left = [int]$rect.X; top = [int]$rect.Y; right = [int]$rect.Right; bottom = [int]$rect.Bottom }
  foregroundBefore = $before
  foregroundAfterRaise = Describe $afterRaise
  foregroundAfter = $after
  raised = $landed
  action = $action.type
  performed = $performed
}
