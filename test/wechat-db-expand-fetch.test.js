#!/usr/bin/env node
/**
 * Clicking expandable messages: videos without a body, and merged-forward cards whose
 * pictures are still on the other machine.
 *
 * Both were "ask the human to click it" until the click became a tool. What these tests
 * pin down is the DECISION - when a foreground click is spent and when it is not - because
 * every click costs 150-300ms of the operator's foreground and a wrong decision either
 * steals focus for nothing or leaves a message incomplete.
 *
 * The worker and the click callback are both fakes, so this suite never touches a desktop.
 *
 * Run: node --test test/wechat-db-expand-fetch.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { WechatDbInboxSource } = require("../src/integrations/wechat-db/inbox");

function tempCursor() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxdb-expand-"));
  return path.join(dir, "cursor.json");
}

function video(overrides = {}) {
  return {
    // Spread FIRST, then the defaults: spreading `overrides` last lets its absent keys
    // (undefined) clobber the fixture, which is how this test first lost its `localId`.
    ...overrides,
    id: overrides.id || "v1",
    localId: overrides.localId ?? 77,
    timestamp: 1_790_000_000,
    receivedAt: "2026-10-10T11:00:00+08:00",
    direction: "incoming",
    kind: "video",
    title: "",
    text: overrides.text ?? "[视频]（本地文件未取到：…）",
    url: "",
    senderId: "wxid_peer",
    isGroup: false,
    quotedContexts: [],
    videoQuality: overrides.videoQuality || "missing",
    videoSource: overrides.videoSource || "",
    videoFile: overrides.videoFile || "",
  };
}

function card(overrides = {}) {
  return {
    ...overrides,
    id: overrides.id || "c1",
    localId: overrides.localId ?? 191,
    timestamp: 1_790_000_000,
    receivedAt: "2026-10-09T21:15:00+08:00",
    direction: "incoming",
    kind: "link",
    title: overrides.title || "成品率啊的聊天记录",
    text: overrides.text ?? "[合并转发] 成品率啊的聊天记录",
    url: "",
    senderId: "wxid_peer",
    isGroup: false,
    quotedContexts: [],
    cardTitle: overrides.cardTitle ?? "成品率啊的聊天记录",
    cardPictures: overrides.cardPictures ?? 20,
    cardPicturesMissing: overrides.cardPicturesMissing ?? 15,
  };
}

function snapshot(messages) {
  return {
    chat: "柳毓琳",
    chatUsername: "wxid_ubo0cy5xh4px22",
    talker: "wxid_ubo0cy5xh4px22",
    displayName: "柳毓琳",
    unread: 0,
    messages,
    failures: [],
  };
}

function fakeWorker(queue) {
  const calls = [];
  return {
    calls,
    async snapshots(request) {
      calls.push(request);
      const next = queue.shift();
      return next || { chats: [], failures: [] };
    },
  };
}

const quietLogger = () => ({ log() {}, warn() {}, error() {}, debug() {} });

function makeSource({ worker, expandFetch, waitMs = 5, cooldownMs = 60_000 }) {
  return new WechatDbInboxSource({
    config: { wechatDbInboxCursorFile: tempCursor() },
    worker,
    chats: ["wxid_ubo0cy5xh4px22"],
    replayOnStart: true,
    onMessage: async () => true,
    logger: quietLogger(),
    imageUpgrade: null,
    expandFetch,
    expandFetchWaitMs: waitMs,
    expandFetchCooldownMs: cooldownMs,
  });
}

test("a video with a body already on disk costs no click", async () => {
  const worker = fakeWorker([{ chats: [snapshot([video({ videoQuality: "original" })])], failures: [] }]);
  let clicks = 0;
  const source = makeSource({ worker, expandFetch: () => { clicks += 1; return true; } });
  await source.pollOnce();
  assert.equal(clicks, 0);
  assert.equal(source.stats.videoFetches, 0);
});

test("a card whose pictures are all on disk costs no click", async () => {
  const worker = fakeWorker([{ chats: [snapshot([card({ cardPicturesMissing: 0 })])], failures: [] }]);
  let clicks = 0;
  const source = makeSource({ worker, expandFetch: () => { clicks += 1; return true; } });
  await source.pollOnce();
  assert.equal(clicks, 0);
});

test("a video without a body is clicked, and a successful re-read is reported", async () => {
  const worker = fakeWorker([
    { chats: [snapshot([video({ videoQuality: "missing" })])], failures: [] },
    { chats: [snapshot([video({ videoQuality: "original", videoSource: "abc.mp4" })])], failures: [] },
  ]);
  const asked = [];
  const source = makeSource({
    worker,
    expandFetch: (peer, talker, targets) => {
      asked.push({ peer, talker, targets: targets.map((t) => t.reason) });
      return true;
    },
  });
  await source.pollOnce();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].peer, "柳毓琳");
  assert.match(asked[0].targets[0], /video 77 without a body/);
  assert.equal(source.stats.videoFetches, 1);
  assert.equal(source.stats.videoFetched, 1);
});

test("a card missing pictures is clicked with its own reason", async () => {
  const worker = fakeWorker([
    { chats: [snapshot([card({ cardPicturesMissing: 15 })])], failures: [] },
    { chats: [snapshot([card({ cardPicturesMissing: 0 })])], failures: [] },
  ]);
  let reasons = [];
  const source = makeSource({
    worker,
    expandFetch: (peer, talker, targets) => {
      reasons = targets.map((t) => t.reason);
      return true;
    },
  });
  await source.pollOnce();
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /card 191 missing 15 picture/);
  assert.equal(source.stats.videoFetched, 1, "a card that got its pictures counts as improved");
});

test("a click that changes nothing keeps the honest message and is not retried immediately", async () => {
  const stuck = snapshot([video({ videoQuality: "missing" })]);
  const worker = fakeWorker([
    { chats: [stuck], failures: [] },
    { chats: [snapshot([video({ videoQuality: "missing" })])], failures: [] },
    { chats: [snapshot([video({ videoQuality: "missing" })])], failures: [] },
  ]);
  let clicks = 0;
  const source = makeSource({
    worker,
    expandFetch: () => { clicks += 1; return true; },
    cooldownMs: 60_000,
  });
  await source.pollOnce();
  await source.pollOnce();
  assert.equal(clicks, 1, "the cooldown is what stops a client that refuses from being clicked forever");
  assert.equal(source.stats.videoFetched, 0);
});

test("no click callback at all means no click and no wait", async () => {
  const worker = fakeWorker([{ chats: [snapshot([video({ videoQuality: "missing" })])], failures: [] }]);
  const source = makeSource({ worker, expandFetch: null });
  await source.pollOnce();
  assert.equal(source.stats.videoFetches, 0);
  assert.equal(worker.calls.length, 1, "with no writer the poll must not re-read either");
});

test("a failed click is reported as unavailable instead of waiting for bytes", async () => {
  const worker = fakeWorker([{ chats: [snapshot([video({ videoQuality: "missing" })])], failures: [] }]);
  const source = makeSource({ worker, expandFetch: () => false });
  await source.pollOnce();
  assert.equal(worker.calls.length, 1);
  assert.equal(source.stats.videoFetched, 0);
});
