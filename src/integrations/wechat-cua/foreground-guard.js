"use strict";

/**
 * Give the foreground back after a CUA foreground delivery.
 *
 * ## Why this exists
 *
 * The CUA write path has to spend real foreground on two things: switching to a chat
 * that is not open (a foreground click) and pressing Return to send (a foreground
 * newline). The driver is *supposed* to hand the foreground back after each of those,
 * and on 0.31.0 it usually does - measured 2026-10-01: a switch held it 151/313/252ms
 * and gave it back, a send held it 125ms and gave it back.
 *
 * "Usually" is the problem. The same driver, same calls, produced three different
 * outcomes in one 2026-10-06 session: two rounds with a 131/136ms activation that was
 * returned, three rounds with no activation at all, and one round where WeChat took
 * the foreground and **still had it 15s later**. Upstream tracks this as
 * [trycua/cua#2206](https://github.com/trycua/cua/issues/2206) ("foreground delivery
 * as action-scoped activation with guaranteed restoration"); this machine runs
 * `cua-driver 0.31.0`, which predates the 0.33.1 line that work landed in. The
 * operator's report - "sometimes Cua does not restore the original window focus" - is
 * that gap.
 *
 * The retired UIA bridge solved the same problem in its own process
 * (`restore_foreground_window` / `foreground_return`, 2026-09-17): remember the
 * foreground before driving the client, give it back afterwards, best effort, never
 * failing the reply. This module is that discipline for the CUA channel, so the
 * guarantee stops depending on a driver behaviour we cannot verify.
 *
 * ## Contract
 *
 *   - `begin()` remembers the current foreground window and returns a token (or null).
 *   - `endIfStolen(token, ownerPid)` gives it back **only if** the foreground is now
 *     owned by `ownerPid` - the client we just drove. If the user clicked another
 *     application during those 150-300ms, the foreground is theirs and is left alone.
 *   - Nothing here ever throws into a send: an unavailable helper means "no guard",
 *     which is exactly the pre-fix behaviour.
 *   - Two round trips per foreground action, ~15-30ms each with a warm helper. The
 *     compile cost (`Add-Type`) is paid once, in the worker, at startup.
 */

const path = require("node:path");
const { MessageChannel, Worker, receiveMessageOnPort } = require("node:worker_threads");

const WORKER_PATH = path.join(__dirname, "foreground-guard-worker.js");
const DEFAULT_TIMEOUT_MS = 2_500;
const WARM_UP_TIMEOUT_MS = 12_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const POLL_SLEEP_MS = 2;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * @param {object} [options]
 * @param {Function} [options.request] transport seam: `(op, args) => answer`. Tests
 *   inject one; production leaves it undefined and gets the PowerShell worker.
 * @param {Function} [options.workerFactory] worker seam, same shape as the MCP transport.
 * @param {boolean} [options.enabled] `CYBERBOSS_CUA_FOREGROUND_GUARD=0` turns it off.
 */
function createForegroundGuard({
  request: injectedRequest = null,
  workerFactory = () => new Worker(WORKER_PATH),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  warmUpTimeoutMs = WARM_UP_TIMEOUT_MS,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  enabled = String(process.env.CYBERBOSS_CUA_FOREGROUND_GUARD ?? "1") !== "0"
    && process.platform === "win32",
  now = () => Date.now(),
  log = (message) => console.warn(`[cyberboss] ${message}`),
} = {}) {
  const state = {
    worker: null,
    port: null,
    everAnswered: false,
    nextId: 1,
    disabledUntil: 0,
    lastError: "",
    lastAnswer: null,
    lastRefusedWarnAt: null,
    counts: { captures: 0, restored: 0, leftAlone: 0, failures: 0, skipped: 0 },
  };

  function degrade(reason) {
    state.lastError = String(reason || "foreground guard failed");
    state.disabledUntil = now() + cooldownMs;
    state.counts.failures += 1;
    if (state.worker) {
      try { state.worker.terminate(); } catch { /* already gone */ }
    }
    state.worker = null;
    state.port = null;
    state.everAnswered = false;
    // Once per cooldown, loudly: a guard that quietly stopped working is the same
    // class of bug as the driver quietly keeping the focus.
    log(`cua foreground guard degraded (${state.lastError}); the driver's own restore is all that is left for ${Math.round(cooldownMs / 1000)}s`);
  }

  function ensureChannel() {
    if (state.worker && state.port) return true;
    if (!enabled || now() < state.disabledUntil) return false;
    try {
      const worker = workerFactory();
      const { port1, port2 } = new MessageChannel();
      worker.postMessage({ type: "connect", port: port2 }, [port2]);
      worker.on("error", (error) => degrade(`foreground worker error: ${error && error.message}`));
      worker.on("exit", () => {
        if (state.worker) degrade("foreground worker exited");
      });
      // Never keep the bot alive just for this.
      if (typeof worker.unref === "function") worker.unref();
      state.worker = worker;
      state.port = port1;
      return true;
    } catch (error) {
      degrade(`foreground worker could not start: ${error && error.message}`);
      return false;
    }
  }

  function awaitAnswer(id, deadline) {
    for (;;) {
      const received = receiveMessageOnPort(state.port);
      if (received && received.message && received.message.id === id) {
        return received.message;
      }
      if (now() > deadline) return null;
      sleep(POLL_SLEEP_MS);
    }
  }

  /**
   * The one request path. `timeoutMs` is generous until the helper has reported
   * ready, because the first call of a process lifetime may still be waiting for
   * PowerShell's `Add-Type` compile.
   */
  function ask(op, args) {
    if (!enabled || now() < state.disabledUntil) {
      state.counts.skipped += 1;
      return { ok: false, error: "foreground guard is off" };
    }
    const answer = send(op, args);
    if (!answer) {
      return { ok: false, error: state.lastError || "no foreground helper" };
    }
    state.everAnswered = true;
    // Kept for `stats()`: "why did it not give the focus back?" has several different
    // answers (already / not-ours / gone / refused / it never tried) and diagnosing a
    // refused restore needs the helper's own fields (SetForegroundWindow's result, the
    // Win32 error, which threads were attached) - so the whole answer is kept.
    state.lastAnswer = { op, ...answer };
    if (answer.ok !== true) {
      // Same policy as the MCP transport: one failure parks the helper loudly for a
      // cooldown instead of retrying per call. The channel keeps working either way -
      // it just falls back to whatever the driver's own restore does.
      degrade(String(answer.error || "foreground helper refused"));
      return answer;
    }
    return answer;
  }

  /** One round trip: the injected transport when a test supplied one, else the worker. */
  function send(op, args) {
    if (injectedRequest) {
      try {
        return injectedRequest(op, args);
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) };
      }
    }
    if (!ensureChannel()) return null;
    const id = state.nextId++;
    try {
      state.port.postMessage({ id, op, ...args });
    } catch (error) {
      degrade(`foreground guard postMessage failed: ${error && error.message}`);
      return null;
    }
    const budget = state.everAnswered ? timeoutMs : Math.max(timeoutMs, warmUpTimeoutMs);
    const answer = awaitAnswer(id, now() + budget);
    if (!answer) {
      degrade(`${op} timed out after ${budget}ms`);
      return null;
    }
    return answer;
  }

  // Start the helper now rather than on the first reply: the `Add-Type` compile is
  // the slow part, and it should happen while the bot is still starting up.
  if (enabled && !injectedRequest) {
    ensureChannel();
  }

  return {
    enabled,
    /**
     * Remember the window the user is working in. Returns null when there is nothing
     * to remember (no foreground window, helper unavailable) - callers then skip the
     * restore entirely.
     */
    begin() {
      const answer = ask("capture", {});
      if (!answer || answer.ok !== true) {
        return null;
      }
      const hwnd = Number(answer.hwnd);
      state.counts.captures += 1;
      return Number.isFinite(hwnd) && hwnd > 0
        ? { hwnd, pid: Number(answer.pid) || 0 }
        : null;
    },
    /**
     * Give the foreground back if - and only if - the client we drove is holding it.
     * Returns true when the foreground actually moved back.
     */
    endIfStolen(token, ownerPid) {
      if (!token || !token.hwnd) return false;
      const pid = Number(ownerPid);
      if (!Number.isInteger(pid) || pid <= 0) return false;
      const answer = ask("restore", { hwnd: String(token.hwnd), owner_pid: pid });
      if (!answer || answer.ok !== true) return false;
      if (answer.restored === true) {
        state.counts.restored += 1;
        return true;
      }
      state.counts.leftAlone += 1;
      // `refused` is the one answer that means "we tried and Windows said no" - and it is
      // exactly what stayed invisible on 2026-10-09, when a wrong thread id made every
      // restore fail while the only counters that moved were `leftAlone`. Warn, but
      // throttle: an unmovable foreground (e.g. an elevated window, which UIPI forbids
      // us from moving) would otherwise repeat the line on every foreground action.
      if (answer.reason === "refused"
        && (state.lastRefusedWarnAt === null || now() - state.lastRefusedWarnAt > 60_000)) {
        state.lastRefusedWarnAt = now();
        log(
          "cua foreground guard: Windows refused to give the foreground back "
          + `(target=${token.hwnd} owner=${pid} attachedForeground=${answer.attachedForeground} `
          + `setOk=${answer.setOk} lastError=${answer.lastError}); the user's window may stay behind WeChat`
        );
      }
      return false;
    },
    stats() {
      return {
        ...state.counts,
        enabled,
        active: Boolean(state.worker),
        everAnswered: state.everAnswered,
        disabledUntil: state.disabledUntil,
        lastError: state.lastError,
        lastAnswer: state.lastAnswer,
      };
    },
    close() {
      if (state.worker) {
        try { state.worker.postMessage({ type: "stop" }); } catch { /* going away */ }
        try { state.worker.terminate(); } catch { /* already gone */ }
      }
      state.worker = null;
      state.port = null;
      state.everAnswered = false;
    },
  };
}

/**
 * The guard every real session shares.
 *
 * The worker starts when the guard is created (not on first use), so PowerShell's
 * compile happens while the bot is starting rather than in the middle of the first
 * reply. `client.js` asks for this the moment a session with the real driver is
 * constructed.
 */
let shared = null;
function sharedForegroundGuard() {
  if (!shared) {
    shared = createForegroundGuard();
  }
  return shared;
}

/**
 * Bring the shared helper up now rather than inside the first reply.
 *
 * The bot calls this once when it enables the CUA channel: the `Add-Type` compile is
 * a one-off second or two, and paying it at startup is free while paying it on the
 * first foreground action delays a real answer.
 */
function warmUpForegroundGuard() {
  const guard = sharedForegroundGuard();
  return guard.enabled;
}

module.exports = {
  createForegroundGuard,
  sharedForegroundGuard,
  warmUpForegroundGuard,
  WORKER_PATH,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_COOLDOWN_MS,
};
