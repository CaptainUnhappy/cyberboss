"use strict";

/**
 * wechat-bridge file and picture sending contract.
 *
 * Three things are pinned here, all learned the hard way on 2026-10-18:
 *
 *  1. `/api/sendFileMsg` takes `{wxid, filePath}` and answers with the bridge's inverted code
 *     convention (non-zero = accepted). A path that does not exist must never reach it.
 *  2. File echoes are recorded under the FILE NAME, because that is the only text a `kind=file`
 *     row carries once it is read back (body empty, name in `title`). Recording nothing - or
 *     the (empty) body - is what made the bot answer its own file with "处理中".
 *  3. Pictures have neither a body nor a predictable name (WeChat files them under a hash of its
 *     own payload), so their echo is a ONE-SHOT token per conversation, spent by the next
 *     outgoing picture row.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const {
  sendFileViaHttp,
  sendImageViaHttp,
  resetBridgeIdentityCache,
} = require("../src/integrations/wechat-bridge/client");
const {
  sendWeChatBridgeFile,
  sendWeChatBridgeImage,
} = require("../src/integrations/wechat-bridge/outbound");
const { echoTextFor } = require("../src/integrations/wechat-db/inbox");
const { SentLedger } = require("../src/integrations/wechat-cua/loop");

const SELF_WXID = "wxid_selftest012345";

function makeBridgeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wx-bridge-file-"));
  fs.mkdirSync(path.join(root, "bridge", "control"), { recursive: true });
  fs.writeFileSync(path.join(root, "bridge", "control", "heartbeat.txt"), "alive", "utf8");
  return root;
}

/** The bridge's local JSON API, with just the routes this path uses. */
async function startBridgeHttp({ identityWxid = SELF_WXID } = {}) {
  const calls = [];
  const imageCalls = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const send = (payload) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };
      if (request.url === "/api/userInfo") {
        send({ code: 1, msg: "success", data: { wxid: identityWxid, account: "selftest" } });
        return;
      }
      if (request.url === "/api/sendFileMsg") {
        calls.push(JSON.parse(body || "{}"));
        send({ code: 1, msg: "success", data: { message: "success" } });
        return;
      }
      if (request.url === "/api/sendImagesMsg") {
        imageCalls.push(JSON.parse(body || "{}"));
        send({ code: 1, msg: "success", data: { message: "success" } });
        return;
      }
      send({ code: 0, msg: "unexpected route" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    imageCalls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The ledger the readers consult: text equality, exactly like SentLedger. */
function makeLedger() {
  const entries = new Map();
  return {
    entries,
    record(peer, text) {
      const list = entries.get(peer) || [];
      list.push(String(text));
      entries.set(peer, list);
    },
    matches(peer, preview) {
      const list = entries.get(peer) || [];
      return list.includes(String(preview || ""));
    },
  };
}

function withEnv(patch, fn) {
  const previous = {};
  for (const key of Object.keys(patch)) {
    previous[key] = process.env[key];
    process.env[key] = patch[key];
  }
  resetBridgeIdentityCache();
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetBridgeIdentityCache();
    });
}

function makeTmpFile(name, content = "0123456789") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-file-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, "utf8");
  return file;
}

test("sendFileViaHttp posts the absolute path to /api/sendFileMsg", async () => {
  const root = makeBridgeRoot();
  const bridge = await startBridgeHttp();
  const file = makeTmpFile("report.pdf");
  try {
    const result = await sendFileViaHttp({
      to: "wxid_peer0123456789",
      filePath: file,
      root,
      url: bridge.url,
    });
    assert.equal(result.ok, true);
    assert.equal(result.fileName, "report.pdf");
    assert.equal(result.fileSize, 10);
    assert.equal(result.wireText, "report.pdf");
    assert.deepEqual(bridge.calls, [{ wxid: "wxid_peer0123456789", filePath: file }]);
    const log = fs.readFileSync(path.join(root, "bridge", "control", "sends.jsonl"), "utf8").trim().split("\n");
    assert.equal(JSON.parse(log.at(-1)).transport, "http-file");
  } finally {
    await bridge.close();
  }
});

test("sendFileViaHttp refuses a missing path before it reaches the bridge", async () => {
  const root = makeBridgeRoot();
  const bridge = await startBridgeHttp();
  try {
    await assert.rejects(
      () => sendFileViaHttp({
        to: "wxid_peer0123456789",
        filePath: path.join(os.tmpdir(), "definitely-not-here-20261018.bin"),
        root,
        url: bridge.url,
      }),
      /needs an existing regular file/
    );
    assert.equal(bridge.calls.length, 0);
  } finally {
    await bridge.close();
  }
});

test("sendFileViaHttp refuses a directory and an unknown display label", async () => {
  const root = makeBridgeRoot();
  const bridge = await startBridgeHttp();
  try {
    await assert.rejects(
      () => sendFileViaHttp({ to: "wxid_peer0123456789", filePath: os.tmpdir(), root, url: bridge.url }),
      /needs an existing regular file/
    );
    await assert.rejects(
      () => sendFileViaHttp({ to: "no-such-contact-20261018", filePath: __filename, root, url: bridge.url }),
      (error) => error.code === "BRIDGE_BAD_RECIPIENT"
    );
    assert.equal(bridge.calls.length, 0);
  } finally {
    await bridge.close();
  }
});

test("sendWeChatBridgeFile records the file name under both ledger keys", async () => {
  const root = makeBridgeRoot();
  const bridge = await startBridgeHttp();
  const file = makeTmpFile("BV1HWJa61E9M_demo.mp4", Buffer.alloc(2048, 7));
  const ledger = makeLedger();
  try {
    await withEnv({ CYBERBOSS_WECHAT_BRIDGE_SELF_WXID: SELF_WXID }, async () => {
      const result = await sendWeChatBridgeFile({}, {
        filePath: file,
        talker: "wxid_peer0123456789",
        chatLabel: "大-自测 <-> 小-桥",
        ledger,
        root,
        httpUrl: bridge.url,
      });
      assert.equal(result.dispatched, true);
      assert.equal(result.verified, true);
      assert.equal(result.provider, "wechat-bridge");
      assert.equal(result.fileName, "BV1HWJa61E9M_demo.mp4");
      assert.equal(result.fileSize, 2048);
    });
    assert.equal(ledger.matches("大-自测 <-> 小-桥", "BV1HWJa61E9M_demo.mp4"), true);
    assert.equal(ledger.matches("wxid_peer0123456789", "BV1HWJa61E9M_demo.mp4"), true);
    assert.equal(echoTextFor({ kind: "file", title: "BV1HWJa61E9M_demo.mp4", text: "" }), "BV1HWJa61E9M_demo.mp4");
    assert.equal(echoTextFor({ kind: "text", title: "", text: "处理中" }), "处理中");
  } finally {
    await bridge.close();
  }
});

test("sendWeChatBridgeImage posts imagePath and spends one media token per send", async () => {
  const root = makeBridgeRoot();
  const bridge = await startBridgeHttp();
  const file = makeTmpFile("probe.png");
  const ledger = new SentLedger();
  try {
    await withEnv({ CYBERBOSS_WECHAT_BRIDGE_SELF_WXID: SELF_WXID }, async () => {
      const result = await sendWeChatBridgeImage({}, {
        filePath: file,
        talker: "wxid_peer0123456789",
        chatLabel: "大-自测 <-> 小-桥",
        ledger,
        root,
        httpUrl: bridge.url,
      });
      assert.equal(result.dispatched, true);
      assert.equal(result.provider, "wechat-bridge");
      assert.equal(result.localId, "");
    });
    assert.deepEqual(bridge.imageCalls, [{ wxid: "wxid_peer0123456789", imagePath: file }]);
    const atMs = Date.now();
    // One expectation per key, and each can only be spent once.
    assert.equal(Boolean(ledger.consumeMedia("大-自测 <-> 小-桥", { kind: "image", atMs })), true);
    assert.equal(Boolean(ledger.consumeMedia("大-自测 <-> 小-桥", { kind: "image", atMs })), false);
    assert.equal(Boolean(ledger.consumeMedia("wxid_peer0123456789", { kind: "image", atMs })), true);
    assert.equal(Boolean(ledger.consumeMedia("wxid_peer0123456789", { kind: "image", atMs })), false);
    // A kind mismatch is not a match.
    ledger.expectMedia("wxid_peer0123456789", { kind: "video", sentAtMs: atMs });
    assert.equal(Boolean(ledger.consumeMedia("wxid_peer0123456789", { kind: "image", atMs })), false);
    assert.equal(Boolean(ledger.consumeMedia("wxid_peer0123456789", { kind: "video", atMs })), true);
    // A row written long after the send is the operator, not us.
    ledger.expectMedia("wxid_peer0123456789", { kind: "image", sentAtMs: atMs });
    assert.equal(Boolean(ledger.consumeMedia("wxid_peer0123456789", { kind: "image", atMs: atMs + 300_000 })), false);
    // Skew regression (measured 2026-10-19: the row carried create_time 14.5 s AFTER the send).
    ledger.expectMedia("wxid_peer0123456789", { kind: "image", sentAtMs: atMs });
    assert.equal(Boolean(ledger.consumeMedia("wxid_peer0123456789", { kind: "image", atMs: atMs + 14_500 })), true);
    // ... and one written before it is not ours either.
    ledger.expectMedia("wxid_peer0123456789", { kind: "image", sentAtMs: atMs });
    assert.equal(Boolean(ledger.consumeMedia("wxid_peer0123456789", { kind: "image", atMs: atMs - 60_000 })), false);
    // The gates below get a clean ledger: the two window assertions above deliberately leave
    // their expectations unspent, and a stale one would answer for the wrong row.
    const gated = new SentLedger();
    gated.expectMedia("wxid_peer0123456789", { kind: "image", sentAtMs: atMs, sizeHint: "64x64" });
    assert.equal(Boolean(gated.consumeMedia("wxid_peer0123456789", {
      kind: "image", atMs, sizeHint: "32x32", quality: "original",
    })), false);
    assert.equal(Boolean(gated.consumeMedia("wxid_peer0123456789", {
      kind: "image", atMs, sizeHint: "600x600", quality: "thumbnail",
    })), true);
    gated.expectMedia("wxid_peer0123456789", { kind: "image", sentAtMs: atMs, sizeHint: "64x64" });
    assert.equal(Boolean(gated.consumeMedia("wxid_peer0123456789", {
      kind: "image", atMs, sizeHint: "64x64", quality: "original",
    })), true);
  } finally {
    await bridge.close();
  }
});

test("sendImageViaHttp refuses a missing path", async () => {
  const root = makeBridgeRoot();
  const bridge = await startBridgeHttp();
  try {
    await assert.rejects(
      () => sendImageViaHttp({
        to: "wxid_peer0123456789",
        filePath: path.join(os.tmpdir(), "no-image-20261018.png"),
        root,
        url: bridge.url,
      }),
      /needs an existing regular file/
    );
    assert.equal(bridge.imageCalls.length, 0);
  } finally {
    await bridge.close();
  }
});

test("sendWeChatBridgeFile refuses to send as another account", async () => {
  const root = makeBridgeRoot();
  const bridge = await startBridgeHttp({ identityWxid: "wxid_someone_else" });
  const file = makeTmpFile("x.zip", "PK");
  try {
    await withEnv({ CYBERBOSS_WECHAT_BRIDGE_SELF_WXID: SELF_WXID }, async () => {
      await assert.rejects(
        () => sendWeChatBridgeFile({}, {
          filePath: file,
          talker: "wxid_peer0123456789",
          ledger: makeLedger(),
          root,
          httpUrl: bridge.url,
        }),
        (error) => error.code === "BRIDGE_WRONG_ACCOUNT"
      );
    });
    assert.equal(bridge.calls.length, 0);
  } finally {
    await bridge.close();
  }
});
