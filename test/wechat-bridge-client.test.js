"use strict";

/**
 * wechat-bridge client contract.
 *
 * The bridge is an injected DLL that polls bridge/outbox/next.txt and writes
 * bridge/control/result_<seq>.json. Everything here runs against a temporary directory that
 * mimics that layout, so the tests pin the protocol (line format, result parsing, timeout,
 * heartbeat freshness, field sanitising) without a live WeChat client.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  bridgePaths,
  isRecipientId,
  heartbeatAgeMs,
  probeBridge,
  sendText,
} = require("../src/integrations/wechat-bridge/client");
const { sendWeChatBridgeText } = require("../src/integrations/wechat-bridge/outbound");

function makeBridgeRoot({ heartbeat = true, ageMs = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wx-bridge-"));
  fs.mkdirSync(path.join(root, "bridge", "outbox"), { recursive: true });
  fs.mkdirSync(path.join(root, "bridge", "control"), { recursive: true });
  if (heartbeat) {
    const file = path.join(root, "bridge", "control", "heartbeat.txt");
    fs.writeFileSync(file, "alive", "utf8");
    if (ageMs > 0) {
      const when = new Date(Date.now() - ageMs);
      fs.utimesSync(file, when, when);
    }
  }
  return root;
}

/** Fake the worker: watch for the outbox line and answer with a result file. */
function answerNextCommand(root, { ok = true, command = "send_text", message = "send_text ok" } = {}) {
  const paths = bridgePaths(root);
  const watcher = setInterval(() => {
    if (!fs.existsSync(paths.outbox)) return;
    const line = fs.readFileSync(paths.outbox, "utf8");
    if (!line.trim()) return;
    clearInterval(watcher);
    const [seq] = line.split("\t");
    fs.writeFileSync(paths.resultFor(seq), JSON.stringify({ ok, seq, command, message }), "utf8");
  }, 20);
  watcher.unref?.();
  return watcher;
}

test("only id-shaped recipients are accepted; display labels are refused", () => {
  // Accepted: the client stores these strings as session keys.
  for (const id of ["filehelper", "wxid_ubo0cy5xh4px22", "12345678@chatroom", "25984981895086308@openim", "gh_abc123"]) {
    assert.equal(isRecipientId(id), true, id);
  }
  // Refused: labels. Measured 2026-10-13 - a label-addressed send reached a different contact.
  for (const label of ["\u7f8e\u5973", "\u6587\u4ef6\u4f20\u8f93\u52a9\u624b", "\u5fae\u4fe1\u7528\u6237", ""]) {
    assert.equal(isRecipientId(label), false, label);
  }
});

test("an UNRESOLVABLE label is refused with BRIDGE_BAD_RECIPIENT and writes nothing", async () => {
  // A label resolves through contact.db; with no such database the lookup fails and the send must
  // stop before touching the outbox, so the caller can pick a driver that resolves labels itself.
  const root = makeBridgeRoot();
  const missingContacts = path.join(root, "no-such-contact.db");
  await assert.rejects(
    () => sendText({ to: "\u7f8e\u5973", text: "should not move", root, contactDbPath: missingContacts, timeoutMs: 200 }),
    (error) => error.code === "BRIDGE_BAD_RECIPIENT"
  );
  assert.equal(fs.existsSync(bridgePaths(root).outbox), false, "no command may reach the outbox");
});

test("sendText writes the bridge protocol line and reads the worker result", async () => {
  const root = makeBridgeRoot();
  const answer = answerNextCommand(root);

  const result = await sendText({ to: "filehelper", text: "hello bridge", root, timeoutMs: 3_000 });
  clearInterval(answer);

  assert.equal(result.ok, true);
  assert.equal(result.command, "send_text");
  const line = fs.readFileSync(bridgePaths(root).outbox, "utf8");
  const parts = line.split("\t");
  assert.equal(parts.length, 4);
  assert.equal(parts[1], "1");
  assert.equal(parts[2], "filehelper");
  assert.equal(parts[3], "hello bridge");
  assert.equal(parts[0], result.seq);
});

test("sendText folds tabs and newlines out of fields", async () => {
  const root = makeBridgeRoot();
  const answer = answerNextCommand(root);
  await sendText({ to: "filehelper", text: "line1\nline2\tend", root, timeoutMs: 3_000 });
  clearInterval(answer);
  const line = fs.readFileSync(bridgePaths(root).outbox, "utf8");
  assert.equal(line.split("\t").length, 4, "a tab in the body must not create a fifth field");
  assert.equal(line.endsWith("\n"), false, "the outbox line is written without a trailing newline");
});

test("sendText fails loudly when the worker never answers", async () => {
  const root = makeBridgeRoot();
  await assert.rejects(
    () => sendText({ to: "filehelper", text: "no answer", root, timeoutMs: 150, pollMs: 20 }),
    /bridge send timed out/
  );
});

test("probeBridge reports a missing and a stale heartbeat", async () => {
  const missing = makeBridgeRoot({ heartbeat: false });
  const stale = makeBridgeRoot({ heartbeat: true, ageMs: 60_000 });
  const fresh = makeBridgeRoot({ heartbeat: true, ageMs: 100 });

  assert.equal(probeBridge({ root: missing }).available, false);
  assert.match(probeBridge({ root: missing }).reason, /heartbeat missing/);
  assert.equal(probeBridge({ root: stale }).available, false);
  assert.match(probeBridge({ root: stale }).reason, /stale/);
  assert.equal(probeBridge({ root: fresh }).available, true);
  assert.ok(heartbeatAgeMs(fresh) >= 0);
});

test("sendWeChatBridgeText refuses to run without an injected worker", async () => {
  const root = makeBridgeRoot({ heartbeat: false });
  await assert.rejects(
    () => sendWeChatBridgeText({}, { text: "hi", talker: "filehelper", root }),
    (error) => error.code === "BRIDGE_UNAVAILABLE"
  );
});

test("sendWeChatBridgeText sends, records the echo in the ledger and reports the bridge vocabulary", async () => {
  const root = makeBridgeRoot();
  const answer = answerNextCommand(root);
  const recorded = [];
  const result = await sendWeChatBridgeText({}, {
    text: "reply text",
    talker: "wxid_example",
    root,
    messageLedger: { record: (chat, text) => recorded.push([chat, text]) },
    resolveLabel: (talker) => `label:${talker}`,
  });
  clearInterval(answer);

  assert.equal(result.dispatched, true);
  assert.equal(result.verified, true);
  assert.equal(result.provider, "wechat-bridge");
  assert.equal(result.chat, "label:wxid_example");
  // Both keys are recorded on purpose: the db reader matches with the display name, the Cua
  // reader with the conversation label, so the echo is attributable from either side.
  assert.deepEqual(recorded, [
    ["label:wxid_example", "reply text"],
    ["wxid_example", "reply text"],
  ]);
});
