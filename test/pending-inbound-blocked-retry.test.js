/**
 * Regression for the 2026-11-19 stall: a burst of 12 messages from one chat was
 * collected, the collection window expired while a turn gate / dead "running"
 * thread still owned the binding, and `flushPendingInboundMessages` skipped the
 * scope without arming any retry. The batch sat with dispatchAttemptCount=0 for
 * 40+ minutes until a manual restart replayed it.
 *
 * Full write-up: .agents/notes/implemented/bug-fix/2026-11-19-pending-inbound-blocked-flush-stall.md
 */
const assert = require("node:assert/strict");
const test = require("node:test");

const { CyberbossApp } = require("../src/core/app");
const { ThreadStateStore } = require("../src/core/thread-state-store");

const SCOPE_KEY = "default:account:sender::D:/workspace";

function createFlushHost(draft) {
  const host = {
    pendingInboundByScope: new Map([[SCOPE_KEY, draft]]),
    pendingInboundFlushTimers: new Map(),
  };
  host.clearPendingInboundFlushTimer = CyberbossApp.prototype.clearPendingInboundFlushTimer.bind(host);
  return host;
}

test("a past quiet window alone arms nothing, but an explicit retry delay does", () => {
  const draft = {
    quietUntil: new Date(Date.now() - 60_000).toISOString(),
    nextDispatchAt: "",
    generation: 0,
  };
  const host = createFlushHost(draft);

  assert.equal(CyberbossApp.prototype.schedulePendingInboundFlush.call(host, SCOPE_KEY), false);
  assert.equal(host.pendingInboundFlushTimers.size, 0);

  const before = Date.now();
  const armed = CyberbossApp.prototype.schedulePendingInboundFlush.call(host, SCOPE_KEY, { retryDelayMs: 5_000 });
  assert.equal(armed, true);
  const scheduled = host.pendingInboundFlushTimers.get(SCOPE_KEY);
  assert.ok(scheduled, "a retry timer must be registered");
  assert.ok(scheduled.deadlineMs >= before + 4_000, `deadline too early: ${scheduled.deadlineMs - before}`);
  assert.ok(scheduled.deadlineMs <= before + 6_000, `deadline too late: ${scheduled.deadlineMs - before}`);
  host.clearPendingInboundFlushTimer(SCOPE_KEY);
});

test("blocked flush retries back off to one minute and reset after dispatch", () => {
  const calls = [];
  const host = {
    pendingInboundBlockedRetryByScope: new Map(),
    schedulePendingInboundFlush: (scopeKey, options = {}) => {
      calls.push({ scopeKey, retryDelayMs: options.retryDelayMs });
      return true;
    },
  };
  const delays = [];
  for (let index = 0; index < 6; index += 1) {
    delays.push(CyberbossApp.prototype.armPendingInboundBlockedRetry.call(host, SCOPE_KEY));
  }
  assert.deepEqual(delays, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  assert.equal(calls.length, 6);
  assert.equal(calls[0].scopeKey, SCOPE_KEY);
  assert.equal(calls[5].retryDelayMs, 60_000);

  CyberbossApp.prototype.clearPendingInboundBlockedRetry.call(host, SCOPE_KEY);
  assert.equal(host.pendingInboundBlockedRetryByScope.size, 0);
  assert.equal(CyberbossApp.prototype.armPendingInboundBlockedRetry.call(host, SCOPE_KEY), 5_000);
});

function createBlockedHost(store, threadId) {
  return {
    pendingInboundFlushScopeKeys: new Set(),
    turnBoundaryScopeKeys: new Set(),
    turnGateStore: { isPending: () => false },
    runtimeAdapter: { getSessionStore: () => ({ getThreadIdForWorkspace: () => threadId }) },
    threadStateStore: store,
  };
}

test("a stale running thread is reclaimed instead of blocking the binding forever", () => {
  const store = new ThreadStateStore();
  store.applyRuntimeEvent({ type: "runtime.turn.started", payload: { threadId: "thread-1", turnId: "turn-1" } });
  store.getThreadState("thread-1").updatedAt = new Date(Date.now() - 40 * 60_000).toISOString();
  const host = createBlockedHost(store, "thread-1");

  const blocked = CyberbossApp.prototype.isTurnDispatchBlocked.call(host, "binding", "D:/workspace", {});
  assert.equal(blocked, false, "a thread silent for 40m must not keep blocking dispatch");
  assert.equal(store.getThreadState("thread-1").status, "idle");
});

test("a live turn still blocks, and so does a pending approval", () => {
  const live = new ThreadStateStore();
  live.applyRuntimeEvent({ type: "runtime.turn.started", payload: { threadId: "thread-1", turnId: "turn-1" } });
  assert.equal(
    CyberbossApp.prototype.isTurnDispatchBlocked.call(createBlockedHost(live, "thread-1"), "binding", "D:/workspace", {}),
    true
  );

  const approval = new ThreadStateStore();
  approval.applyRuntimeEvent({ type: "runtime.turn.started", payload: { threadId: "thread-1", turnId: "turn-1" } });
  approval.applyRuntimeEvent({
    type: "runtime.approval.requested",
    payload: { threadId: "thread-1", requestId: 42, kind: "command" },
  });
  approval.getThreadState("thread-1").updatedAt = new Date(Date.now() - 40 * 60_000).toISOString();
  assert.equal(
    CyberbossApp.prototype.isTurnDispatchBlocked.call(createBlockedHost(approval, "thread-1"), "binding", "D:/workspace", {}),
    true,
    "an approval must keep blocking regardless of age"
  );
});
