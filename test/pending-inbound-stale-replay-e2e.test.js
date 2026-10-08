/**
 * End-to-end regression for the 2026-10-08 replay loop.
 *
 * The incident (full write-up:
 * `.agents/notes/implemented/bug-fix/2026-10-08-pending-inbound-stale-replay-loop.md`):
 * two `[test] 服务已重启完成…` repair-verification round trips from 10-05/10-06 were
 * acknowledged but never dispatched (the UIA bridge refuses to type while the
 * desktop is busy), so they stayed in `pending-inbound.json` and **every restart
 * replayed them** - the operator saw the same old messages answered again and
 * again.
 *
 * These tests drive the real chain rather than the store alone:
 *   real `readConfig()` -> real `new CyberbossApp(config)` (which takes the
 *   startup snapshot) -> real `handlePreparedMessage` dedup gate.
 * Only `prepareIncomingMessageForRuntime` and `routePreparedInbound` are stubbed,
 * because they are the boundary on the far side of the gate under test.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { CyberbossApp } = require("../src/core/app");
const { readConfig } = require("../src/core/config");
const { DEFAULT_MAX_PENDING_AGE_MS } = require("../src/core/pending-inbound-store");

const ACCOUNT_ID = "27cd579d9604-im.bot";
const SENDER_ID = "o9cq803f7eEyaiOaPX094zYZyws0@im.wechat";
const CHAT_ID = "weflow:wxid_ubo0cy5xh4px22";
const WORKSPACE_ROOT = "D:/workspace";

// The six entries exactly as the incident left them: the `[test]` trigger, the
// "处理中" acknowledgement, and the marker reply, twice.
const STALE_ROUND_TRIPS = [
  { at: "2026-10-05T21:17:15.000Z", kind: "trigger", marker: "REPAIR_OK_20261005T211702-fb7494", id: "weflow:1151411307578443991" },
  { at: "2026-10-05T21:17:19.000Z", kind: "ack", id: "weflow:1195682050602779213" },
  { at: "2026-10-05T21:17:38.000Z", kind: "reply", marker: "REPAIR_OK_20261005T211702-fb7494", id: "weflow:1397221805775055940" },
  { at: "2026-10-06T07:25:44.000Z", kind: "trigger", marker: "REPAIR_OK_20261006T072435-dd4c1d", id: "weflow:6459529278881752157" },
  { at: "2026-10-06T07:25:49.000Z", kind: "ack", id: "weflow:2694104985396445698" },
  { at: "2026-10-06T07:26:07.000Z", kind: "reply", marker: "REPAIR_OK_20261006T072435-dd4c1d", id: "weflow:3032790523080088347" },
];

function createStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-stale-replay-e2e-"));
}

function bodyFor(entry) {
  if (entry.kind === "ack") return "处理中";
  if (entry.kind === "reply") return `${entry.marker} 收到，服务正常`;
  return `WeFlow 同号人工控制输入（来自手机或桌面会话 yourself）\n`
    + `[test] 服务已重启完成，这是一条验证消息。请简短回复，并原样包含标记：${entry.marker}`;
}

function withEnv(env, run) {
  const saved = new Map();
  for (const [name, value] of Object.entries(env)) {
    saved.set(name, process.env[name]);
    process.env[name] = value;
  }
  try {
    return run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Boot the real app against a temp state dir, env applied as the service sees it. */
function bootApp({ stateDir, env = {} }) {
  return withEnv({ CYBERBOSS_STATE_DIR: stateDir, ...env }, () => {
    const config = readConfig();
    config.stateDir = stateDir;
    config.workspaceRoot = WORKSPACE_ROOT;
    config.pendingInboundQueueFile = path.join(stateDir, "pending-inbound.json");
    return new CyberbossApp(config);
  });
}

function queueFileFor(stateDir) {
  return path.join(stateDir, "pending-inbound.json");
}

/** The binding key the running app itself computes, so the seed cannot drift. */
function scopeOf(app) {
  const bindingKey = app.runtimeAdapter.getSessionStore().buildBindingKey({
    workspaceId: app.config.workspaceId,
    accountId: ACCOUNT_ID,
    senderId: SENDER_ID,
  });
  return { bindingKey, scopeKey: `${bindingKey}::${WORKSPACE_ROOT}` };
}

function writeQueue(filePath, { scopeKey, bindingKey, entries }) {
  const messages = entries.map((entry) => {
    const text = bodyFor(entry);
    return {
      pendingId: entry.id,
      workspaceId: "default",
      accountId: ACCOUNT_ID,
      senderId: SENDER_ID,
      chatId: CHAT_ID,
      messageId: entry.id,
      contextToken: "ctx-1",
      provider: "weflow-uia",
      sessionScope: "test-session",
      deliveryPolicy: "",
      originalText: text,
      text,
      quotedContexts: [],
      attachments: [],
      attachmentFailures: [],
      receivedAt: entry.at,
      contentKind: "",
      contentText: text,
      sharedContent: false,
      explicitPrompt: true,
    };
  });
  fs.writeFileSync(filePath, JSON.stringify({
    version: 7,
    scopes: [{
      scopeKey,
      bindingKey,
      workspaceRoot: WORKSPACE_ROOT,
      messages,
      dispatchAttemptCount: 0,
      nextDispatchAt: "",
      lastDispatchError: "",
      lastActivityAt: entries[entries.length - 1].at,
      quietUntil: "",
      skipQuietWindow: false,
      generation: 1,
      acknowledgementStatus: "sent",
      acknowledgementAt: entries[entries.length - 1].at,
      acknowledgementPendingId: "",
    }],
    sharedScopes: [],
    completed: [],
  }), "utf8");
}

/** Stub the two seams beyond the gate under test, and record what got through. */
function armDispatcher(app) {
  const routed = [];
  app.prepareIncomingMessageForRuntime = async (normalized) => normalized;
  app.routePreparedInbound = async ({ prepared }) => {
    routed.push(prepared);
    return true;
  };
  return routed;
}

function inbound(entry) {
  const text = bodyFor(entry);
  return {
    workspaceId: "default",
    accountId: ACCOUNT_ID,
    senderId: SENDER_ID,
    messageId: entry.id,
    chatId: CHAT_ID,
    contextToken: "ctx-1",
    provider: "weflow-uia",
    text,
    originalText: text,
    quotedContexts: [],
    attachments: [],
    attachmentFailures: [],
    receivedAt: entry.at,
    deliveryPolicy: "",
  };
}

test("a restart retires the incident's stale verification queue instead of replaying it", async () => {
  const stateDir = createStateDir();
  const queueFile = queueFileFor(stateDir);

  // The run before the restart: the queue is on disk with the six stuck entries.
  const previous = bootApp({ stateDir });
  const { bindingKey, scopeKey } = scopeOf(previous);
  writeQueue(queueFile, { scopeKey, bindingKey, entries: STALE_ROUND_TRIPS });

  // The restart. This is what used to replay them.
  const app = bootApp({ stateDir });
  assert.equal(app.pendingInboundByScope.size, 0, "retired work must not reach the replay snapshot");
  for (const entry of STALE_ROUND_TRIPS) {
    assert.equal(
      app.pendingInboundStore.isCompleted(scopeKey, entry.id),
      true,
      `${entry.id} must be retired into the dedup list, not deleted`
    );
  }

  // End to end: the same source messages come back through the real inbound gate...
  const routed = armDispatcher(app);
  for (const entry of STALE_ROUND_TRIPS) {
    await app.handlePreparedMessage(inbound(entry), { allowCommands: false });
  }
  assert.equal(routed.length, 0, "a retired message must not be handled again");

  // ...while an unseen message still takes the normal path, so the sweep did not
  // simply jam the gate shut.
  await app.handlePreparedMessage(inbound({
    id: "weflow:fresh-1",
    kind: "trigger",
    at: new Date().toISOString(),
    marker: "REPAIR_OK_fresh",
  }), { allowCommands: false });
  assert.equal(routed.length, 1);

  // And a second restart stays quiet: nothing to replay, nothing new completed.
  const restarted = bootApp({ stateDir });
  assert.equal(restarted.pendingInboundByScope.size, 0);
  assert.equal(restarted.pendingInboundStore.lastPrunedStale.count, 0);
});

test("the sweep keeps live queued work and reaches the dispatcher", async () => {
  const stateDir = createStateDir();
  const queueFile = queueFileFor(stateDir);
  const fresh = {
    id: "weflow:live-1",
    kind: "trigger",
    at: new Date().toISOString(),
    marker: "REPAIR_OK_live",
  };

  const previous = bootApp({ stateDir });
  const { bindingKey, scopeKey } = scopeOf(previous);
  writeQueue(queueFile, { scopeKey, bindingKey, entries: [fresh] });

  const app = bootApp({ stateDir });
  assert.equal(app.pendingInboundStore.isCompleted(scopeKey, fresh.id), false);
  assert.deepEqual(
    app.pendingInboundByScope.get(scopeKey).messages.map((message) => message.pendingId),
    [fresh.id],
    "work queued minutes ago must survive the sweep"
  );

  const routed = armDispatcher(app);
  await app.handlePreparedMessage(inbound(fresh), { allowCommands: false });
  assert.equal(routed.length, 1, "a queued-but-not-retired message must still be handled");
});

test("CYBERBOSS_PENDING_INBOUND_MAX_AGE_MS=0 disables the sweep end to end", async () => {
  const stateDir = createStateDir();
  const queueFile = queueFileFor(stateDir);

  const previous = bootApp({ stateDir });
  const { bindingKey, scopeKey } = scopeOf(previous);
  writeQueue(queueFile, { scopeKey, bindingKey, entries: STALE_ROUND_TRIPS });

  const app = bootApp({ stateDir, env: { CYBERBOSS_PENDING_INBOUND_MAX_AGE_MS: "0" } });
  assert.equal(app.config.pendingInboundMaxAgeMs, 0);
  assert.equal(app.pendingInboundStore.lastPrunedStale.count, 0);
  assert.equal(app.pendingInboundStore.isCompleted(scopeKey, STALE_ROUND_TRIPS[0].id), false);
  assert.equal(
    app.pendingInboundByScope.get(scopeKey).messages.length,
    STALE_ROUND_TRIPS.length,
    "with the sweep off the old behaviour is preserved on purpose"
  );
});

test("the shipped default is the six-hour sweep", () => {
  const stateDir = createStateDir();
  const app = bootApp({ stateDir });
  assert.equal(app.config.pendingInboundMaxAgeMs, DEFAULT_MAX_PENDING_AGE_MS);
  assert.equal(DEFAULT_MAX_PENDING_AGE_MS, 6 * 60 * 60 * 1_000);
});
