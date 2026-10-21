"use strict";

/**
 * The bridge must serve the account this deployment speaks for.
 *
 * The injected worker runs inside ONE WeChat process, and with more than one client logged
 * in on the same desktop (多开, measured 2026-10-15) it can come up inside the wrong one.
 * Nothing local looks broken then: the heartbeat is fresh, the send ack says ok, and every
 * reply simply leaves from somebody else's account. These tests pin the two halves of the
 * guard - the ping that asks the bridge who it is, and the refusal to send when the answer
 * is a different account (or no answer at all).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const {
  assertBridgeAccount,
  bridgeAccountMode,
  bridgePaths,
  expectedBridgeSelfWxid,
  fetchBridgeIdentity,
  resetBridgeIdentityCache,
} = require("../src/integrations/wechat-bridge/client");
const { sendWeChatBridgeText } = require("../src/integrations/wechat-bridge/outbound");

const ALLY = "wxid_ty69l7hjiqt012";
const AZZY = "wxid_s3178hwvzsl922";

const ACCOUNT_ENV_KEYS = [
  "CYBERBOSS_WECHAT_BRIDGE_SELF_WXID",
  "CYBERBOSS_WECHAT_DB_WXID",
  "CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE",
  "CYBERBOSS_WECHAT_BRIDGE_HTTP_URL",
];

/** Tests bring their own environment: the deployment's own .env must not leak in. */
function withCleanEnv() {
  const saved = new Map(ACCOUNT_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ACCOUNT_ENV_KEYS) delete process.env[key];
  resetBridgeIdentityCache();
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetBridgeIdentityCache();
  };
}

function makeBridgeRoot({ heartbeat = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wx-bridge-account-"));
  fs.mkdirSync(path.join(root, "bridge", "outbox"), { recursive: true });
  fs.mkdirSync(path.join(root, "bridge", "control"), { recursive: true });
  if (heartbeat) {
    fs.writeFileSync(path.join(root, "bridge", "control", "heartbeat.txt"), "alive", "utf8");
  }
  return root;
}

/** The injected worker's own answer to `POST /api/userInfo`. */
function startUserInfoStub({ wxid = ALLY, account = "ally", nickname = "Ally", code = 1 } = {}) {
  const seen = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ method: request.method, url: request.url, body: Buffer.concat(chunks).toString("utf8") });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ code, msg: code > 0 ? "success" : "not_logged_in", data: code > 0 ? { wxid, account, nickname } : null }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        seen,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test("the pinned account comes from the bridge key, else from the account this deployment reads", () => {
  assert.equal(expectedBridgeSelfWxid({ CYBERBOSS_WECHAT_BRIDGE_SELF_WXID: ALLY }), ALLY);
  assert.equal(expectedBridgeSelfWxid({ CYBERBOSS_WECHAT_DB_WXID: ALLY }), ALLY);
  // The explicit bridge pin wins: it may deliberately differ from the reader.
  assert.equal(
    expectedBridgeSelfWxid({ CYBERBOSS_WECHAT_BRIDGE_SELF_WXID: ALLY, CYBERBOSS_WECHAT_DB_WXID: AZZY }),
    ALLY
  );
  assert.equal(expectedBridgeSelfWxid({}), "");
});

test("the account policy defaults to strict, and an unknown value is not a way to opt out", () => {
  assert.equal(bridgeAccountMode({}), "strict");
  assert.equal(bridgeAccountMode({ CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE: "WARN" }), "warn");
  assert.equal(bridgeAccountMode({ CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE: "off" }), "off");
  assert.equal(bridgeAccountMode({ CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE: "maybe" }), "strict");
});

test("fetchBridgeIdentity reads the account out of the bridge's own userInfo answer", async () => {
  const stub = await startUserInfoStub({ wxid: ALLY, account: "ally-wx", nickname: "Ally" });
  const identity = await fetchBridgeIdentity({ url: stub.url, timeoutMs: 2_000 });
  await stub.close();
  assert.equal(identity.ok, true);
  assert.equal(identity.wxid, ALLY);
  assert.equal(identity.account, "ally-wx");
  assert.equal(stub.seen.length, 1);
  assert.equal(stub.seen[0].url, "/api/userInfo");
  assert.equal(stub.seen[0].method, "POST");
});

test("a logged-out bridge reports code=0 and no account, never a stale wxid", async () => {
  const stub = await startUserInfoStub({ code: 0 });
  const identity = await fetchBridgeIdentity({ url: stub.url, timeoutMs: 2_000 });
  await stub.close();
  assert.equal(identity.ok, false);
  assert.equal(identity.wxid, "");
  assert.match(identity.reason, /code=0/);
});

test("a matching account passes, and the answer is cached for the next sends", async () => {
  const restore = withCleanEnv();
  try {
    const stub = await startUserInfoStub({ wxid: ALLY });
    const first = await assertBridgeAccount({ url: stub.url, expected: ALLY, timeoutMs: 2_000 });
    const second = await assertBridgeAccount({ url: stub.url, expected: ALLY, timeoutMs: 2_000 });
    await stub.close();
    assert.equal(first.checked, true);
    assert.equal(first.ok, true);
    assert.equal(first.servingWxid, ALLY);
    assert.equal(second.ok, true);
    assert.equal(stub.seen.length, 1, "the second check is served from the identity cache");
  } finally {
    restore();
  }
});

test("a bridge serving the OTHER account is refused, not sent through", async () => {
  const restore = withCleanEnv();
  try {
    const stub = await startUserInfoStub({ wxid: AZZY, account: "azzy" });
    await assert.rejects(
      () => assertBridgeAccount({ url: stub.url, expected: ALLY, timeoutMs: 2_000 }),
      (error) => {
        assert.equal(error.code, "BRIDGE_WRONG_ACCOUNT");
        assert.equal(error.servingWxid, AZZY);
        assert.equal(error.expectedWxid, ALLY);
        assert.match(error.message, /wrong account/);
        return true;
      }
    );
    await stub.close();
  } finally {
    restore();
  }
});

test("warn mode keeps sending on a mismatch, but says so out loud", async () => {
  const restore = withCleanEnv();
  try {
    const stub = await startUserInfoStub({ wxid: AZZY });
    const result = await assertBridgeAccount({ url: stub.url, expected: ALLY, mode: "warn", timeoutMs: 2_000 });
    await stub.close();
    assert.equal(result.checked, true);
    assert.equal(result.ok, false);
    assert.equal(result.servingWxid, AZZY);
  } finally {
    restore();
  }
});

test("an unreachable identity API is refused in strict mode and tolerated in warn mode", async () => {
  const restore = withCleanEnv();
  try {
    await assert.rejects(
      // Discard port: nothing is listening, so the bridge cannot be asked who it is.
      () => assertBridgeAccount({ url: "http://127.0.0.1:9", expected: ALLY, timeoutMs: 500 }),
      (error) => error.code === "BRIDGE_ACCOUNT_UNVERIFIED"
    );
    const warned = await assertBridgeAccount({ url: "http://127.0.0.1:9", expected: ALLY, mode: "warn", timeoutMs: 500 });
    assert.equal(warned.checked, false);
    assert.equal(warned.ok, false);
  } finally {
    restore();
  }
});

test("without a pinned account (or with the check off) nothing is fetched at all", async () => {
  const restore = withCleanEnv();
  try {
    const unpinned = await assertBridgeAccount({ url: "http://127.0.0.1:9", expected: "" });
    assert.equal(unpinned.checked, false);
    assert.equal(unpinned.ok, true);
    const disabled = await assertBridgeAccount({ url: "http://127.0.0.1:9", expected: ALLY, mode: "off" });
    assert.equal(disabled.checked, false);
    assert.equal(disabled.ok, true);
  } finally {
    restore();
  }
});

test("sendWeChatBridgeText refuses to write anything when the hook serves another account", async () => {
  const restore = withCleanEnv();
  try {
    process.env.CYBERBOSS_WECHAT_BRIDGE_SELF_WXID = ALLY;
    const root = makeBridgeRoot();
    const stub = await startUserInfoStub({ wxid: AZZY });
    await assert.rejects(
      () => sendWeChatBridgeText({}, {
        text: "reply text",
        talker: "wxid_example",
        root,
        httpUrl: stub.url,
        resolveLabel: (talker) => talker,
      }),
      (error) => error.code === "BRIDGE_WRONG_ACCOUNT"
    );
    await stub.close();
    assert.equal(
      fs.existsSync(bridgePaths(root).outbox),
      false,
      "not one command may reach the outbox of a hook that serves another account"
    );
  } finally {
    restore();
  }
});

test("sendWeChatBridgeText sends normally once the hook serves the pinned account", async () => {
  const restore = withCleanEnv();
  try {
    process.env.CYBERBOSS_WECHAT_BRIDGE_SELF_WXID = ALLY;
    const root = makeBridgeRoot();
    const stub = await startUserInfoStub({ wxid: ALLY });
    const watcher = setInterval(() => {
      const outbox = bridgePaths(root).outbox;
      if (!fs.existsSync(outbox)) return;
      const line = fs.readFileSync(outbox, "utf8");
      if (!line.trim()) return;
      clearInterval(watcher);
      const [seq] = line.split("\t");
      fs.writeFileSync(bridgePaths(root).resultFor(seq), JSON.stringify({ ok: true, seq, command: "send_text" }), "utf8");
    }, 20);
    watcher.unref?.();

    const result = await sendWeChatBridgeText({}, {
      text: "hello",
      talker: "wxid_example",
      root,
      httpUrl: stub.url,
      timeoutMs: 3_000,
      resolveLabel: (talker) => talker,
    });
    clearInterval(watcher);
    await stub.close();
    assert.equal(result.dispatched, true);
    assert.equal(stub.seen.length, 1, "the identity was checked exactly once before sending");
  } finally {
    restore();
  }
});
