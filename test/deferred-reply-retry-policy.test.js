/**
 * The deferred-reply retry policy, per channel.
 *
 * Why there is a policy at all: a reply that could not be sent lands in
 * `deferred-system-replies.json`, and the retry scheduler used to apply ONE cap to
 * every entry - eight attempts, then `exhausted` and silence (plus the leftover notice
 * glued onto whatever the sender's next message triggered).
 *
 * That cap is right for the official bot channel, whose replies only exist inside a
 * window opened by the sender's own message. It is wrong for the personal account:
 * there is no window, the bot may speak whenever it likes, and the operator's rule is
 * that it must not sit on an unsent reply (2026-10-08: "the 小号 channel is not
 * restricted from sending on its own; only the official ilinkbot channel is").
 *
 * Measured 2026-10-08, the failure this pins down: ten `weflow-uia` entries from
 * 09-30/10-02 were retried eight times each against a deployment that no longer runs
 * that bridge, died with "WeChat main window was not found" every time, and were
 * marked `exhausted` - after which the operator only ever saw them as a leftover.
 *
 * Run: node test/deferred-reply-retry-policy.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { CyberbossApp } = require("../src/core/app");
const { DeferredReplyRetryScheduler, DEFAULT_MAX_ATTEMPTS } = require("../src/core/deferred-reply-retry-scheduler");
const { DeferredSystemReplyStore } = require("../src/core/deferred-system-reply-store");
const { formatDeferredRepliesForRetry } = require("../src/core/app");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DESKTOP = new Set(["weflow-uia", "wechat-cua", "wechat-db"]);

function tmpStore() {
  const filePath = path.join(os.tmpdir(), `drq-policy-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  return { store: new DeferredSystemReplyStore({ filePath }), filePath };
}

function entry(overrides = {}) {
  return {
    id: `thread:${Math.random().toString(36).slice(2)}`,
    accountId: "acct",
    senderId: "user",
    threadId: "thread",
    text: "hello",
    kind: "plain_reply",
    createdAt: new Date().toISOString(),
    failedAt: new Date().toISOString(),
    lastError: "",
    ...overrides,
  };
}

/** The production wiring: desktop channels never stop, the official channel keeps 8. */
function policyScheduler({ store, giveUps, stillFailing = [] }) {
  return new DeferredReplyRetryScheduler({
    store,
    format: (entries) => entries.map((item) => item.text).join("\n"),
    send: async () => { throw new Error("the desktop channel is not there"); },
    onGiveUp: (item) => giveUps.push(item.id),
    onStillFailing: (item, attempts) => stillFailing.push(`${item.id}@${attempts}`),
    log: () => {},
    maxAttemptsFor: (item) => (DESKTOP.has(item?.provider) ? Number.POSITIVE_INFINITY : DEFAULT_MAX_ATTEMPTS),
  });
}

test("a personal-account reply keeps being retried long past the official cap", async () => {
  const { store, filePath } = tmpStore();
  const giveUps = [];
  const stillFailing = [];
  const scheduler = policyScheduler({ store, giveUps, stillFailing });

  store.enqueue(entry({ id: "desktop:1", provider: "wechat-cua" }));
  for (let attempt = 1; attempt <= DEFAULT_MAX_ATTEMPTS * 2; attempt += 1) {
    const report = await scheduler.runNow("acct", "user");
    assert.equal(report.givenUp, 0, `attempt ${attempt} must not give up on a desktop reply`);
    assert.equal(report.requeued, 1, `attempt ${attempt} must requeue the desktop reply`);
  }

  const drained = store.drainForSender("acct", "user");
  assert.equal(drained.length, 1);
  assert.equal(drained[0].attemptCount, DEFAULT_MAX_ATTEMPTS * 2, "every attempt is counted");
  assert.notEqual(drained[0].exhausted, true, "a desktop reply is never retired");
  assert.deepEqual(giveUps, [], "onGiveUp is reserved for channels that really ran out of road");
  // Never giving up must not mean never speaking: the entry gets one loud line at the
  // attempt where a capped channel would have retired it, and only one.
  assert.deepEqual(stillFailing, [`desktop:1@${DEFAULT_MAX_ATTEMPTS}`]);
  fs.rmSync(filePath, { force: true });
});

test("an official-channel reply still stops after its cap", async () => {
  const { store, filePath } = tmpStore();
  const giveUps = [];
  const scheduler = policyScheduler({ store, giveUps });

  store.enqueue(entry({ id: "official:1", provider: "", contextToken: "tok" }));
  for (let attempt = 1; attempt < DEFAULT_MAX_ATTEMPTS; attempt += 1) {
    const report = await scheduler.runNow("acct", "user");
    assert.equal(report.givenUp, 0, `attempt ${attempt} is still inside the cap`);
  }
  const last = await scheduler.runNow("acct", "user");
  assert.equal(last.givenUp, 1, "the cap retires the official reply");
  const drained = store.drainForSender("acct", "user");
  assert.equal(drained[0].exhausted, true, "and says so on the entry");
  assert.deepEqual(giveUps, ["official:1"]);
  fs.rmSync(filePath, { force: true });
});

test("one batch can hold both kinds, and each keeps its own cap", async () => {
  const { store, filePath } = tmpStore();
  const giveUps = [];
  const scheduler = policyScheduler({ store, giveUps });

  const desktop = entry({ id: "mixed-desktop", provider: "weflow-uia", attemptCount: DEFAULT_MAX_ATTEMPTS - 1 });
  const official = entry({ id: "mixed-official", provider: "", attemptCount: DEFAULT_MAX_ATTEMPTS - 1 });
  store.enqueue(desktop);
  store.enqueue(official);

  const report = await scheduler.runNow("acct", "user");
  assert.equal(report.requeued, 1, "the desktop entry goes back in the queue");
  assert.equal(report.givenUp, 1, "the official entry is retired");

  const left = store.drainForSender("acct", "user");
  const byId = new Map(left.map((item) => [item.id, item]));
  assert.notEqual(byId.get("mixed-desktop").exhausted, true, "the desktop entry is still alive");
  assert.equal(byId.get("mixed-official").exhausted, true);
  assert.deepEqual(giveUps, ["mixed-official"]);
  fs.rmSync(filePath, { force: true });
});

/** A minimal stand-in, in the style the other app.js tests already use. */
function appLike({ config, sent, prefixes = [], sendResult = { dispatched: true, verified: true } }) {
  return {
    config,
    activeAccountId: "acct",
    channelAdapter: {
      getKnownContextTokens: () => ({}),
      sendText: async (payload) => {
        sent.push(payload);
        return typeof sendResult === "function" ? sendResult(payload) : sendResult;
      },
    },
    runtimeAdapter: {
      getSessionStore: () => ({ buildBindingKey: () => "binding-1" }),
    },
    streamDelivery: {
      setDeferredReplyPrefix: (key, text) => prefixes.push({ key, text }),
    },
    // The route helpers under test are borrowed, so the stand-in has to carry them
    // exactly like the other app.js tests do for their prototypes.
    liveDesktopProvider: CyberbossApp.prototype.liveDesktopProvider,
    isDesktopSendChannelLive: CyberbossApp.prototype.isDesktopSendChannelLive,
    noteDeferredReroute: CyberbossApp.prototype.noteDeferredReroute,
  };
}

const CUA_CONFIG = { wechatCuaEnabled: true, weflowBridgeBaseUrl: "" };

test("a desktop retry that never dispatched fails instead of counting as delivered", async () => {
  // Measured 2026-10-09 in the live acceptance run: the retry resolved with
  // `dispatched:false` (the composer already held unsent text), the scheduler logged
  // `deferred retry delivered`, and the entry left the queue while the text was still
  // in WeChat's composer. That is how "the bot does not send by itself" survives an
  // unlimited retry policy.
  const sent = [];
  const app = appLike({
    config: CUA_CONFIG,
    sent,
    sendResult: {
      dispatched: false,
      verified: false,
      uncertain: true,
      verificationError: "the message box already holds unsent text",
    },
  });

  await assert.rejects(
    CyberbossApp.prototype.deliverDeferredReplyBatch.call(app, {
      senderId: "wxid_peer",
      text: "回复",
      entries: [{ id: "cua:1", provider: "wechat-cua", weflowTalker: "wxid_peer" }],
    }),
    /already holds unsent text/u,
    "a proven non-dispatch must reach the scheduler as a failure",
  );
  assert.equal(sent.length, 1, "the send was attempted exactly once");
});

test("a dispatched but unverified desktop retry is not requeued", async () => {
  // Retrying a message the client cannot prove was not sent risks sending it twice;
  // it stays delivered, but it is no longer silent.
  const sent = [];
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const app = appLike({
      config: CUA_CONFIG,
      sent,
      sendResult: { dispatched: true, verified: false, verificationError: "preview did not show it" },
    });
    await CyberbossApp.prototype.deliverDeferredReplyBatch.call(app, {
      senderId: "wxid_peer",
      text: "回复",
      entries: [{ id: "cua:2", provider: "wechat-cua", weflowTalker: "wxid_peer" }],
    });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(sent.length, 1);
  assert.equal(warnings.some((line) => /could not be verified/u.test(line)), true, "the gap is said out loud");
});

test("a verified desktop retry stays a success", async () => {
  const sent = [];
  const app = appLike({ config: CUA_CONFIG, sent, sendResult: { dispatched: true, verified: true } });
  await CyberbossApp.prototype.deliverDeferredReplyBatch.call(app, {
    senderId: "wxid_peer",
    text: "回复",
    entries: [{ id: "cua:3", provider: "wechat-cua", weflowTalker: "wxid_peer" }],
  });
  assert.equal(sent.length, 1);
});

test("a reply born on a channel that is no longer running goes out over the live one", async () => {
  const sent = [];
  const app = appLike({ config: { wechatCuaEnabled: true, weflowBridgeBaseUrl: "http://127.0.0.1:8776" }, sent });

  await CyberbossApp.prototype.deliverDeferredReplyBatch.call(app, {
    senderId: "wxid_peer",
    text: "旧回复",
    entries: [{ id: "stale:1", provider: "weflow-uia", weflowTalker: "wxid_peer" }],
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].provider, "wechat-cua", "the retired bridge must not be addressed");
  assert.equal(sent[0].weflowTalker, "wxid_peer", "the route fields still address the chat");
});

test("a live channel is kept as it is", async () => {
  const sent = [];
  const app = appLike({ config: { wechatCuaEnabled: true }, sent });

  await CyberbossApp.prototype.deliverDeferredReplyBatch.call(app, {
    senderId: "wxid_peer",
    text: "回复",
    entries: [{ id: "cua:1", provider: "wechat-cua", weflowTalker: "wxid_peer" }],
  });

  assert.equal(sent[0].provider, "wechat-cua");
});

test("without CUA the WeFlow bridge is still the desktop writer", async () => {
  const sent = [];
  const app = appLike({ config: { wechatCuaEnabled: false, weflowBridgeBaseUrl: "http://127.0.0.1:8776" }, sent });

  await CyberbossApp.prototype.deliverDeferredReplyBatch.call(app, {
    senderId: "wxid_peer",
    text: "回复",
    entries: [{ id: "uia:1", provider: "weflow-uia", weflowTalker: "wxid_peer" }],
  });

  assert.equal(sent[0].provider, "weflow-uia", "no CUA configured means the bridge keeps its entries");
});

test("the leftover prefix no longer needs a context token", () => {
  const prefixes = [];
  const app = appLike({ config: {}, sent: [], prefixes });
  app.deferredSystemReplyQueue = {
    drainForSender: () => [{ id: "d:1", text: "遗留", kind: "plain_reply", provider: "wechat-db" }],
  };

  // A desktop leftover has no context token at all - requiring one (as the official
  // channel does) meant it was never primed and only ever left the queue on a retry.
  CyberbossApp.prototype.primeDeferredRepliesForSender.call(app, {
    accountId: "acct",
    senderId: "wxid_peer",
    workspaceId: "ws",
    contextToken: "",
  });

  assert.equal(prefixes.length, 1, "the leftover was primed for the next reply");
  assert.equal(prefixes[0].text, "遗留", "and it goes out as itself, with no official wrapper");
});

test("a desktop batch is formatted as plain text and the official one keeps its notice", () => {
  const desktop = formatDeferredRepliesForRetry([{ text: "一条回复", kind: "plain_reply", provider: "wechat-cua" }]);
  assert.equal(desktop, "一条回复");
  assert.doesNotMatch(desktop, /没能发出去|遗留内容/);

  const official = formatDeferredRepliesForRetry([{ text: "一条回复", kind: "plain_reply", provider: "" }]);
  assert.match(official, /上轮有一条回复当时没能发出去，现在补上。/);
});
