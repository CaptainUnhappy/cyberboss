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
  wireTextFor,
  needsHttpTransport,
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

/**
 * The other half of the same injected bridge: its local JSON API (`POST /api/sendTextMsg`).
 *
 * It is the transport that can carry a newline, so it is the one a multi-line reply takes.
 * `code` is non-zero on success (docs/api.md §3), which this stub reproduces.
 */
function startBridgeHttp({ code = 1, msg = "success", answer = true, identityWxid = "" } = {}) {
  const http = require("node:http");
  const received = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      received.push({ method: request.method, url: request.url, body: Buffer.concat(chunks).toString("utf8") });
      if (!answer) {
        response.destroy();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      if (identityWxid && request.url === "/api/userInfo") {
        response.end(JSON.stringify({ code: 1, msg: "success", data: { wxid: identityWxid, account: "tester" } }));
        return;
      }
      response.end(JSON.stringify({ code, msg, data: null }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        received,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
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

test("sendText still sends a single-line body as the folded outbox record", async () => {
  const root = makeBridgeRoot();
  const answer = answerNextCommand(root);
  await sendText({ to: "filehelper", text: "  hello   bridge  ", root, timeoutMs: 3_000 });
  clearInterval(answer);
  const line = fs.readFileSync(bridgePaths(root).outbox, "utf8");
  assert.equal(line.split("\t").length, 4, "one record, four tab-separated fields");
  assert.equal(line.split("\t")[3], "hello   bridge", "outer whitespace is trimmed, the rest is kept");
  assert.equal(line.endsWith("\n"), false, "the outbox line is written without a trailing newline");
});

test("a body with a break or a tab goes over the HTTP API, never the outbox record", async () => {
  // The outbox record is one line of tab-separated fields, so a break or a tab in the body
  // either breaks the framing or has to be folded away. Folding is what turned every
  // multi-line reply into a single line (measured 2026-10-14, localId=427 had 0 newlines),
  // so text that has breaks takes the bridge's JSON API instead - and never touches the file.
  const root = makeBridgeRoot();
  const stub = await startBridgeHttp();
  const body = "line1\n\nline3\tend";
  const result = await sendText({ to: "filehelper", text: body, root, httpUrl: stub.url, timeoutMs: 2_000 });
  await stub.close();

  assert.equal(result.ok, true, "the bridge's non-zero code means success");
  assert.equal(result.transport, "http");
  assert.equal(stub.received.length, 1);
  assert.equal(stub.received[0].url, "/api/sendTextMsg");
  const sent = JSON.parse(stub.received[0].body);
  assert.equal(sent.wxid, "filehelper");
  assert.equal(sent.msg, body, "the body arrives with its newlines and tab intact");
  assert.equal(fs.existsSync(bridgePaths(root).outbox), false, "no folded record was written");
});

test("a refused HTTP send is reported, not retried as a folded file record", async () => {
  const root = makeBridgeRoot();
  const stub = await startBridgeHttp({ code: 0, msg: "send failed" });
  const result = await sendText({ to: "filehelper", text: "a\nb", root, httpUrl: stub.url, timeoutMs: 2_000 });
  await stub.close();
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(bridgePaths(root).outbox), false, "the same refused call is not repeated over the file");
});

test("an unreachable HTTP listener falls back to the folded record and says so", async () => {
  // A one-line reply still beats no reply, but the caller must be able to see that the shape
  // changed: this is exactly the degradation the operator complained about being silent.
  const root = makeBridgeRoot();
  const answer = answerNextCommand(root);
  const result = await sendText({
    to: "filehelper",
    text: "line1\nline2",
    root,
    httpUrl: "http://127.0.0.1:9", // discard port: nothing listens there
    timeoutMs: 3_000,
  });
  clearInterval(answer);
  assert.equal(result.ok, true);
  assert.equal(result.transport, "file");
  assert.match(result.message, /folded/, "the fold is part of what the caller reports");
  assert.equal(fs.readFileSync(bridgePaths(root).outbox, "utf8").split("\t")[3], "line1 line2");
});

test("wireTextFor describes the transport that will actually be used", () => {
  assert.equal(needsHttpTransport("plain"), false);
  assert.equal(needsHttpTransport("two\nlines"), true);
  assert.equal(needsHttpTransport("tab\there"), true);
  assert.equal(wireTextFor("  plain  "), "plain");
  assert.equal(wireTextFor("first\n\nthird"), "first\n\nthird", "a body with breaks keeps them");
  assert.throws(() => wireTextFor("   "), /non-empty/);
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
  // A dead HTTP endpoint as well: the fallback asks the bridge itself before believing the
  // heartbeat file, and this test is about nobody answering at all.
  await assert.rejects(
    () => sendWeChatBridgeText({}, { text: "hi", talker: "filehelper", root, httpUrl: "http://127.0.0.1:9" }),
    (error) => error.code === "BRIDGE_UNAVAILABLE"
  );
});

// Measured 2026-11-03: heartbeat.txt had not been written since 06:12Z while the injected
// hook answered POST /api/userInfo as wxid_ty69l7hjiqt012. The heartbeat is bookkeeping for
// the FILE queue; refusing on it alone turned a live bridge into hours of dropped replies.
test("a stale heartbeat with a live HTTP API sends over HTTP instead of refusing", async () => {
  const root = makeBridgeRoot({ heartbeat: true, ageMs: 60 * 60_000 });
  const stub = await startBridgeHttp({ identityWxid: "wxid_ty69l7hjiqt012" });
  try {
    const result = await sendWeChatBridgeText({}, {
      text: "reply after a stale heartbeat",
      talker: "wxid_example",
      root,
      httpUrl: stub.url,
      resolveLabel: (talker) => `label:${talker}`,
    });
    assert.equal(result.dispatched, true);
    assert.equal(result.verified, true);
    assert.equal(result.provider, "wechat-bridge");
    const urls = stub.received.map((entry) => entry.url);
    assert.ok(urls.includes("/api/userInfo"), "the fallback must ask the bridge who it serves");
    assert.ok(urls.includes("/api/sendTextMsg"), "and then send through the same HTTP API");
    const outbox = path.join(root, "bridge", "outbox", "next.txt");
    const queued = fs.existsSync(outbox) ? fs.readFileSync(outbox, "utf8").trim() : "";
    assert.equal(queued, "", "the dead file queue must not receive the message");
  } finally {
    await stub.close();
  }
});

test("a body forced over HTTP reports a refused API call instead of folding into the dead queue", async () => {
  const root = makeBridgeRoot({ heartbeat: true, ageMs: 60 * 60_000 });
  const stub = await startBridgeHttp({ code: 0, msg: "refused", identityWxid: "wxid_ty69l7hjiqt012" });
  try {
    await assert.rejects(
      () => sendText({ to: "filehelper", text: "plain line", root, httpUrl: stub.url, forceHttp: true, timeoutMs: 2_000 }),
      (error) => /refused|code=0/i.test(String(error.message)),
    );
  } finally {
    await stub.close();
  }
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

test("the echo ledger holds the text that reached the conversation, breaks and all", async () => {
  // The reader compares the row it reads verbatim against this ledger. For a multi-line body the
  // conversation receives the text itself (over the JSON API), so THAT is what the ledger has to
  // hold: recording the folded form instead left the reply unrecognised, the bot read its own
  // words back as operator input and answered them with an orphan 处理中 (measured 2026-10-14 in
  // the 美女 window, 10:19 and 10:21).
  const root = makeBridgeRoot();
  const stub = await startBridgeHttp();
  const { SentLedger } = require("../src/integrations/wechat-cua/loop");
  const ledger = new SentLedger();
  const label = "\u7f8e\u5973";
  const raw = "\u7b2c\u4e00\u884c\n\u7b2c\u4e8c\u884c\n\u00b7 \u7b2c\u4e09\u884c";

  const result = await sendWeChatBridgeText({}, {
    text: raw,
    talker: "wxid_example",
    chatLabel: label,
    root,
    ledger,
    httpUrl: stub.url,
    resolveLabel: () => label,
  });
  await stub.close();

  const delivered = JSON.parse(stub.received[0].body).msg;
  assert.equal(result.dispatched, true);
  assert.equal(delivered, raw, "the conversation gets the breaks the caller wrote");
  assert.equal(ledger.matches(label, delivered), true, "the row read back is recognised as ours");
  assert.equal(ledger.matches("wxid_example", delivered), true);
});

test("the client reports the wire text of whichever transport ran", async () => {
  // The ledger must hold what a reader reads back, and only the client knows which transport
  // actually carried the body: a multi-line send that cannot reach the JSON API is folded onto
  // the file record, so "the text I was handed" is the wrong answer for it.
  const viaHttpRoot = makeBridgeRoot();
  const stub = await startBridgeHttp();
  const viaHttp = await sendText({
    to: "filehelper", text: "first\nsecond", root: viaHttpRoot, httpUrl: stub.url, timeoutMs: 2_000,
  });
  await stub.close();
  assert.equal(viaHttp.transport, "http");
  assert.equal(viaHttp.wireText, "first\nsecond", "the JSON API carries the breaks");

  const viaFileRoot = makeBridgeRoot();
  const answer = answerNextCommand(viaFileRoot);
  const viaFile = await sendText({
    to: "filehelper",
    text: "first\nsecond",
    root: viaFileRoot,
    httpUrl: "http://127.0.0.1:9", // discard port: the fold fallback runs
    timeoutMs: 3_000,
  });
  clearInterval(answer);
  assert.equal(viaFile.transport, "file");
  assert.equal(viaFile.wireText, "first second", "the fallback record carries the folded text");
});

test("a folded fallback is recorded in the echo ledger as the folded text", async () => {
  // The hole this closes, measured 2026-10-14: the ledger held `wireTextFor(text)` - the
  // verbatim body - while the send had fallen back to the file queue and landed folded. The
  // reader compares the row verbatim, so our own reply was never attributed, was delivered as
  // "the operator typing", and was answered with an orphan 处理中 (柳毓琳 22:22:04 → 22:22:05).
  const root = makeBridgeRoot();
  const answer = answerNextCommand(root);
  const { SentLedger } = require("../src/integrations/wechat-cua/loop");
  const ledger = new SentLedger();
  const label = "\u67f3\u6bd3\u7433";
  const raw = "\u7b2c\u4e00\u884c\n\u7b2c\u4e8c\u884c";

  const result = await sendWeChatBridgeText({}, {
    text: raw,
    talker: "wxid_example",
    chatLabel: label,
    root,
    ledger,
    httpUrl: "http://127.0.0.1:9",
    timeoutMs: 3_000,
    resolveLabel: () => label,
  });
  clearInterval(answer);

  const landed = fs.readFileSync(bridgePaths(root).outbox, "utf8").split("\t")[3];
  assert.equal(result.dispatched, true);
  assert.equal(landed, "第一行 第二行", "the file record is the folded body");
  assert.equal(ledger.matches(label, landed), true, "the folded row is recognised as ours");
  assert.equal(ledger.matches("wxid_example", landed), true);
});
