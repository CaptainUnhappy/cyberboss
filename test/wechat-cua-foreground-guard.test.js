/**
 * Offline tests for the CUA foreground guard.
 *
 * What is being protected: a foreground delivery (a conversation switch, the sending
 * newline, the 发送 button, the Return fallback) transiently owns the user's
 * foreground, and `cua-driver 0.31.0` only *usually* hands it back - measured
 * 2026-10-06 it kept it for at least 15s in one of three otherwise identical runs. The
 * guard remembers the window the user was in and gives it back, but only when the
 * client we drove is the one holding it.
 *
 * The Win32 side is a PowerShell helper; these tests inject the transport, so nothing
 * here starts a process or touches the real desktop.
 *
 * Run: node test/wechat-cua-foreground-guard.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { createForegroundGuard } = require("../src/integrations/wechat-cua/foreground-guard");
const { CuaSession } = require("../src/integrations/wechat-cua/client");

/** A scripted helper: records every request, answers from `script` in order. */
function scriptedHelper(script = []) {
  const requests = [];
  const request = (op, args) => {
    requests.push({ op, ...args });
    const next = script.shift();
    if (!next) throw new Error(`unexpected helper request: ${op}`);
    assert.equal(op, next.op, `expected ${next.op}, got ${op}`);
    return next.reply;
  };
  return { request, requests };
}

test("a foreground window is remembered and given back to the client that took it", () => {
  const { request, requests } = scriptedHelper([
    { op: "capture", reply: { ok: true, hwnd: 262824, pid: 12888 } },
    { op: "restore", reply: { ok: true, restored: true, foreground: 262824 } },
  ]);
  const guard = createForegroundGuard({ request });

  const token = guard.begin();
  assert.deepEqual(token, { hwnd: 262824, pid: 12888 }, "the token is the window the user was in");
  assert.equal(guard.endIfStolen(token, 4242), true, "the focus moved back");
  assert.deepEqual(requests, [
    { op: "capture" },
    { op: "restore", hwnd: "262824", owner_pid: 4242 },
  ]);
  assert.equal(guard.stats().restored, 1);
});

test("nothing is restored when there was no foreground window to begin with", () => {
  const { request, requests } = scriptedHelper([{ op: "capture", reply: { ok: true, hwnd: 0 } }]);
  const guard = createForegroundGuard({ request });

  const token = guard.begin();
  assert.equal(token, null, "no window to hand back");
  assert.equal(guard.endIfStolen(token, 4242), false);
  assert.equal(requests.length, 1, "a null token never reaches the helper");
});

test("a user who took the focus during the delivery keeps it", () => {
  const { request } = scriptedHelper([
    { op: "capture", reply: { ok: true, hwnd: 262824 } },
    { op: "restore", reply: { ok: true, restored: false, reason: "not-ours", foreground: 777 } },
  ]);
  const guard = createForegroundGuard({ request });

  const token = guard.begin();
  assert.equal(guard.endIfStolen(token, 4242), false, "the foreground is theirs now");
  assert.equal(guard.stats().leftAlone, 1);
  assert.equal(guard.stats().restored, 0);
});

test("a restore without a client pid is refused before it reaches the helper", () => {
  const { request, requests } = scriptedHelper([{ op: "capture", reply: { ok: true, hwnd: 262824 } }]);
  const guard = createForegroundGuard({ request });
  const token = guard.begin();

  assert.equal(guard.endIfStolen(token, 0), false);
  assert.equal(guard.endIfStolen(token, "not-a-pid"), false);
  assert.equal(requests.length, 1, "only the capture happened");
});

test("a helper that cannot answer degrades to no guard instead of failing a send", () => {
  const failures = [];
  const guard = createForegroundGuard({
    request: () => ({ ok: false, error: "no powershell" }),
    log: (message) => failures.push(message),
  });

  assert.equal(guard.begin(), null, "no token, so the caller simply skips the restore");
  assert.equal(guard.endIfStolen({ hwnd: 1 }, 4242), false);
  assert.equal(guard.stats().failures > 0, true);
});

test("the guard stays parked for the cooldown after a helper failure, then retries", () => {
  let now = 1000;
  let calls = 0;
  const guard = createForegroundGuard({
    request: () => {
      calls += 1;
      return calls === 1 ? { ok: true, hwnd: 262824 } : { ok: false, error: "helper died" };
    },
    now: () => now,
    cooldownMs: 60_000,
    log: () => {},
  });

  guard.begin();
  guard.endIfStolen({ hwnd: 262824 }, 4242); // the helper dies here
  assert.equal(guard.stats().failures, 1);

  const afterFailure = calls;
  guard.begin();
  guard.begin();
  assert.equal(calls, afterFailure, "no request is made while the guard is parked");

  now += 61_000;
  guard.begin();
  assert.equal(calls, afterFailure + 1, "the cooldown lets it try again");
});

test("a refused restore is said out loud, but not on every retry", () => {
  // 2026-10-09: a wrong thread id made every restore fail, and the only trace was a
  // `leftAlone` counter - the operator saw WeChat keep the focus and nothing in the log
  // explained it. A refusal now warns at most once a minute.
  let now = 1_000;
  const warnings = [];
  const guard = createForegroundGuard({
    request: () => ({ ok: true, restored: false, reason: "refused", attachedForeground: false, setOk: false, lastError: 87 }),
    now: () => now,
    log: (message) => warnings.push(message),
  });

  assert.equal(guard.endIfStolen({ hwnd: 262824 }, 4242), false);
  assert.equal(warnings.filter((line) => /refused to give the foreground back/u.test(line)).length, 1);

  now += 5_000;
  guard.endIfStolen({ hwnd: 262824 }, 4242);
  assert.equal(warnings.length, 1, "the throttle keeps it to one line a minute");

  now += 61_000;
  guard.endIfStolen({ hwnd: 262824 }, 4242);
  assert.equal(warnings.length, 2, "and it speaks again once the minute is up");
});

test("CYBERBOSS_CUA_FOREGROUND_GUARD=0 turns the guard off", () => {
  let asked = 0;
  const guard = createForegroundGuard({
    request: () => { asked += 1; return { ok: true, hwnd: 1 }; },
    enabled: false,
  });
  assert.equal(guard.enabled, false);
  assert.equal(guard.begin(), null);
  assert.equal(asked, 0);
});

test("a session with an injected driver never starts a real helper", () => {
  // The offline seam exists so tests cannot type into the operator's desktop; the
  // guard must not be the thing that breaks that promise.
  const session = new CuaSession("test", { exec: () => "{}" });
  assert.equal(session.foregroundGuardFor("type_text", { delivery_mode: "foreground" }), null);
  assert.equal(session.foregroundGuardFor("get_window_state", {}), null);
});

test("every focus-capable tool is wrapped, even when it asks to stay in the background", () => {
  // The driver escalates a best-effort background delivery to a foreground activation
  // on its own (measured 2026-10-06: 2 of 5 background rounds took the focus, and one
  // round kept it). A predicate that only looked at `delivery_mode` left exactly that
  // escalation unguarded - which is the operator's "it still holds the window and the
  // focus for a moment after a send".
  const guardCalls = [];
  const guard = {
    begin: () => { guardCalls.push("begin"); return { hwnd: 262824 }; },
    endIfStolen: () => { guardCalls.push("end"); return true; },
  };
  const session = new CuaSession("test");
  session.foregroundGuard = guard;
  session.raw = () => ({ ok: true });

  session.call("click", { pid: 4242, window_id: 999, element_token: "row" });
  session.call("type_text", { pid: 4242, window_id: 999, element_token: "box", text: "hi", delivery_mode: "background" });
  session.call("press_key", { pid: 4242, window_id: 999, element_token: "box", key: "return" });
  assert.deepEqual(guardCalls, ["begin", "end", "begin", "end", "begin", "end"]);

  session.call("get_window_state", { pid: 4242, window_id: 999 });
  session.call("list_windows", {});
  assert.equal(guardCalls.length, 6, "reads never ask for the focus");
});

test("a session with no guard still dispatches a foreground call unchanged", () => {
  const calls = [];
  const session = new CuaSession("test", { exec: () => "{}" });
  session.raw = (tool, args) => { calls.push({ tool, args }); return { ok: true }; };
  session.call("type_text", { delivery_mode: "foreground", pid: 1, window_id: 2, text: "\n" });
  assert.equal(calls.length, 1, "the call went through with no guard in the way");
});

test("a foreground call is bracketed by capture and restore, a background one is not", () => {
  const guardCalls = [];
  const guard = {
    begin: () => { guardCalls.push("begin"); return { hwnd: 262824 }; },
    endIfStolen: (token, pid) => { guardCalls.push(`end:${token.hwnd}:${pid}`); return true; },
  };
  const session = new CuaSession("test");
  session.foregroundGuard = guard;
  const driverCalls = [];
  session.raw = (tool, args) => { driverCalls.push(tool); return { ok: true }; };

  session.call("get_window_state", { pid: 4242, window_id: 999 });
  assert.deepEqual(guardCalls, [], "reading a window does not ask for the foreground");

  session.call("type_text", { pid: 4242, window_id: 999, element_token: "box", text: "\n", delivery_mode: "foreground" });
  assert.deepEqual(guardCalls, ["begin", "end:262824:4242"], "the focus is handed back to the pre-call window");
  assert.deepEqual(driverCalls, ["get_window_state", "type_text"]);
});

test("a guard that throws never fails the delivery it was protecting", () => {
  const session = new CuaSession("test");
  session.foregroundGuard = {
    begin: () => { throw new Error("capture exploded"); },
    endIfStolen: () => { throw new Error("restore exploded"); },
  };
  session.raw = () => ({ ok: true, verified: true });

  // A guard that cannot even say where the focus was has nothing to restore, and a
  // guard that explodes while restoring is too late to matter: either way the reply
  // must still reach the chat.
  const result = session.call("type_text", { pid: 4242, delivery_mode: "foreground" });
  assert.equal(result.verified, true);
});

test("a guard whose restore throws after a successful delivery is swallowed", () => {
  const session = new CuaSession("test");
  session.foregroundGuard = {
    begin: () => ({ hwnd: 262824 }),
    endIfStolen: () => { throw new Error("restore exploded"); },
  };
  session.raw = () => ({ ok: true, verified: true });

  const result = session.call("type_text", { pid: 4242, delivery_mode: "foreground" });
  assert.equal(result.verified, true, "the reply already reached the chat");
});
