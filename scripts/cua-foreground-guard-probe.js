#!/usr/bin/env node
"use strict";

/**
 * Real-machine probe for the CUA foreground guard (`src/integrations/wechat-cua/foreground-guard.js`).
 *
 * It answers one question without driving WeChat and without moving a single window:
 * does the guard correctly (a) read who owns the foreground, and (b) refuse to act
 * when acting would be wrong?
 *
 * The three answers that matter are all reachable with zero side effects, because the
 * helper only ever moves the focus when it has decided to:
 *
 *   already   the foreground is still the window we captured  -> nothing to do
 *   not-ours  someone else owns the foreground now             -> leave it alone
 *   gone      the captured window no longer exists             -> nothing to do
 *
 * The one path NOT covered here is a real `SetForegroundWindow` that succeeds, because
 * provoking it would mean stealing the foreground from whoever is using this desktop.
 * That path is exercised by the send itself (and by `stats().restored` afterwards).
 *
 * Usage:
 *   node scripts/cua-foreground-guard-probe.js            # human-readable
 *   node scripts/cua-foreground-guard-probe.js --json     # for a log or a diff
 *
 * Exit code 0 = the guard behaves; 1 = a check failed (details on stdout).
 */

const { createForegroundGuard } = require("../src/integrations/wechat-cua/foreground-guard");

const asJson = process.argv.includes("--json");
const results = [];

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? "" : String(detail) });
  if (!asJson) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  ${detail}`}`);
  }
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
  const theirs = guard.endIfStolen(token, token.pid === 4 ? 5 : 4);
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
  check("no restore was ever claimed", stats.restored === 0, JSON.stringify(stats));
  guard.close();
  return finish();
}

function finish() {
  const failed = results.filter((entry) => !entry.ok);
  if (asJson) {
    console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
  } else if (failed.length === 0) {
    console.log("VERDICT: the foreground guard reads the owner and refuses to act when it should");
  } else {
    console.log(`VERDICT: ${failed.length} check(s) failed`);
  }
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main();
