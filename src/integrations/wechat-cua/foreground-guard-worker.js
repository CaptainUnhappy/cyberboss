"use strict";

/**
 * Worker half of the foreground guard: it owns ONE long-lived PowerShell that can
 * ask Windows who currently owns the foreground, and hand it back.
 *
 * Why a worker, and why PowerShell:
 *
 *   - The CUA client is synchronous from top to bottom (`execFileSync` inside
 *     `CuaSession`), so the guard has to answer synchronously. A worker thread plus a
 *     port keeps that shape (same reasoning as `mcp-transport-worker.js`).
 *   - Node cannot call `user32.dll` without a native addon and this project has no
 *     runtime dependencies to spare, so the Win32 calls live in PowerShell. Spawning
 *     PowerShell *per call* costs 1-2s (the `Add-Type` compile dominates) and would
 *     make every send slower than the driver call it is protecting, so one process is
 *     kept alive with `Add-Type` already compiled and answers on stdin/stdout.
 *
 * The protocol is one JSON object per line, both directions:
 *
 *   in   {"id":1,"op":"capture"}
 *   out  {"ready":true}                                  (once, after Add-Type)
 *   out  {"id":1,"ok":true,"hwnd":1234567}                (0 = no foreground window)
 *   in   {"id":2,"op":"restore","hwnd":"1234567","owner_pid":4242}
 *   out  {"id":2,"ok":true,"restored":true,"foreground":1234567}
 *
 * `restore` refuses to act unless the window that owns the foreground right now
 * belongs to `owner_pid` - the process we just drove. That check is what keeps the
 * guard from stealing the foreground *from the user* when they clicked another
 * application during the 150-300ms the driver held it.
 */

const { spawn } = require("node:child_process");

/**
 * `Add-Type` compiles this once per helper process. ASCII only (PowerShell 5.1 reads
 * BOM-less files as the ANSI code page - the same trap that broke the watchdog).
 */
const PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -Namespace CbFg -Name W -MemberDefinition @'",
  '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '[DllImport("user32.dll", SetLastError = true)] public static extern bool SetForegroundWindow(IntPtr hWnd);',
  '[DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
  '[DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);',
  '[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);',
  '[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
  '[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
  '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
  '[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
  '[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
  "'@",
  "function Send-Reply($payload) { [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress)); [Console]::Out.Flush() }",
  "function Get-ForegroundPid($handle) {",
  "  if ($handle -eq [IntPtr]::Zero) { return 0 }",
  "  $owner = [uint32]0",
  "  [void][CbFg.W]::GetWindowThreadProcessId($handle, [ref]$owner)",
  "  return [int]$owner",
  "}",
  "[Console]::Out.WriteLine('{\"ready\":true}')",
  "while ($true) {",
  "  $line = [Console]::In.ReadLine()",
  "  if ($null -eq $line) { break }",
  "  $line = $line.Trim()",
  "  if ($line.Length -eq 0) { continue }",
  "  $request = $null",
  "  try { $request = $line | ConvertFrom-Json } catch { $request = $null }",
  "  if ($null -eq $request -or $null -eq $request.id) { continue }",
  "  $reply = @{ id = $request.id; ok = $false; error = 'unknown op' }",
  "  try {",
  "    if ($request.op -eq 'capture') {",
  "      $foreground = [CbFg.W]::GetForegroundWindow()",
  "      $reply = @{ id = $request.id; ok = $true; hwnd = $foreground.ToInt64(); pid = (Get-ForegroundPid $foreground) }",
  "    } elseif ($request.op -eq 'restore') {",
  "      $target = [IntPtr][int64]$request.hwnd",
  "      $ownerPid = [int]$request.owner_pid",
  "      $foreground = [CbFg.W]::GetForegroundWindow()",
  "      $foregroundPid = Get-ForegroundPid $foreground",
  "      if ($target -eq [IntPtr]::Zero) {",
  "        $reply = @{ id = $request.id; ok = $true; restored = $false; reason = 'no-target' }",
  "      } elseif ($foreground -eq $target) {",
  "        $reply = @{ id = $request.id; ok = $true; restored = $false; reason = 'already' }",
  "      } elseif ($ownerPid -le 0 -or $foregroundPid -ne $ownerPid) {",
  "        $reply = @{ id = $request.id; ok = $true; restored = $false; reason = 'not-ours'; foreground = $foreground.ToInt64() }",
  "      } elseif (-not [CbFg.W]::IsWindow($target)) {",
  "        $reply = @{ id = $request.id; ok = $true; restored = $false; reason = 'gone' }",
  "      } else {",
  "        $current = [CbFg.W]::GetCurrentThreadId()",
  "        # The thread id has to come back through a [ref] variable. Passing [IntPtr]::Zero",
  "        # for this `out uint` parameter throws 'parameter 2 must be a PSReference', which",
  "        # aborted EVERY restore and left the guard degraded for 60s at a time (measured",
  "        # 2026-10-09: the operator kept seeing WeChat hold the foreground after a send,",
  "        # with one 'foreground guard degraded' line as the only trace).",
  "        $foregroundThread = [uint32]0",
  "        [void][CbFg.W]::GetWindowThreadProcessId($foreground, [ref]$foregroundThread)",
  "        $targetThread = [uint32]0",
  "        [void][CbFg.W]::GetWindowThreadProcessId($target, [ref]$targetThread)",
  "        # Windows' foreground lock only lets a process take the foreground if it owns it",
  "        # already (or received the last input). Attaching to the foreground thread alone",
  "        # was measured NOT to be enough on this machine (2026-10-09: helper answered",
  "        # 'refused' every time), so the target's thread is attached as well - the recipe",
  "        # both threads is what makes SetForegroundWindow actually move the focus.",
  "        $attachedForeground = $false",
  "        $attachedTarget = $false",
  "        if ($foregroundThread -ne 0 -and $foregroundThread -ne $current) {",
  "          $attachedForeground = [CbFg.W]::AttachThreadInput($current, $foregroundThread, $true)",
  "        }",
  "        if ($targetThread -ne 0 -and $targetThread -ne $current -and $targetThread -ne $foregroundThread) {",
  "          $attachedTarget = [CbFg.W]::AttachThreadInput($current, $targetThread, $true)",
  "        }",
  "        try {",
  "          if ([CbFg.W]::IsIconic($target)) { [void][CbFg.W]::ShowWindow($target, 9) }",
  "          # Raise it first: a window that is not at the top of the z-order is refused even",
  "          # when the lock is satisfied.",
  "          [void][CbFg.W]::BringWindowToTop($target)",
  "          $setOk = [CbFg.W]::SetForegroundWindow($target)",
  "          $lastError = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()",
  "          [void][CbFg.W]::SetFocus($target)",
  "          $now = [CbFg.W]::GetForegroundWindow()",
  "          $restored = ($now -eq $target)",
  "          # Say WHICH outcome it was: 'refused' (Windows would not hand the focus back)",
  "          # is an actionable failure, 'restored' is the normal answer.",
  "          $reply = @{ id = $request.id; ok = $true; restored = $restored; reason = $(if ($restored) { 'restored' } else { 'refused' }); foreground = $now.ToInt64(); setOk = $setOk; lastError = $lastError; attachedForeground = $attachedForeground; attachedTarget = $attachedTarget; foregroundThread = $foregroundThread; targetThread = $targetThread }",
  "        } finally {",
  "          if ($attachedTarget) { [void][CbFg.W]::AttachThreadInput($current, $targetThread, $false) }",
  "          if ($attachedForeground) { [void][CbFg.W]::AttachThreadInput($current, $foregroundThread, $false) }",
  "        }",
  "      }",
  "    }",
  "  } catch {",
  "    $reply = @{ id = $request.id; ok = $false; error = \"$($_.Exception.Message)\" }",
  "  }",
  "  Send-Reply $reply",
  "}",
].join("\n");

const READY_TIMEOUT_MS = 20_000;

let channel = null;
let child = null;
let ready = false;
let buffer = "";
let failure = "";
const pending = new Map();
const waiting = [];

function send(message) {
  if (channel) {
    channel.postMessage(message);
  }
}

function encodeCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** One line of JSON per answer; anything else on stdout is ignored. */
function handleLine(line) {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (message && message.ready === true) {
    ready = true;
    flush();
    send({ type: "ready" });
    return;
  }
  const id = message && message.id;
  if (id === undefined || id === null) return;
  const waiter = pending.get(id);
  if (!waiter) return;
  pending.delete(id);
  send({ id, ...message });
}

function flush() {
  while (ready && waiting.length && child && child.stdin.writable) {
    const line = waiting.shift();
    try {
      child.stdin.write(`${line}\n`);
    } catch (error) {
      fail(`could not write to the foreground helper: ${error && error.message}`);
      return;
    }
  }
}

function fail(reason) {
  failure = String(reason || "foreground helper failed");
  for (const [, waiter] of pending) {
    send({ id: waiter.id, ok: false, error: failure });
  }
  pending.clear();
  waiting.length = 0;
  const dying = child;
  child = null;
  ready = false;
  if (dying) {
    try { dying.kill(); } catch { /* already gone */ }
  }
  send({ type: "failed", error: failure });
}

function start() {
  if (child) return;
  try {
    child = spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodeCommand(PS_SCRIPT)],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
  } catch (error) {
    fail(`could not start the foreground helper: ${error && error.message}`);
    return;
  }
  if (typeof child.unref === "function") child.unref();
  if (child.stdout) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handleLine(line);
      }
    });
  }
  child.on("error", (error) => fail(`foreground helper error: ${error && error.message}`));
  child.on("exit", (code) => fail(`foreground helper exited with ${code}`));
  // The compile is the slow part; start it now so the first capture is not the one
  // that pays for it.
  const timer = setTimeout(() => {
    if (!ready) fail(`foreground helper did not report ready within ${READY_TIMEOUT_MS}ms`);
  }, READY_TIMEOUT_MS);
  if (typeof timer.unref === "function") timer.unref();
}

function handleRequest(call) {
  const id = call && call.id;
  if (id === undefined || id === null) return;
  if (failure) {
    send({ id, ok: false, error: failure });
    return;
  }
  if (!child) start();
  if (!child) {
    send({ id, ok: false, error: failure || "foreground helper is not running" });
    return;
  }
  pending.set(id, { id });
  waiting.push(JSON.stringify({ id, op: call.op, hwnd: call.hwnd, owner_pid: call.owner_pid }));
  flush();
}

const { parentPort } = require("node:worker_threads");

module.exports = { PS_SCRIPT, encodeCommand };

if (parentPort) {
  parentPort.on("message", (message) => {
    if (message && message.type === "connect" && message.port) {
      channel = message.port;
      channel.on("message", (call) => handleRequest(call));
      start();
      return;
    }
    if (message && message.type === "stop") {
      // Closing stdin ends the PowerShell loop; the kill is the belt to that braces.
      if (child) {
        try { child.stdin.end(); } catch { /* closing anyway */ }
        try { child.kill(); } catch { /* already gone */ }
      }
      child = null;
      ready = false;
      return;
    }
    handleRequest(message);
  });
}
