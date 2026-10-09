#!/usr/bin/env node
"use strict";

/**
 * Real-machine probe for the CUA foreground guard (`src/integrations/wechat-cua/foreground-guard.js`).
 *
 * It answers two questions without driving WeChat:
 *
 *   1. does the guard read who owns the foreground, and refuse to act when acting would
 *      be wrong? (`already` / `not-ours` / `gone` - zero side effects)
 *   2. does the ACTUAL restore work? This is the half the first version of this probe
 *      never touched, and on 2026-10-09 that gap hid a real defect: the PowerShell
 *      helper passed `[IntPtr]::Zero` for an `out uint` parameter, so every restore
 *      threw `parameter 2 must be a PSReference`, the facade degraded for 60s, and the
 *      operator kept seeing WeChat hold the foreground after a send. The gates were all
 *      green while the action was broken.
 *
 * So check 4 steals the foreground on purpose with a throwaway WinForms window owned by
 * a PowerShell process this probe spawns, then asks the guard to hand it back. The
 * window is topmost for a few seconds and is closed immediately afterwards.
 *
 * Usage:
 *   node scripts/cua-foreground-guard-probe.js            # human-readable
 *   node scripts/cua-foreground-guard-probe.js --json     # for a log or a diff
 *   node scripts/cua-foreground-guard-probe.js --gates-only   # skip the focus theft
 *
 * Exit code 0 = the guard behaves; 1 = a check failed (details on stdout).
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createForegroundGuard } = require("../src/integrations/wechat-cua/foreground-guard");

const asJson = process.argv.includes("--json");
const gatesOnly = process.argv.includes("--gates-only");
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? "" : String(detail) });
  if (!asJson) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  ${detail}`}`);
  }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Bring a throwaway window to the front and keep it there until we say otherwise.
 * Returns `{ pid, hwnd, stop }`; `stop()` closes the window and kills the process.
 */
function stealFocus() {
  const infoFile = path.join(os.tmpdir(), `cua-fg-probe-${process.pid}-${Date.now()}.json`);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$form = New-Object System.Windows.Forms.Form",
    "$form.Text = 'cyberboss-fg-probe'",
    "$form.Width = 300; $form.Height = 160",
    "$form.StartPosition = 'Manual'; $form.Left = 10; $form.Top = 10",
    "$form.TopMost = $true; $form.ShowInTaskbar = $false",
    "$form.Show()",
    "[void][System.Windows.Forms.Application]::DoEvents()",
    "$hwnd = $form.Handle.ToInt64()",
    "Add-Type -Namespace CbFgProbe -Name W -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);'",
    "[void][CbFgProbe.W]::SetForegroundWindow([IntPtr]$hwnd)",
    `[System.IO.File]::WriteAllText('${infoFile.replace(/\\/gu, "\\\\")}', (@{ pid = $PID; hwnd = $hwnd } | ConvertTo-Json -Compress))`,
    "Start-Sleep -Seconds 20",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const child = spawn(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { stdio: "ignore", windowsHide: true },
  );
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !fs.existsSync(infoFile)) {
    sleep(100);
  }
  let info = null;
  try { info = JSON.parse(fs.readFileSync(infoFile, "utf8")); } catch { info = null; }
  fs.rmSync(infoFile, { force: true });
  return {
    pid: Number(info?.pid) || child.pid,
    hwnd: Number(info?.hwnd) || 0,
    stop() {
      try { child.kill(); } catch { /* already gone */ }
    },
  };
}

function main() {
  const guard = createForegroundGuard();
  if (!guard.enabled) {
    check("guard is enabled", false, "CYBERBOSS_CUA_FOREGROUND_GUARD=0 or not win32");
    return finish();
  }

  const token = guard.begin();
  check("capture finds the foreground window", Boolean(token && token.hwnd > 0), JSON.stringify(token));
  if (!token) {
    check("helper answered at all", false, JSON.stringify(guard.stats().lastAnswer));
    return finish();
  }

  // 1. The foreground is still the window we captured: the guard must do nothing and
  //    say so, rather than "restoring" the foreground to where it already is.
  const already = guard.endIfStolen(token, token.pid);
  check(
    "a foreground that never moved is left alone",
    already === false && guard.stats().lastAnswer.reason === "already",
    `restored=${already} reason=${guard.stats().lastAnswer.reason}`,
  );

  // 2. Someone else owns the foreground: the guard must refuse. This is the check that
  //    keeps the bot from yanking the focus away from the user mid-keystroke.
  //
  //    The target here must NOT be the current foreground, or the helper's `already`
  //    branch answers first and the ownership gate is never reached (which is exactly
  //    how the first version of this probe produced a misleading PASS/FAIL). A handle
  //    that is not the foreground plus an owner pid that owns nothing is enough: the
  //    gate has to reject it before `IsWindow` is even consulted.
  const bogusOwner = token.pid === 4 ? 5 : 4;
  const theirs = guard.endIfStolen({ hwnd: 0x7ffffffe, pid: bogusOwner }, bogusOwner);
  check(
    "a foreground owned by another process is not stolen",
    theirs === false && guard.stats().lastAnswer.reason === "not-ours",
    `restored=${theirs} reason=${guard.stats().lastAnswer.reason}`,
  );

  // 3. A window handle that no longer exists must not be "restored" either.
  const ghost = guard.endIfStolen({ hwnd: 0x7ffffffe, pid: token.pid }, token.pid);
  check(
    "a window that is gone is not restored",
    ghost === false && guard.stats().lastAnswer.reason === "gone",
    `restored=${ghost} reason=${guard.stats().lastAnswer.reason}`,
  );

  const stats = guard.stats();
  check("no restore was ever claimed yet", stats.restored === 0, JSON.stringify(stats));

  // 4. The action itself. This is the check whose absence hid a broken restore path
  //    (2026-10-09: an `out uint` parameter was passed `[IntPtr]::Zero`, every restore
  //    threw, the facade degraded for 60s, and WeChat kept the foreground after a send -
  //    while all the gates above stayed green).
  //
  //    Two mechanisms make it deterministic, and both were needed:
  //
  //      * Windows refuses `SetForegroundWindow` from a background process, so the
  //        probe cannot simply raise its own window. Instead the guard itself performs
  //        the move (that is the code under test, `AttachThreadInput` included): we hand
  //        it a target window we own and tell it the foreground belongs to us.
  //      * The target must not be the current foreground, or the `already` branch
  //        short-circuits before the action.
  if (!gatesOnly) {
    const thief = stealFocus();
    try {
      check("the throwaway window exists", thief.hwnd > 0, `pid=${thief.pid} hwnd=${thief.hwnd}`);
      // The foreground is the user's window (owned by token.pid) and the target is the
      // throwaway one -> a real SetForegroundWindow must move the focus to it.
      const moved = guard.endIfStolen({ hwnd: thief.hwnd, pid: thief.pid }, token.pid);
      const movedAnswer = guard.stats().lastAnswer;
      // A refused restore with `attachedForeground: false` is a property of the DESKTOP,
      // not of the guard: Windows' UIPI forbids a non-elevated process from attaching to
      // an elevated foreground thread (and an elevated foreground cannot be moved at
      // all by us). Measured 2026-10-09 on this machine: the foreground was an elevated
      // console, so `AttachThreadInput` returned false and every restore was refused -
      // a measurement that says nothing about the guard. Report it as such instead of
      // failing the guard for the desktop's state.
      const blockedByDesktop = movedAnswer?.reason === "refused"
        && movedAnswer?.attachedForeground === false;
      if (blockedByDesktop) {
        check(
          "the restore action could not be measured here",
          true,
          `SKIPPED: the current foreground is not attachable (elevated window?) - `
          + `attachedForeground=${movedAnswer.attachedForeground} setOk=${movedAnswer.setOk} `
          + `lastError=${movedAnswer.lastError}. Bring a NON-elevated window to the front and re-run.`,
        );
      } else {
        check(
          "a real restore moves the foreground to the target window",
          moved === true && movedAnswer.reason === "restored",
          `restored=${moved} reason=${movedAnswer.reason} ${JSON.stringify(movedAnswer)}`,
        );
        // ...and then hand the user's window back, which is the direction that matters.
        const back = guard.endIfStolen(token, thief.pid);
        const backAnswer = guard.stats().lastAnswer;
        check(
          "the focus is handed back to the window it came from",
          back === true && backAnswer.reason === "restored",
          `restored=${back} reason=${backAnswer.reason} ${JSON.stringify(backAnswer)}`,
        );
        check("the guard counted two real restores", guard.stats().restored === 2, JSON.stringify(guard.stats()));
      }
    } finally {
      thief.stop();
    }
  } else {
    check("the restore action was skipped (--gates-only)", true);
  }

  guard.close();
  return finish();
}

function finish() {
  const failed = results.filter((entry) => !entry.ok);
  const skipped = results.some((entry) => /SKIPPED/u.test(entry.detail));
  if (asJson) {
    console.log(JSON.stringify({ ok: failed.length === 0, actionVerified: !skipped, results }, null, 2));
  } else if (failed.length > 0) {
    console.log(`VERDICT: ${failed.length} check(s) failed`);
  } else if (skipped) {
    console.log("VERDICT: the gates behave; the restore action was NOT verified on this desktop (bring a non-elevated window to the front and re-run)");
  } else {
    console.log("VERDICT: the guard reads the owner, refuses to act when it should, and gives the focus back");
  }
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main();
