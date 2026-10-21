// wx-cua-client.js - the CUA driver of WeChat, as a module.
//
// This is the write-side seam: everything the bot needs in order to *send* on a
// personal WeChat account, expressed as a small interface over Cua Driver
// 0.31.0. It replaces the UIA bridge that required RDPWrap and a second Windows
// session; nothing here needs either.
//
// Measured behaviour on this client (2026-10-01, WeChat desktop, Windows 11):
//
//   read a chat list / message box      background, no focus change
//   write into the message box          UIA ValuePattern, background, verified
//   press return to send                PostMessage, background
//   open a different conversation       ONLY a foreground click works: UIA
//                                       Invoke and a posted return are both
//                                       accepted and then ignored by the client
//
// So the honest cost model is: **one brief foreground click per switched
// conversation**, and nothing at all when the wanted conversation is already
// open. `sendMessage` exploits that: it checks which conversation is open first
// and only clicks when it has to.
//
// Every 0.31.0 element token belongs to one snapshot AND one driver session, and
// each `cua-driver call` is its own process - so all calls for one operation run
// inside a single labeled session, and re-snapshot after anything that changes
// the view.
//
// A labeled session also has a *lifecycle*: it can be ended (`end_session`, the
// daemon restarting, the transport lease going away, an idle timeout), and every
// later call is then refused. The wording has changed between builds:
//
//   session has ended; tool call 'list_windows' was rejected. Call start_session
//   with session '<label>' to start it again, or use a new session label.
//
//   session '<label>' has ended; call start_session with session '<label>' to
//   start it again, or use a new session label      (0.31.0, measured 2026-10-03)
//
// The first pattern only matched the first wording, so on the current build the
// refusal was never recognised, `revive()` never ran, and a bot that had been
// idle for a while silently lost the ability to send anything: measured
// 2026-10-03, `deferred retry failed ... session 'cyberboss-out-6780' has ended`
// on repeat while the driver was perfectly healthy. Both the refusal CODE and
// both wordings are matched now.
//
// Measured 2026-10-01 against 0.31.0: exit code 1, stdout empty, stderr carries
// that sentence, and `start_session` on the same label answers `revived: true`.
// Two consequences are baked into `CuaSession` below: a refusal must be *legible*
// (it arrives on stderr, not stdout), and a long-lived session must *heal itself*
// rather than leave the bot permanently mute.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { createMcpTransport } = require("./mcp-transport");
const { sharedForegroundGuard } = require("./foreground-guard");

const DRIVER = process.env.CUA_DRIVER
  || "C:\\Users\\79388\\AppData\\Local\\Programs\\Cua\\cua-driver\\bin\\cua-driver.exe";

/** The driver's refusal when a call arrives for a session that is no longer live. */
const SESSION_ENDED = /session (?:'[^']*' )?has ended|session_ended/i;

/**
 * The driver's refusal when the token came from a snapshot that has been
 * superseded. Measured 2026-10-01 against 0.31.0 (`scripts/cua-wechat-token-live.js`):
 *
 *   - a token never expires with time (8s idle, still accepted);
 *   - a token dies the moment ANY later snapshot of that window is taken, by the
 *     same session or by a different one.
 *
 * The driver keeps **one current snapshot per window**, and says so in the refusal
 * (`current_snapshots: [{snapshot_id, window_id}]`). So a token is only good until
 * the next read of that window - including a read by another process, an operator
 * script, or the user clicking around. A writer that reuses a token across a
 * refusal is guaranteed to be refused again; the only cure is to snapshot again.
 */
const STALE_TOKEN = /stale_element_token/;

/**
 * The driver's transport-level refusal, measured repeatedly on 2026-10-01:
 *
 *   Cua Driver daemon is not running on \\.\pipe\cua-driver.
 *   Start it first with: cua-driver serve --socket \\.\pipe\cua-driver
 *
 * It is reported *while the daemon is alive and answering other callers* when two
 * `cua-driver call` processes race for the pipe - so it is not proof of anything,
 * and it definitely did not execute the request. That makes a bounded retry the
 * right response rather than a hard failure the caller has to interpret.
 */
const DRIVER_UNAVAILABLE = /daemon is not running/i;

/** The window is minimized, so nothing can be written to it until it is restored. */
const WINDOW_MINIMIZED = /window_minimized|window is minimized/i;

/**
 * The driver tools that can raise or focus a window, whether or not the caller asked
 * for `delivery_mode: "foreground"`.
 *
 * Everything here is bracketed by the foreground guard. The read-only tools
 * (`get_window_state`, `list_windows`) and the session lifecycle calls are deliberately
 * absent: they never move the focus, and they are the most frequent calls in the path.
 *
 * `bring_to_front` is included even though nothing in this client calls it any more -
 * it is exactly the tool that leaves WeChat in front, so if a future caller reaches for
 * it, it should be guarded by default rather than by remembering.
 */
const FOCUS_CAPABLE_TOOLS = new Set([
  "click",
  "type_text",
  "press_key",
  "set_value",
  "hotkey",
  "clipboard_write",
  "bring_to_front",
  "scroll",
  "drag",
]);

/**
 * What a conversation switch actually costs, measured rather than assumed.
 *
 * 2026-10-01, sampling `GetForegroundWindow` every 50ms around the switch:
 *
 *   14:25:16.237  35688   (the user's window)
 *   14:25:25.699  20384   (WeChat - the foreground was taken)
 *   14:25:25.850  35688   (given back 151ms later)
 *
 * Three runs measured 151ms, 313ms and 252ms, so the honest figure is a short
 * activation in the 150-300ms range, not a fixed number.
 *
 * So the old label "one focus steal" was wrong in both directions: the foreground
 * IS taken (a two-point before/after check misses it entirely), but it is handed
 * back automatically, so it is not a lasting steal either. The honest number is a
 * brief activation, and callers can decide whether a ~150ms interruption is worth
 * answering into a different conversation.
 *
 * The two click-free candidates were measured too, and both are dead ends on this
 * client: a background/accessibility click on a chat row (including a pixel click
 * carrying a capture_id) never switches, and neither does writing the search box
 * through UIA plus posting Return to it. `scripts/cua-wechat-bg-switch-live.js`
 * re-runs the search-box measurement.
 */
const FOREGROUND_ACTIVATION_COST = "foreground-activation 150-300ms";

/** One tool call. Fast path: the long-lived MCP child; fallback: a CLI process. */
function defaultExec(driver, args, input) {
  return MCP_TRANSPORT(driver, args, input);
}

/**
 * The transport used by every session in this module.
 *
 * `cua-driver call` costs 1.5-2.0s of process spawn per call, and this client makes
 * 4-6 calls per send and ~5 per conversation switch - which is why the "处理中"
 * acknowledgement arrived seconds late and why a switch held the foreground that
 * long. The MCP transport answers the same calls in ~150ms and falls back to the CLI
 * on any problem (see mcp-transport.js for the measurements).
 */
const MCP_TRANSPORT = createMcpTransport();

/** Text of a failed response, whichever shape it arrived in. */
function failureText(res) {
  if (!res?.__failed) return "";
  return typeof res.payload === "string"
    ? res.payload
    : res.payload?.refusal?.message || res.payload?.message || "";
}

/** Is this failure the "your session is gone" refusal (as opposed to a bad call)? */
function isSessionEnded(res) {
  if (!res?.__failed) return false;
  // The structured code is the durable signal; the prose is the fallback.
  if (res.payload?.refusal?.code === "session_ended") return true;
  return SESSION_ENDED.test(String(failureText(res)));
}

/** Is this failure the "that token is from a superseded snapshot" refusal? */
function isStaleToken(res) {
  if (!res?.__failed) return false;
  return res.payload?.refusal?.code === "stale_element_token" || STALE_TOKEN.test(String(failureText(res)));
}

/** Is this failure the transport complaining, rather than the daemon refusing? */
function isDriverUnavailable(res) {
  return Boolean(res?.__failed) && DRIVER_UNAVAILABLE.test(String(failureText(res)));
}

/** Is this failure "the window is minimized, so there is nothing to write to"? */
function isWindowMinimized(res) {
  if (!res?.__failed) return false;
  return res.payload?.refusal?.code === "window_minimized" || WINDOW_MINIMIZED.test(String(failureText(res)));
}

/** WeChat's desktop client window class is mmui; find it by title instead. */
const WECHAT_TITLE = /微信|Weixin|WeChat/i;

/**
 * The client's own executable name, as `list_windows` reports it in `app_name`.
 *
 * Measured 2026-10-14: the desktop carried a harness window titled
 * "清理微信更新升级包 — DeepSeek Harness" (1920x1020, app_name "DeepSeek Harness.exe")
 * next to the real client ("微信", 1107x866, app_name "Weixin.exe"). The harness has a
 * session list and an input box of its own, so it scored a perfect chat structure and
 * WON the pick: every send then went to a window with no "Ally" row, and the canary
 * reported `no conversation row matching "Ally" in the chat list` while the client sat
 * logged in and reachable. A title that merely mentions 微信 is not evidence of the
 * client; owning the client binary is.
 */
const WECHAT_APP = /^(weixin|wechat)\.exe$/i;

/** True when the driver told us this window belongs to the WeChat client binary. */
function isWeChatClientWindow(win) {
  const app = String(win?.app_name || "").trim();
  return app ? WECHAT_APP.test(app) : false;
}

/**
 * The two fields every driver call accepts for addressing a window.
 *
 * This exists because the client rejects unknown arguments outright
 * (`invalid_arguments: type_text: unknown argument bounds`), and
 * `findWeChatWindow` returns a richer object for observability (`bounds`,
 * `title`, `minimized`). Spreading that object into a call breaks the call, so
 * every driver-facing argument set is built through here instead.
 */
function toTarget(win) {
  const pid = Number(win?.pid);
  const windowId = Number(win?.window_id);
  if (!pid || !windowId) {
    throw new Error(`toTarget needs {pid, window_id}, got ${JSON.stringify(win)}`);
  }
  return { pid, window_id: windowId };
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

class CuaSession {
  /**
   * @param {string} [label] session label; stable labels are what make a session
   *   revivable rather than merely replaceable.
   * @param {{exec?: Function, driver?: string, foregroundGuard?: object|null}} [options]
   *   `exec` is the process seam, injected by tests so the recovery logic runs without
   *   a desktop. `foregroundGuard` gives the foreground back after a foreground
   *   delivery; a session with an injected `exec` gets **no** guard, because that seam
   *   exists exactly so a test never touches the operator's real desktop.
   */
  constructor(label, { exec = defaultExec, driver = DRIVER, foregroundGuard } = {}) {
    this.session = label || `cyberboss-${process.pid}-${Date.now()}`;
    this.exec = exec;
    this.driver = driver;
    this.revivals = 0;
    // undefined = resolve on first foreground call (see foregroundGuardFor); null =
    // explicitly off; an object = an injected guard.
    this.foregroundGuard = foregroundGuard;
  }

  /**
   * Which guard, if any, this call needs.
   *
   * The predicate used to be `delivery_mode === "foreground"` alone, on the assumption
   * that a background call never touches the focus. That assumption is wrong on this
   * driver: `press_key`/`click`/`set_value` asked to stay in the background are
   * best-effort, and the driver escalates to a foreground activation by itself when the
   * background delivery fails (measured 2026-10-06: 2 of 5 background rounds produced a
   * ~130ms activation, and one round kept the foreground). A caller that asks for
   * `background` therefore still needs the focus handed back - the operator's report
   * ("it still holds the window and the focus for a moment after a send") is exactly
   * what an unwrapped escalation looks like.
   *
   * So the rule is by TOOL: everything that can raise or focus a window is wrapped, and
   * the read-only tools (snapshots, window lists, session lifecycle) are not - they are
   * also the most frequent calls, and wrapping them would buy nothing.
   *
   * Only a session driving the REAL driver can hand the focus back: an injected `exec`
   * is the offline/test seam and never starts a helper, and resolving lazily (not in the
   * constructor) means a session that only reads windows never compiles the Win32
   * helper at all.
   */
  foregroundGuardFor(tool, args) {
    if (this.foregroundGuard === null) return null;
    const explicitForeground = args?.delivery_mode === "foreground";
    if (!explicitForeground && !FOCUS_CAPABLE_TOOLS.has(tool)) return null;
    if (this.foregroundGuard) return this.foregroundGuard;
    if (this.exec !== defaultExec) return null;
    this.foregroundGuard = sharedForegroundGuard();
    return this.foregroundGuard;
  }

  /** One raw call. Never throws: failures come back as `{__failed, payload}`. */
  raw(tool, args) {
    try {
      const out = this.exec(this.driver, ["call", tool], JSON.stringify({ ...args, session: this.session }));
      return JSON.parse(out);
    } catch (error) {
      // stdout first (refusals are usually JSON there), then stderr - which is
      // where the session-ended sentence lives, and dropping it made the whole
      // class of failures indistinguishable from "the tool said nothing".
      const stdout = error.stdout ? String(error.stdout) : "";
      const stderr = error.stderr ? String(error.stderr) : "";
      let payload = stdout.trim() || stderr.trim();
      try { payload = JSON.parse(payload); } catch { /* keep raw text */ }
      return { __failed: true, payload, exit: error.status ?? null };
    }
  }

  /**
   * A call that heals the session first if it has to.
   *
   * Retrying is safe precisely because the driver *rejects* the call instead of
   * executing it - a refused `type_text` typed nothing - and it happens exactly
   * once, so a genuinely dead driver cannot turn into an unbounded retry loop.
   *
   * This is also the ONE place that gives the foreground back. Any call that can raise
   * or focus a window - an explicit `delivery_mode: "foreground"`, or one of the
   * tools in `FOCUS_CAPABLE_TOOLS`, which the driver may escalate on its own - is
   * bracketed by a capture/restore, and 0.31.0 only *usually* hands the foreground
   * back by itself. Wrapping here rather than at the call sites is deliberate: a sixth
   * focus-taking action added later cannot forget to do it (see foreground-guard.js for
   * the measurements).
   */
  call(tool, args) {
    const guard = this.foregroundGuardFor(tool, args);
    if (!guard) {
      return this.dispatch(tool, args);
    }
    let token = null;
    try {
      token = guard.begin();
    } catch { /* a guard that cannot even say where the focus was has nothing to restore */ }
    try {
      return this.dispatch(tool, args);
    } finally {
      // Best effort by contract: nothing about giving the focus back may fail a send.
      if (token) {
        try {
          guard.endIfStolen(token, args?.pid);
        } catch { /* the reply already reached the chat */ }
      }
    }
  }

  /** One call plus the two revivals this client has always done. */
  dispatch(tool, args) {
    const res = this.raw(tool, args);
    if (tool === "start_session") return res;
    if (isSessionEnded(res)) {
      this.revive();
      return this.raw(tool, args);
    }
    if (isDriverUnavailable(res)) {
      // A transport failure means the daemon never saw the request, so repeating it
      // cannot double-execute anything. Worth one retry: this is what two racing
      // `cua-driver call` processes get, and it went away on its own every time.
      sleep(500);
      return this.raw(tool, args);
    }
    return res;
  }

  /** Bring this label back to life (or create it). Returns the driver's answer. */
  revive() {
    const res = this.raw("start_session", { session: this.session });
    this.revivals += 1;
    this.revived = Boolean(res?.revived);
    return res;
  }

  snapshot(target, mode = "ax") {
    return this.call("get_window_state", { ...toTarget(target), capture_mode: mode });
  }

  /**
   * Bring a minimized window back WITHOUT activating it.
   *
   * The driver has no tool for this: `bring_to_front` is its only un-minimize, and it
   * raises the window and leaves it in front. `ShowWindow(hwnd, SW_SHOWNOACTIVATE)`
   * does the same restore and leaves the foreground alone (measured 2026-10-02: the
   * foreground pid is unchanged), which is the difference between "the bot works in
   * the background" and "the bot keeps grabbing my screen". Stubbable for tests.
   */
  restoreMinimized(pid) {
    return defaultRestoreMinimized(pid);
  }

  /**
   * Is this window minimized right now?
   *
   * Worth asking BEFORE writing, not only after a refusal: measured 2026-10-04, a
   * minimized window makes the driver's foreground clicks report
   * `effect: unverifiable` instead of refusing, so a conversation switch silently did
   * nothing and the reply was typed into whichever chat happened to be open. A
   * refusal is a diagnosable event; a silently ignored click is not.
   */
  windowMinimized(pid) {
    try {
      return findWeChatWindow(this).minimized === true;
    } catch {
      return false;
    }
  }
}

/** `SW_SHOWNOACTIVATE` = 4: show the window at its previous size, do not activate it. */
function defaultRestoreMinimized(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) {
    return { ok: false, error: `restoreMinimized needs a pid, got ${JSON.stringify(pid)}` };
  }
  const script = [
    "Add-Type -Namespace W -Name SW -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);'",
    `[void][W.SW]::ShowWindow((Get-Process -Id ${numericPid}).MainWindowHandle, 4)`,
  ].join("; ");
  try {
    execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
      timeout: 15_000,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

const elements = (snap) => (Array.isArray(snap?.elements) ? snap.elements : []);
const labelOf = (el) => el?.label || el?.name || "";
const isRow = (el) => el?.role === "ListItem";
const isEdit = (el) => el?.role === "Edit" && !/搜索/.test(labelOf(el));

/** Compact, non-flattering view of a driver response. */
function outcome(res) {
  if (!res) return { failed: true, reason: "no response" };
  if (res.__failed) {
    const text = typeof res.payload === "string" ? res.payload.trim() : "";
    return {
      failed: true,
      reason: res.payload?.refusal?.code
        || (text ? (SESSION_ENDED.test(text) ? "session-ended" : "driver-error") : "refused"),
      detail: text ? text.slice(0, 200) : res.payload?.refusal?.message,
      exit: res.exit ?? undefined,
    };
  }
  return {
    failed: false,
    route: res.route || "",
    mode: res.delivery?.mode || "",
    effect: res.effect || "",
    verified: res.verified,
    refusal: res.refusal?.code || "",
    escalation: res.escalation ? res.escalation.target || res.escalation : "",
  };
}

/**
 * How much does this window look like the chat client itself?
 *
 * "Biggest window wins" was measured wrong on 2026-10-01: WeChat's own "新版本"
 * promo dialog is 690x564 while the minimized main window collapses to 183x26, so
 * the promo won - it has no conversation rows and no composer, meaning the bot read
 * an empty chat list (deaf) and would have typed a reply into an advertisement.
 *
 * The client's identity is structural, not geometric: the chat window owns a
 * conversation list (narrow multi-line ListItems) and a message box (an Edit).
 * Score those, and only fall back to size when nothing scores.
 */
function chatWindowScore(session, win) {
  let snap;
  try {
    snap = session.call("get_window_state", { pid: win.pid, window_id: win.window_id, max_elements: 400 });
  } catch {
    return 0;
  }
  if (snap?.__failed) return 0;
  const els = elements(snap);
  const rows = els.filter((el) => el.role === "ListItem" && (el.frame?.w || 0) > 0 && el.frame.w < 400
    && String(el.label || "").includes("\n")).length;
  const composer = els.some((el) => el.role === "Edit" && !/搜索/.test(labelOf(el)));
  return (rows >= 2 ? 2 : 0) + (composer ? 2 : 0) + (rows >= 2 && composer ? 1 : 0);
}

/** Locate the WeChat main window through the driver itself. */
function findWeChatWindow(session = new CuaSession()) {
  // A FAILED list is not an empty list. Measured 2026-10-02: one transient failure of
  // this call surfaced as "no WeChat window visible to the driver (is the client
  // running on this desktop?)", which sent the whole investigation after a window that
  // was on screen the entire time. So: retry a failed call once (this is a read - a
  // repetition can never double-execute anything) and then say what actually happened.
  let res = session.call("list_windows", { on_screen_only: false });
  if (res?.__failed) {
    sleep(400);
    res = session.call("list_windows", { on_screen_only: false });
  }
  if (res?.__failed) {
    const error = new Error(`driver call list_windows failed: ${JSON.stringify(res.payload).slice(0, 200)}`);
    // Nothing has been typed at this point, anywhere. Saying so is what lets the caller
    // defer a reply instead of marking it uncertain and dropping it.
    error.deliveryUncertain = false;
    throw error;
  }
  const all = res.windows || res._legacy_windows || [];
  const byTitle = all.filter((w) => WECHAT_TITLE.test(w.title || ""));
  // Any window of the client binary beats a title match. Drivers that do not report
  // `app_name` (and the legacy CLI transport) leave this list empty, in which case the
  // old title-only rule stands - weaker, but never worse than what shipped before.
  const byApp = byTitle.filter(isWeChatClientWindow);
  let pool = byApp.length > 0 ? byApp : byTitle;
  // More than one client PROCESS means more than one ACCOUNT, and a window record names no
  // account: on this desktop Ally (wxid_ty69l7hjiqt012) and Azzy (wxid_s3178hwvzsl922) are
  // the same `Weixin.exe`, so `isWeChatClientWindow` cannot tell them apart and the scorer /
  // area fallback below would be picking an account by coin flip. Measured 2026-10-16: that
  // is how the driver ended up typing into the instance whose chat list has no "Ally" row
  // (`no conversation row matching "Ally" in the chat list` in the canary receipts).
  //
  // So: refuse. Driving the wrong account is worse than not driving anything, and the point
  // of this module is to be a writer, not a guesser. The way through is an explicit
  // `CYBERBOSS_CUA_WINDOW_PID` pin - the operator knows which pid is which client
  // (`scripts/cua-wechat-selftest.js --json` lists them).
  const poolPids = [...new Set(pool.map((w) => String(w.pid)))];
  if (poolPids.length > 1) {
    const pinned = Number.parseInt(String(process.env.CYBERBOSS_CUA_WINDOW_PID || "").trim(), 10);
    const pinnedPool = Number.isSafeInteger(pinned) ? pool.filter((w) => Number(w.pid) === pinned) : [];
    if (pinnedPool.length === 0) {
      const error = new Error(
        `refusing to pick between ${poolPids.length} WeChat client processes: a window does not say which `
        + "account is logged into it, so any pick could drive the wrong account. Candidates: "
        + pool.map((w) => `pid=${w.pid} title=${JSON.stringify(String(w.title || ""))}`).join(", ")
        + "; set CYBERBOSS_CUA_WINDOW_PID to the intended client's pid to choose deliberately",
      );
      error.code = "CUA_WINDOW_AMBIGUOUS";
      // Nothing has been typed anywhere, and no retry can disambiguate two live clients.
      error.deliveryUncertain = false;
      throw error;
    }
    pool = pinnedPool;
  }
  const area = (w) => (w.bounds ? w.bounds.width * w.bounds.height : (w.width || 0) * (w.height || 0));
  const scored = pool.map((w) => ({ w, score: chatWindowScore(session, w) }));
  const structural = scored.filter((item) => item.score > 0).sort((a, b) => b.score - a.score)[0];
  const hit = (structural ? structural.w : null) || pool.sort((a, b) => area(b) - area(a))[0];
  if (!hit) {
    const error = new Error(
      `no WeChat window in the driver's window list (${all.length} window(s) visible, none titled like WeChat)`
    );
    error.deliveryUncertain = false;
    throw error;
  }
  return {
    pid: hit.pid,
    window_id: hit.window_id,
    title: hit.title,
    minimized: hit.minimized,
    bounds: hit.bounds || { x: hit.x, y: hit.y, width: hit.width, height: hit.height },
    // Which window this is, and whether it looked like the client: the difference
    // between "the chat window" and "a popup of the same title" is worth logging.
    matchedBy: structural ? "chat-structure" : "largest-window",
    candidates: pool.length,
    // How many windows the title filter admitted, whether or not they survived the
    // binary filter. This is the number that tells the two apart in a later log.
    titleCandidates: byTitle.length,
  };
}

/**
 * Which conversation is open? The message box is labelled with the peer's name,
 * so this is a read, not a guess.
 */
function currentConversation(session, target) {
  const snap = session.snapshot(toTarget(target));
  const box = elements(snap).find(isEdit);
  return { label: box ? labelOf(box) : "", box, snapshot: snap };
}

/**
 * Re-find a conversation row in a NEW snapshot and click it.
 *
 * Only used after a `stale_element_token` refusal: the driver rejected the call,
 * so nothing was clicked, and the cure is a token from the current snapshot rather
 * than a retry with the one that was just refused. Returns null if the row is gone.
 */
function reclickRow(session, target, wanted, deliveryMode = "") {
  const row = elements(session.snapshot(target)).find((el) => isRow(el) && wanted.test(labelOf(el)));
  if (!row) return null;
  const args = { ...toTarget(target), element_token: row.element_token };
  if (deliveryMode) args.delivery_mode = deliveryMode;
  return session.call("click", args);
}

/**
 * Open `chatLabel` if it is not already open.
 *
 * Returns { switched, route, cost, label, box, snapshot }: the last two come from the
 * very snapshot this rung already read, so a caller that needs the composer does not
 * have to read the window again (one driver call, ~200ms - which is 200ms of the
 * "处理中" being late, and reading again also invalidates the tokens it just got).
 */
function ensureConversation(session, target, chatLabel, { settleMs = 1800, allowForegroundSwitch = true } = {}) {
  const wanted = new RegExp(`^\\s*${chatLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i");
  const before = currentConversation(session, target);
  if (wanted.test(before.label)) {
    return { switched: false, route: "already-open", cost: "none", label: before.label, box: before.box, snapshot: before.snapshot };
  }

  let row = elements(before.snapshot).find((el) => isRow(el) && wanted.test(labelOf(el)));
  if (!row) {
    throw new Error(`no conversation row matching ${JSON.stringify(chatLabel)} in the chat list`);
  }

  // Rung 1: the accessibility route. Measured to be accepted and ignored by this
  // client, but it is free and it is the documented first attempt, so it stays.
  let attempt = session.call("click", { ...toTarget(target), element_token: row.element_token });
  if (isStaleToken(attempt)) {
    attempt = reclickRow(session, target, wanted) || attempt;
  }

  // A minimized window refuses every foreground click, so NOTHING that needs another
  // conversation can run while WeChat sits in the taskbar. Measured 2026-10-04: the
  // operator deliberately keeps it minimized, and every caller that had not grown its
  // own restore step failed here - the ack bench died with `could not open …`, and a
  // reply was stranded in the composer as a draft. The restore is the quiet one
  // (SW_SHOWNOACTIVATE), so paying it on this path costs no foreground.
  if (outcome(attempt).failed && isWindowMinimized(attempt)) {
    const restored = session.restoreMinimized(target.pid);
    if (restored?.ok) {
      sleep(400);
      const fresh = elements(session.snapshot(target)).find((el) => isRow(el) && wanted.test(labelOf(el)));
      if (fresh) {
        row = fresh;
      }
      attempt = session.call("click", { ...toTarget(target), element_token: row.element_token });
      if (isStaleToken(attempt)) {
        attempt = reclickRow(session, target, wanted) || attempt;
      }
    }
  }
  sleep(settleMs);
  let now = currentConversation(session, target);
  if (wanted.test(now.label)) {
    return { switched: true, route: "accessibility", cost: "background", label: now.label, box: now.box, snapshot: now.snapshot, outcome: outcome(attempt) };
  }

  // Rung 2: explicit foreground click. This is the rung that actually switches -
  // and it is the ONLY remaining foreground cost in the whole path (150-300ms,
  // measured). With the switch disabled this rung is refused instead: the caller
  // gets a certain failure, and deferring it is safe because nothing was typed.
  if (!allowForegroundSwitch) {
    const refusal = new Error(
      `${JSON.stringify(chatLabel)} is not the open conversation and foreground switching is disabled `
      + "(CYBERBOSS_WECHAT_CUA_NO_FOREGROUND_SWITCH); the reply should be deferred rather than stealing the foreground"
    );
    // Nothing was typed and nothing was sent, so this is a CERTAIN failure - and
    // that flag is the exact condition the delivery layer checks before deferring
    // (deferSystemReply requires deliveryUncertain === false). Measured
    // 2026-10-02: without it the refusal was not deferred and the reply was simply
    // dropped - the window was not stolen, but the user never got an answer.
    refusal.deliveryUncertain = false;
    throw refusal;
  }
  const fresh = elements(session.snapshot(target)).find((el) => isRow(el) && wanted.test(labelOf(el)));
  let forced = session.call("click", { ...toTarget(target), element_token: fresh?.element_token || row.element_token, delivery_mode: "foreground" });
  if (isStaleToken(forced)) {
    forced = reclickRow(session, target, wanted, "foreground") || forced;
  }
  sleep(settleMs);
  now = currentConversation(session, target);
  if (!wanted.test(now.label)) {
    throw new Error(`could not open ${JSON.stringify(chatLabel)} (foreground click refused: ${JSON.stringify(outcome(forced))})`);
  }
  return { switched: true, route: "foreground-click", cost: FOREGROUND_ACTIVATION_COST, label: now.label, box: now.box, snapshot: now.snapshot, outcome: outcome(forced) };
}

/**
 * Type `text` into the message box identified by `box`.
 *
 * The token comes from the caller's most recent snapshot on purpose: a token is
 * only valid until that window is read again (see STALE_TOKEN above), so every
 * attempt is built from the freshest read available at that moment.
 */
function typeInto(session, target, box, text, mode) {
  return session.call("type_text", {
    ...toTarget(target),
    element_token: box.element_token,
    text,
    delivery_mode: mode,
  });
}

/**
 * Write `text` into the composer WITHOUT ever pressing Return.
 *
 * `type_text` is a SendInput keystroke stream, so every "\n" inside it is a real Enter
 * keypress - and Enter is what WeChat uses to SEND. A multi-paragraph reply therefore
 * left the conversation as one message per line, with the blank lines dropped as empty
 * sends, and the composer holding only the final line. Measured 2026-10-14 with a
 * 6-line probe to 文件传输助手: the box ended up holding "PROBE-LINE-6", and the DB
 * showed the middle lines as separate rows.
 *
 * Text that contains a line break goes in through the clipboard instead
 * (CF_UNICODETEXT + Ctrl+V, the same two steps `media.js` uses for attachments), which
 * keeps every newline inside ONE message. The price is focus: paste only works in the
 * foreground, so a multi-line reply costs one foreground moment.
 */
function writeInto(session, target, box, text, mode) {
  if (!String(text).includes("\n")) {
    return typeInto(session, target, box, text, mode);
  }
  const clipped = session.call("clipboard_write", { text: String(text) });
  if (clipped?.__failed || clipped?.supported === false) {
    // Clipboard refused: fall back to the keystroke stream rather than sending nothing.
    return typeInto(session, target, box, text, mode);
  }
  sleep(200);
  return session.call("hotkey", { ...toTarget(target), keys: ["ctrl", "v"], delivery_mode: "foreground" });
}

/**
 * Bring the window back if Windows has it minimized.
 *
 * A minimized window is not writable: the driver refuses foreground delivery with
 * `window_minimized`, and its snapshots go stale immediately, so the reader still
 * works while every write fails (measured 2026-10-01 - WeChat sat in the taskbar
 * and the whole write path stopped, with `stale_element_token` as the only clue).
 * Restoring costs one foreground activation, and it is only paid after a refusal,
 * never on the happy path.
 */
function bringWindowForward(session, target) {
  return outcome(session.call("bring_to_front", toTarget(target)));
}

/** The message box from a fresh snapshot, or null if this view has none. */
function boxNow(session, target) {
  return currentConversation(session, target).box || null;
}

/**
 * Text this process typed into a conversation's message box but could not confirm
 * sending (chat label -> text).
 *
 * Why this exists: the send ladder can end with our own text still sitting unsent
 * in the composer - measured 2026-10-01, when a `press_key` refusal on a busy
 * window left the injected text in the box. The next send then finds a non-empty
 * box, and the honest choices are "type over it" (mangles the message) or "refuse
 * forever" (the bot goes mute after one bad press). Neither is acceptable, so the
 * box is treated as a workspace with an owner:
 *
 *   - text WE left behind: cleared, because we know exactly what it is;
 *   - any other text: never touched - the operator may be typing - and the send
 *     fails with the text quoted back, so it is visible instead of silent.
 *
 * This is process-local on purpose: what another process left behind is *unknown*
 * text, and unknown text is exactly what must not be destroyed.
 */
const leftovers = new Map();

/**
 * Where our own unsent text is remembered BETWEEN RUNS.
 *
 * Process-local memory was the difference between "one bad press" and "this person
 * never hears from the bot again": measured 2026-10-04, a reply was left in Azzy's
 * composer, the daemon was restarted several times, and after each restart the
 * leftover was unknown text - so every send to that chat refused (`refusing to type
 * over it`) and the channel stayed mute for hours, with one warn line as the only
 * trace. Persisting OUR OWN text keeps it recognisable across restarts.
 */
const LEFTOVER_FILE = process.env.CYBERBOSS_CUA_LEFTOVER_FILE
  || (process.env.CYBERBOSS_STATE_DIR ? path.join(process.env.CYBERBOSS_STATE_DIR, "cua-unsent-text.json") : "");

function loadLeftovers() {
  if (!LEFTOVER_FILE) {
    return new Map();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(LEFTOVER_FILE, "utf8"));
    return new Map(Object.entries(parsed && typeof parsed === "object" ? parsed : {}));
  } catch {
    return new Map();
  }
}

function saveLeftovers() {
  if (!LEFTOVER_FILE) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(LEFTOVER_FILE), { recursive: true });
    const serializable = Object.fromEntries([...leftovers].filter(([, text]) => text));
    fs.writeFileSync(LEFTOVER_FILE, `${JSON.stringify(serializable, null, 2)}\n`, "utf8");
  } catch {
    /* a leftover that cannot be persisted still works for this run */
  }
}

for (const [chat, text] of loadLeftovers()) {
  leftovers.set(chat, text);
}

function leftoverFor(chatLabel) {
  return leftovers.get(chatLabel) || "";
}

function rememberLeftover(chatLabel, text) {
  leftovers.set(chatLabel, text);
  saveLeftovers();
}

function forgetLeftover(chatLabel) {
  leftovers.delete(chatLabel);
  saveLeftovers();
}

/**
 * Which keystroke SENDS a message in this client.
 *
 * WeChat sends on `enter` by default, but it can be configured to need `ctrl+enter` - and the
 * operator switched this client that way on 2026-10-14 ("单回车则为换行，发送改成 ctrl+enter").
 * That single setting changes both halves of the ladder below:
 *
 *   * a bare Return no longer sends; it INSERTS A NEWLINE, so every rung that used to deliver
 *     "Return" would leave the reply sitting in the composer (which is exactly how the input box
 *     piles up leftovers), and
 *   * the send rung has to deliver the chord instead.
 *
 * The chord is therefore read from one place (`CYBERBOSS_CUA_SEND_CHORD`, or the caller's own
 * `sendChord`) and used by every "deliver Return" rung. Measured 2026-10-14: with `ctrl+enter`
 * configured, `WM_KEYDOWN VK_RETURN` alone (the old zero-foreground rung) appended a newline and
 * sent nothing - and the rung's own "the composer changed" check called that a success, so the
 * text stayed behind as a draft while the ladder reported a send.
 *
 * The default is WeChat's factory setting (`enter`), so an unconfigured deployment keeps the
 * behaviour it had; this deployment sets the variable in `.env`.
 */
function parseSendChord(value) {
  const parts = String(value ?? "").trim().toLowerCase().split("+").map((item) => item.trim()).filter(Boolean);
  const key = parts.pop() || "enter";
  const modifiers = [];
  for (const part of parts) {
    const normalized = part === "control" ? "ctrl" : part;
    if (!["ctrl", "shift", "alt", "win"].includes(normalized)) {
      throw new Error(`CYBERBOSS_CUA_SEND_CHORD has an unknown modifier ${JSON.stringify(part)}`);
    }
    if (!modifiers.includes(normalized)) modifiers.push(normalized);
  }
  const normalizedKey = key === "enter" ? "return" : key;
  return {
    key: normalizedKey,
    modifiers,
    // The vocabulary the driver's `hotkey` tool uses.
    hotkeyKeys: [...modifiers, key],
    plainReturn: normalizedKey === "return" && modifiers.length === 0,
    label: [...modifiers, key].join("+"),
  };
}

/** The chord in force for this call: the caller's own, else the configured one. */
function resolveSendChord(override) {
  if (override) {
    return typeof override === "string" ? parseSendChord(override) : override;
  }
  return parseSendChord(process.env.CYBERBOSS_CUA_SEND_CHORD || "enter");
}

/** Does the composer still hold `text` (a trailing break does not count - see `sendVerdict`)? */
function composerHoldsText(value, text) {
  return String(value ?? "").replace(/[\r\n]+$/, "") === text;
}

/**
 * Send one text message to `chatLabel`.
 *
 * @returns {{ok: boolean, verify: string, steps: object[]}}
 *   `verify` is how the send was confirmed: the conversation's preview row must
 *   show the text. Returns ok:false rather than throwing when the send cannot be
 *   confirmed, because the caller (the bot) has to decide about retrying.
 */
/**
 * Zero-foreground return: deliver the key with a SYNCHRONOUS window message.
 *
 * Why this exists as its own rung
 * ------------------------------
 * Every other rung costs a foreground steal: the newline (`type_text "\n"`) holds the
 * foreground for ~125ms, the send-button click ~124ms plus ~1.9s of call time, and the
 * mode-less press is worse than useless (it reports success and sends nothing). A
 * synchronous `SendMessageW(WM_KEYDOWN/WM_KEYUP, VK_RETURN)` goes straight to the window
 * procedure; WeChat 4.x is a single-HWND Qt window, so Qt routes the key to its own
 * focused widget and never checks whether the window is foreground.
 *
 * Measured 2026-10-12 on WeChat 4.1.11.55: the composer emptied and an in-process
 * observer of the protobuf serialize core captured `SendMsgRequestNew` carrying the
 * exact text, while `GetForegroundWindow()` was a different window. The same day, the
 * driver's own background click on the send button was accepted by UIA and ignored by
 * WeChat - the composer kept the text - which is why this rung is a window message and
 * not a driver delivery mode.
 *
 * Overrides: set `session.sendReturnViaWindowMessage` to inject one (tests), or
 * `CYBERBOSS_CUA_WINDOW_MESSAGE=off` to take this rung out entirely.
 */
const WINDOW_MESSAGE_HELPER = process.env.CUA_WINDOW_MESSAGE_HELPER
  || path.join(__dirname, "..", "..", "..", "scripts", "windows", "sendmessage-key.ps1");
const WINDOW_MESSAGE_DISABLED = /^(off|0|false)$/i.test(process.env.CYBERBOSS_CUA_WINDOW_MESSAGE || "");

function defaultSendReturnViaWindowMessage(pid, { modifiers = [] } = {}) {
  try {
    const args = [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", WINDOW_MESSAGE_HELPER, "-TargetPid", String(pid), "-Vk", "13",
    ];
    if (modifiers.length) {
      // The chord the client is configured to send with. Sent as one synchronous
      // window-message sequence (VK_CONTROL down, Return down/up, VK_CONTROL up): a bare
      // Return on a Ctrl+Enter client inserts a newline instead of sending (measured
      // 2026-10-14), so without this the rung leaves the reply in the composer.
      args.push("-Modifiers", modifiers.join(","));
    }
    const out = execFileSync("powershell.exe", args, {
      encoding: "utf8", windowsHide: true, timeout: 20000,
    });
    const text = String(out).trim();
    return { ok: true, output: text, wechatForeground: /wechat_foreground=True/.test(text) };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error).slice(0, 200) };
  }
}

/** Shape a window-message result like a driver answer, for `outcome()`. */
function windowMessageRung(result) {
  return {
    route: "window-message",
    delivery: { mode: "background" },
    effect: result.wechatForeground ? "foreground" : "background",
    verified: true,
  };
}

function sendMessage(target, chatLabel, text, { session = new CuaSession(), settleMs = 1800, requireForegroundType = false, allowForegroundSwitch = true, sendChord = null } = {}) {
  const chord = resolveSendChord(sendChord);
  const steps = [];
  // Every step carries its own wall-clock offset: without it, a 7-second send looks
  // like one opaque number and the only way to find the cost is to guess (which is
  // how the MCP transport, the fixed settles and the send route were all found).
  const startedAtMs = Date.now();
  const pushStep = (entry) => { steps.push({ ...entry, ms: Date.now() - startedAtMs }); };

  // A minimized window is restored BEFORE anything else. Reacting to refusals was not
  // enough: measured 2026-10-04 on this desktop, a minimized WeChat answers a
  // foreground click with `effect: unverifiable` rather than a refusal, so the switch
  // to the wanted conversation silently did nothing and the reply was typed into
  // whatever chat happened to be open (`the message box already holds unsent text`).
  // The restore is the quiet one (SW_SHOWNOACTIVATE): no foreground change.
  //
  // Only for a session that can answer the question: a caller that injected its own
  // transport either implements `windowMinimized` or is left alone.
  const minimized = typeof session.windowMinimized === "function"
    && session.windowMinimized(target.pid) === true;
  if (minimized) {
    const restored = session.restoreMinimized(target.pid);
    pushStep({
      step: "unminimize-before-send",
      outcome: { failed: !restored?.ok, reason: restored?.ok ? "no-activate-restore" : "restore-failed", detail: restored?.error || "" },
    });
    if (restored?.ok) {
      minimizedCache.set(String(target.pid), { at: Date.now(), value: false });
      sleep(400);
    }
  }

  const opened = ensureConversation(session, target, chatLabel, { settleMs, allowForegroundSwitch });
  steps.push({ step: "open", ...opened });

  // The composer comes from the snapshot `ensureConversation` already read: reading the
  // window again costs a driver call AND invalidates the token we are about to use.
  let conv = opened.box
    ? { label: opened.label, box: opened.box, snapshot: opened.snapshot }
    : currentConversation(session, target);
  if (!conv.box) throw new Error("no message box after opening the conversation");

  const draft = String(conv.box.value ?? "");
  if (draft && draft !== leftoverFor(chatLabel)) {
    // Not from this process, so it is unknown text - the operator may be typing, and
    // it must not be destroyed. The one exception is a WeChat DRAFT that the
    // conversation list shows as ours: measured 2026-10-04, a reply of ours was
    // stranded in Azzy's composer by a minimized-window refusal, and "never touch
    // unknown text" turned that into hours of silence - every later send to that chat
    // refused (`refusing to type over it`) and nobody was told. Sending it is the
    // only option that is both honest (the text is ours, verbatim) and useful.
    const stranded = strandedDraftFor(conv.snapshot, chatLabel);
    if (stranded) {
      if (draftLooksLikeOurs(stranded, conv.box?.value)) {
        const pushed = deliverDraft(session, target, conv, { pushStep });
        pushStep({
          step: "send-stranded-draft",
          text: stranded.text.slice(0, 60),
          deliverable: true,
          outcome: outcome(pushed.res),
          sent: pushed.sent,
        });
        if (pushed.sent) {
          conv = pushed.conv;
        }
      } else {
        // Residue from a reply that belonged to another conversation. Pushing it would
        // put a stray message in front of a human, so it is dropped - and recorded,
        // because "the writer typed into the wrong chat" is something the operator
        // needs to be able to see.
        const residue = String(conv.box?.value ?? "");
        if (residue) {
          const dropped = session.call("set_value", { ...toTarget(target), element_token: conv.box.element_token, value: "" });
          pushStep({ step: "drop-stray-draft", text: residue.slice(0, 60), deliverable: false, outcome: outcome(dropped) });
          sleep(300);
          conv = currentConversation(session, target);
        }
      }
    }
  }
  if (String(conv.box?.value ?? "")) {
    const stillThere = String(conv.box.value);
    if (stillThere !== leftoverFor(chatLabel)) {
      return {
        ok: false,
        verify: `the message box already holds unsent text (${JSON.stringify(stillThere.slice(0, 60))}); refusing to type over it`,
        steps,
      };
    }
    const cleared = session.call("set_value", { ...toTarget(target), element_token: conv.box.element_token, value: "" });
    steps.push({ step: "clear-leftover", text: stillThere.slice(0, 60), outcome: outcome(cleared) });
    sleep(300);
    conv = currentConversation(session, target);
    if (!conv.box) throw new Error("the message box disappeared while clearing our own unsent text");
  }

  let typed = writeInto(session, target, conv.box, text, requireForegroundType ? "foreground" : "background");
  let firstAttempt = null;
  // A settle, not a wait for the text to travel: the UIA write is confirmed
  // synchronously (`effect: confirmed` + `value_readback`), so every millisecond here
  // is a millisecond of the 处理中 being late (measured 2026-10-02).
  sleep(80);
  conv = currentConversation(session, target);
  if (String(conv.box?.value ?? "") !== text) {
    // Two different failures land here and both want the same cure - a NEW token:
    // the write was refused (typically `stale_element_token`, since anything that
    // read this window in the meantime invalidated ours), or the surface ignored a
    // background write. Retrying with the token we already know is dead would just
    // reproduce the refusal, so the retry is built from a snapshot taken after the
    // refusal - and if the window is minimized, it is restored first.
    firstAttempt = outcome(typed);
    if (firstAttempt.reason === "window_minimized") {
      // A minimized window has to be restored before it can be typed into, and there
      // ARE two ways to do it - they differ in exactly the thing the operator cares
      // about:
      //
      //   bring_to_front          raises WeChat AND leaves it in front (the "the bot
      //                           popped my window up" complaint)
      //   ShowWindow(SW_SHOWNOACTIVATE)
      //                           restores the window at its previous size without
      //                           touching the foreground. Measured 2026-10-02 twice:
      //                           the foreground pid is identical before and after.
      //
      // So the policy is no longer "refuse and defer": the window is restored the
      // quiet way and the send continues. Refusing used to make the whole channel
      // mute for as long as the user kept WeChat in the taskbar (measured
      // 2026-10-02: the operator minimized it and no reply or 处理中 could go out).
      const restored = session.restoreMinimized(target.pid);
      pushStep({ step: "unminimize", outcome: { failed: !restored.ok, reason: restored.ok ? "no-activate-restore" : "restore-failed", detail: restored.error || "" } });
      if (!restored.ok) {
        pushStep({ step: "type", landed: false, outcome: outcome(typed), firstAttempt });
        return {
          ok: false,
          verify: "the WeChat window is minimized and could not be restored without stealing focus (the reply will be retried)",
          steps,
        };
      }
      conv = currentConversation(session, target);
      if (conv.box) {
        typed = writeInto(session, target, conv.box, text, "foreground");
        sleep(250);
        conv = currentConversation(session, target);
      }
    } else if (conv.box) {
      typed = writeInto(session, target, conv.box, text, "foreground");
      sleep(250);
      conv = currentConversation(session, target);
    }
  }
  const landed = String(conv.box?.value ?? "") === text;
  pushStep({ step: "type", landed, outcome: outcome(typed), ...(firstAttempt ? { firstAttempt } : {}) });
  if (!landed) {
    // The composer holds something that is not our text. After a minimized-window
    // restore that is the common shape: the driver's writes land partially or not at
    // all (measured 2026-10-04: `type_text` took 12.5s after a restore, and the box
    // ended up with `处理中处理中…` from repeated attempts). Nothing may be appended to
    // that pile - say so, so the caller defers and retries with a clean box.
    const residue = String(conv.box?.value ?? "");
    if (residue && residue !== text) {
      return {
        ok: false,
        verify: `the composer holds ${JSON.stringify(residue.slice(0, 60))} instead of our text; `
          + "refusing to send a mixed message",
        steps,
        certainNotSent: true,
      };
    }
    // Nothing was typed, so nothing can have been sent: say so, because the caller's
    // deferral logic keys on this flag and otherwise drops the reply as "uncertain".
    return { ok: false, verify: "text never reached the message box", steps, certainNotSent: true };
  }

  // Persist "this composer holds OUR text" NOW, before the first attempt to send it.
  //
  // Measured 2026-10-09: the record used to be written only on the failure path (after
  // the send verdict), so a process that died between the write landing and that verdict
  // - a restart, a killed daemon, a crash - left 72 characters in the composer that the
  // next process could not identify. Unknown text is treated as the operator's and is
  // never typed over, which turns one stranded draft into a chat that is mute until
  // somebody clears it by hand (`scripts/cua-rescue-draft.js <chat> --clear`). The
  // record is dropped again the moment the composer lets the text go (see the tail of
  // this function), so the cost of the earlier write is one file write per reply.
  rememberLeftover(chatLabel, text);

  /**
   * Deliver the RETURN for a composer that already holds our text.
   *
   * Four routes were measured on 2026-10-02 (50ms foreground sampling, another window
   * parked in front), and they differ in exactly what the operator complained about:
   *
   *   press_key (no delivery mode)   PostMessage(WM_KEYDOWN) to the window. WeChat
   *                                  ignores it: the driver answers "✅ sent", the text
   *                                  stays in the composer.
   *   press_key (foreground)         SendInput: it DOES send, and it never gives the
   *                                  foreground back - WeChat was still in front 10.5s
   *                                  later, with the user's window behind it.
   *   click on the composer's 发送    sends, and the driver returns the focus after
   *                                  ~124ms - but the call itself costs ~1.9s.
   *   type_text "\n" (foreground)    SendInput of one newline: sends, 146ms per call,
   *                                  and WeChat held the foreground for 125ms.
   *
   * So the chord is primary (a window message for the zero-foreground case, a real
   * `hotkey` when the window message is swallowed), the button is the route that works
   * whatever the keystroke setting is, and the mode-less press is never used because
   * "reported sent, still in the box" is the worst of the four.
   *
   * The bare-newline rung (`type_text "\n"`) exists only for a client configured to send
   * on Enter: on a Ctrl+Enter client a Return is a NEWLINE, so typing one would append a
   * break to the composer and send nothing (measured 2026-10-14).
   */
  function deliverReturn(snapshotForButton, { skipNewline = false, skipWindowMessage = false } = {}) {
    const box = elements(snapshotForButton).find(isEdit);

    // Zero-foreground rung first, and only for a client whose Enter sends.
    //
    // A synchronous WM_KEYDOWN reaches Qt's own focused widget without the window being
    // foreground (measured 2026-10-12: composer emptied, wire observer saw the exact text,
    // GetForegroundWindow was elsewhere) - but ONLY for a bare Return. Qt computes a key
    // event's modifiers from the keyboard state, not from the messages it receives, so a
    // message-level `VK_CONTROL` down does not turn the Return into Ctrl+Enter. Measured live
    // on 2026-10-14 with this client configured to Ctrl+Enter: the helper reported success
    // (`vk=13 modifiers=ctrl`), the composer gained a newline, and nothing was sent. That is
    // worse than useless - it edits the message it was supposed to send - so on a chord with
    // modifiers the ladder starts at the rung that can actually deliver it.
    if (!WINDOW_MESSAGE_DISABLED && !skipWindowMessage && chord.plainReturn) {
      const deliver = typeof session.sendReturnViaWindowMessage === "function"
        ? session.sendReturnViaWindowMessage
        : defaultSendReturnViaWindowMessage;
      const viaWindow = deliver(target.pid, { modifiers: chord.modifiers });
      if (viaWindow && viaWindow.ok) {
        const probe = currentConversation(session, target);
        // "The composer changed" is not enough: on a Ctrl+Enter client a bare Return
        // APPENDS A NEWLINE, which changes the value while sending nothing. The rung
        // counts only when the box no longer holds our text.
        if (!composerHoldsText(probe.box?.value, text)) {
          return { via: "background-window-message", res: windowMessageRung(viaWindow) };
        }
        // Swallowed by a minimized/unfocused window: fall through to the rungs that
        // always worked, rather than leaving an unsent draft behind.
      }
      // A helper that could not even run (missing script, no PowerShell, no window)
      // is not a reason to give up either: same fall-through.
    }
    // A real chord, delivered through the driver: `hotkey` does the SendInput +
    // brief-foreground-swap dance the driver documents, so it costs one foreground
    // moment and it is the rung that works when a window message is ignored. It is
    // deliberately ahead of the button click because a reply is one call, not two
    // (each call re-reads the window and invalidates the composer token).
    if (chord.modifiers.length && typeof session.call === "function") {
      const res = session.call("hotkey", {
        ...toTarget(target), keys: chord.hotkeyKeys, delivery_mode: "foreground",
      });
      const probe = currentConversation(session, target);
      if (!composerHoldsText(probe.box?.value, text)) {
        return { via: `foreground-hotkey:${chord.label}`, res };
      }
    }
    // The newline rung, only for a client whose Enter sends.
    if (!skipNewline && box && chord.plainReturn) {
      return {
        via: "foreground-newline",
        res: session.call("type_text", {
          ...toTarget(target), element_token: box.element_token, text: "\n", delivery_mode: "foreground",
        }),
      };
    }
    const button = elements(snapshotForButton).find((el) => labelOf(el) === "发送");
    if (button) {
      let res = session.call("click", {
        ...toTarget(target), element_token: button.element_token, delivery_mode: "foreground",
      });
      if (isStaleToken(res)) {
        const fresh = currentConversation(session, target);
        const retryButton = elements(fresh.snapshot).find((el) => labelOf(el) === "发送");
        if (retryButton) {
          res = session.call("click", {
            ...toTarget(target), element_token: retryButton.element_token, delivery_mode: "foreground",
          });
        }
      }
      return { via: "send-button-click", res };
    }
    return {
      via: "foreground-return",
      res: session.call("press_key", {
        ...toTarget(target),
        element_token: box?.element_token,
        key: "return",
        ...(chord.modifiers.length ? { modifiers: chord.modifiers } : {}),
        delivery_mode: "foreground",
      }),
    };
  }

  let sent = deliverReturn(conv.snapshot);
  let pressRetryFrom = null;
  let skippedRepress = false;
  const pressRefusal = outcome(sent.res);
  // A minimized window refuses the delivery for the same reason it refuses the
  // typing - and the cure is the same one the typing step already uses: restore it
  // with SW_SHOWNOACTIVATE (no foreground change) and deliver again. Missing here,
  // this was not a near-miss: measured 2026-10-04, a reply was typed into Azzy's
  // composer, the Return was refused because the window sat in the taskbar, and the
  // text stayed there as a WeChat DRAFT. The operator saw no answer for hours, and
  // every later send to that chat refused to type over the leftover, so the channel
  // went mute for that person.
  if (pressRefusal.failed && isWindowMinimized(sent.res)) {
    pressRetryFrom = pressRefusal;
    const restored = session.restoreMinimized(target.pid);
    pushStep({
      step: "unminimize-send",
      outcome: { failed: !restored.ok, reason: restored.ok ? "no-activate-restore" : "restore-failed", detail: restored.error || "" },
    });
    if (restored.ok) {
      sleep(250);
      conv = currentConversation(session, target);
      if (conv.box && String(conv.box.value ?? "") === text) {
        sent = deliverReturn(conv.snapshot);
      } else {
        // The text left the composer while the window was coming back: it either went
        // out after all (a re-press would duplicate it) or it vanished. The verdict
        // below decides; this only stops the blind re-press.
        skippedRepress = true;
      }
    }
  }
  if (!skippedRepress && outcome(sent.res).failed
    && (isStaleToken(sent.res) || isWindowMinimized(sent.res))) {
    // The delivery was refused, so the message did not go out. Whether to try again
    // depends on the box, not on optimism: text still there = nothing was sent, empty
    // box = it went out and only our view is stale, so sending again would duplicate
    // it. Verification below decides, not this branch.
    pressRetryFrom = pressRetryFrom || pressRefusal;
    conv = currentConversation(session, target);
    if (conv.box && String(conv.box.value ?? "") === text) {
      sent = deliverReturn(conv.snapshot);
    } else {
      skippedRepress = true;
    }
  }
  pushStep({
    step: "send",
    via: sent.via,
    outcome: outcome(sent.res),
    ...(pressRetryFrom ? { firstAttempt: pressRetryFrom } : {}),
    ...(skippedRepress ? { skippedRepress } : {}),
  });
  // SendInput sends synchronously and the composer empties the moment it returns, but
  // the chat-list preview repaints a moment later. Poll for it instead of judging on one
  // read: measured 2026-10-02 a delivered reply came back "unverified" because the single
  // check ran before the repaint, and an unverified send is exactly what the caller must
  // not record as delivered... nor may it retry it (that would duplicate).
  sleep(250);
  let after = session.snapshot(toTarget(target));
  let verdict = sendVerdict(after, text);
  const verdictDeadline = Date.now() + 1500;
  while (!verdict.ok && !verdict.boxHoldsText && Date.now() < verdictDeadline) {
    sleep(180);
    after = session.snapshot(toTarget(target));
    verdict = sendVerdict(after, text);
  }
  if (!verdict.ok && verdict.boxHoldsText) {
    // Whatever route ran, the box is the judge: text still in it means nothing was
    // sent, so trying once more cannot duplicate anything. This is also the path that
    // saved the old mode-less press, which reported success and sent nothing.
    const again = deliverReturn(after, { skipNewline: true });
    pushStep({ step: "send-again", via: again.via, outcome: outcome(again.res) });
    sleep(400);
    after = session.snapshot(toTarget(target));
    verdict = sendVerdict(after, text);
  }
  const ok = verdict.ok;
  // Remember / forget OUR OWN unsent text. It was already recorded when the write
  // landed (see above); here it is either refreshed (the text is still in the composer,
  // so the next attempt may clear it) or dropped (the composer let go of it, which is
  // what WeChat does when it sends - keeping the record would leave a stale "this text
  // is ours" claim around for a later, identical message).
  if (ok || verdict.boxEmpty) {
    forgetLeftover(chatLabel);
  } else {
    rememberLeftover(chatLabel, text);
  }
  // A send that ends with our text still in the box must not LEAVE it there.
  //
  // The operator's 2026-10-14 report has this as its third item ("清理输入框中多余消息"), and the
  // mechanism is the one measured the same day: on a client configured to send with Ctrl+Enter a
  // bare Return is a newline, so every failed rung appends a break or leaves the whole reply
  // behind. Nothing is lost by clearing it - the caller still gets `certainNotSent: true` and
  // retries the reply - while a box that keeps our text is what makes the NEXT send refuse to
  // type over it ("the message box already holds unsent text").
  let leftoverCleared = false;
  if (!ok && verdict.boxHoldsText) {
    const current = currentConversation(session, target);
    const box = current.box;
    if (box && composerHoldsText(box.value, text)) {
      const res = session.call("set_value", { ...toTarget(target), element_token: box.element_token, value: "" });
      const after = currentConversation(session, target);
      leftoverCleared = !String(after.box?.value ?? "");
      pushStep({
        step: "clear-unsent-text",
        text: text.slice(0, 60),
        outcome: outcome(res),
        cleared: leftoverCleared,
      });
      if (leftoverCleared) forgetLeftover(chatLabel);
    }
  }
  return {
    ok,
    // `verified` is the STRONGER claim (the preview row showed our text); `ok` only says
    // the composer let go of it, which is what WeChat does when it sends. (`seen` is the
    // row label, not a boolean - comparing it to `true` silently reported every delivery
    // as unverified.)
    verified: Boolean(verdict.seen),
    // `certainNotSent` is the proof the deferral path needs: our text is still sitting
    // in the composer, so it never left. Without it the caller sees an unconfirmed send,
    // calls it uncertain, and drops the reply instead of retrying it - measured twice on
    // 2026-10-02 (`failed / delivery_uncertain`, user got nothing, and no log line).
    certainNotSent: verdict.boxHoldsText === true,
    // True when an unconfirmed send's text was removed from the composer again, i.e. the
    // input box the operator looks at is left clean (and `certainNotSent` stays true).
    leftoverCleared,
    verify: verdict.seen ? `preview row: ${JSON.stringify(verdict.seen.slice(0, 60))}` : "the text never appeared in any preview row",
    steps,
  };
}

/**
 * Is there a WeChat draft of OURS sitting in `chatLabel`'s composer?
 *
 * The conversation list labels such a row `[草稿]` and repeats the text, which is
 * how a draft is told apart from someone mid-typing (a live composer has no row
 * marker). Returns `{ text, fromPreview }` or null.
 *
 * `fromPreview` is the part that decides what to DO with it. A draft whose text is
 * the chat's LAST message is our own unsent reply (we typed it, never delivered it,
 * and WeChat kept it) - pushing it is right. A draft whose text is anything else is
 * residue from a reply that belonged to a DIFFERENT conversation (measured
 * 2026-10-04: `[图片]` was stranded in Azzy's box by a send meant for someone else) -
 * sending that would put a stray message in front of a human, so it must be dropped
 * instead.
 *
 * It reads the snapshot the caller already has: another `get_window_state` would
 * cost a driver call AND invalidate the composer token we are about to use.
 */
function strandedDraftFor(snapshotForRows, chatLabel) {
  const wanted = new RegExp(`^\\s*${String(chatLabel).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
  const row = elements(snapshotForRows)
    .filter(isRow)
    .map(labelOf)
    .find((label) => wanted.test(label) && /\[草稿\]/.test(label));
  if (!row) {
    return null;
  }
  const raw = String(row).split("\n").map((line) => line.trim()).filter(Boolean);
  const index = raw.findIndex((line) => /\[草稿\]/.test(line));
  if (index < 0) {
    return null;
  }
  // The row is `peer / [preview] / [草稿] / text / time`, and which of the middle lines
  // exist depends on the chat: a conversation whose last message was never delivered
  // has NO preview line - measured 2026-10-04 the real row was
  // `文件传输助手 / [草稿] / [矩阵4 …] / 15:27`, i.e. `[草稿]` came second. So each
  // line is classified rather than counted: everything before the marker that is not
  // the peer is the preview, everything after it that is not a time is the draft.
  // The time is a line of its own and must never be taken for part of the draft.
  const isTime = (line) => /^(\d{1,2}:\d{2}|\d{1,2}\/\d{1,2}|昨天|星期[一二三四五六日]|周[一二三四五六日]|.{0,6}\d{1,2}月\d{1,2}日.*)$/u.test(line);
  const before = raw.slice(1, index).filter((line) => !isTime(line));
  const after = raw.slice(index + 1).filter((line) => !isTime(line));
  const preview = before.join("\n").trim();
  const draft = after.join("\n").replace(/\[草稿\]/g, "").trim();
  return { text: draft, preview };
}

/**
 * Is this draft OUR unsent reply, or residue from a reply meant for another chat?
 *
 * Two independent signals, either of which is enough:
 *
 *   * the composer holds the same text the chat list saved as the draft - i.e. this
 *     conversation is the one it was written for;
 *   * the draft text equals the chat's last delivered message - what the old writer
 *     left behind was a copy of the row's own preview (measured 2026-10-04:
 *     柳毓琳's row read `[草稿] 处理中`, and `处理中` was that row's preview).
 *
 * `[图片]` appended to the row's `[图片]` preview might satisfy the second signal by
 * accident, but pushing a picture placeholder is harmless next to leaving a real reply
 * stranded for hours. Residue that matches NEITHER (a reply written for another chat)
 * is dropped instead of sent.
 */
function draftLooksLikeOurs(draft, boxValue) {
  if (!draft || !draft.text) {
    return false;
  }
  // A picture or voice draft is a placeholder, not text: the composer holds U+FFFC (or
  // literally `[图片]`) and the row repeats it. There is no way to tell whose it is, and
  // a stray picture in front of a human is worse than a broken one, so it is never
  // pushed - it gets dropped. (`[图片]` was exactly the state found in Azzy's chat on
  // 2026-10-04.)
  if (isPlaceholderText(draft.text)) {
    return false;
  }
  const value = String(boxValue ?? "").replace(/[\r\n]+$/, "").trim();
  if (value && !isPlaceholderText(value) && value === draft.text) {
    return true;
  }
  const preview = String(draft.preview ?? "").trim();
  if (preview) {
    return preview === draft.text;
  }
  // No preview line at all means the chat's last message was never delivered - which is
  // exactly what an unsent reply looks like (`[草稿]` right after the peer's name). The
  // composer holding something for THIS conversation is then proof enough: WeChat wrote
  // that draft here, and the alternative is refusing forever.
  return Boolean(value);
}

/** Is this text a media placeholder rather than something a person typed? */
function isPlaceholderText(value) {
  const text = String(value ?? "").trim();
  if (!text) {
    return false;
  }
  return /^(?:\[[^\]]{1,8}\]|\uFFFC+)$/u.test(text);
}

/**
 * Deliver whatever is in the composer, then report what the box says afterwards.
 *
 * Used for a stranded draft: the Return is the same route the ladder uses, and the
 * box is the judge. A minimized window is restored the quiet way and the Return is
 * tried once more - that refusal is exactly how the draft got stranded in the first
 * place, so repeating it without the restore would only reproduce the incident.
 */
function deliverDraft(session, target, conv, { pushStep = () => {} } = {}) {
  const text = String(conv.box?.value ?? "");
  if (!text) {
    return { sent: false, res: null, conv };
  }
  let res = session.call("type_text", {
    ...toTarget(target), element_token: conv.box.element_token, text: "\n", delivery_mode: "foreground",
  });
  if (outcome(res).failed && isWindowMinimized(res)) {
    const restored = session.restoreMinimized(target.pid);
    pushStep({
      step: "unminimize-draft",
      outcome: { failed: !restored.ok, reason: restored.ok ? "no-activate-restore" : "restore-failed", detail: restored.error || "" },
    });
    if (restored.ok) {
      sleep(250);
      const fresh = currentConversation(session, target);
      if (String(fresh.box?.value ?? "") === text) {
        res = session.call("type_text", {
          ...toTarget(target), element_token: fresh.box.element_token, text: "\n", delivery_mode: "foreground",
        });
      }
    }
  }
  sleep(350);
  const after = currentConversation(session, target);
  return { sent: String(after.box?.value ?? "") !== text, res, conv: after };
}

/**
 * Is the WeChat window minimized right now? (Answer cached for a moment.)
 *
 * Asking costs one driver call, so it is memoised: `sendMessage` asks before it does
 * anything, and the value cannot change under our feet mid-send without Windows
 * telling the user about it first.
 */
const minimizedCache = new Map();
function windowIsMinimized(session, pid) {
  const key = String(pid || "");
  const cached = minimizedCache.get(key);
  if (cached && Date.now() - cached.at < 400) {
    return cached.value;
  }
  let value = false;
  try {
    value = findWeChatWindow(session).minimized === true;
  } catch {
    value = false;
  }
  minimizedCache.set(key, { at: Date.now(), value });
  return value;
}

/** What the window says about a send: the row that proves it, and the composer. */
function sendVerdict(snap, text) {  const rows = elements(snap).filter(isRow).map(labelOf);
  const probe = text.slice(0, Math.min(16, text.length));
  const seen = rows.find((label) => label.includes(probe));
  const boxValue = String(elements(snap).find(isEdit)?.value ?? "");
  // Trailing newlines are ignored on purpose: when Enter is configured not to send,
  // the composer holds `text\n` and that is exactly the state the retry exists for.
  const held = boxValue.replace(/[\r\n]+$/, "");
  return {
    seen,
    boxEmpty: !boxValue,
    boxHoldsText: held === text,
    ok: Boolean(seen) && !boxValue,
  };
}

module.exports = {
  CuaSession,
  toTarget,
  FOREGROUND_ACTIVATION_COST,
  FOCUS_CAPABLE_TOOLS,
  findWeChatWindow,
  currentConversation,
  ensureConversation,
  sendMessage,
  outcome,
  isSessionEnded,
  isStaleToken,
  isDriverUnavailable,
  isWindowMinimized,
  labelOf,
  elements,
  // The send chord, for tests and for callers that want to reason about it explicitly.
  parseSendChord,
  composerHoldsText,
};
