#!/usr/bin/env node
/**
 * `scripts/shared-account-send.js`: the one place that decides which write path the
 * standalone tools use.
 *
 * Both transports must return the same receipt vocabulary, because the canary runner
 * and `repair-verify.js` only care about `dispatched` / `verified` / `localId` /
 * `targetVerified`. Regression context: the WeFlow UIA bridge was retired with the
 * wechat-db/CUA cutover (nothing listens on 8776), so every trigger ended in
 * `fetch failed` while the bot itself could send fine.
 *
 * Run: node --test test/shared-account-send.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { sendAccountText, sendViaBridge, sendViaCua } = require("../scripts/shared-account-send");

test("CUA is used when the deployment enables it, and the trigger stays unclaimed", async () => {
  const calls = [];
  const receipt = await sendAccountText({
    config: { wechatCuaEnabled: true },
    talker: "wxid_canary",
    contact: "Azzy",
    text: "[Cyberboss心跳探针 trigger=x nonce=y]",
    sendImpl: async (config, options) => {
      calls.push({ config, options });
      return { dispatched: true, verified: true, localId: "9f2c1d3e4b5a6978", chat: "Azzy" };
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.talker, "wxid_canary");
  assert.equal(calls[0].options.contact, "Azzy");
  // Not claiming the ledger is the whole point: an unclaimed outgoing row is what
  // makes the bot treat the trigger as same-account manual input and answer it.
  assert.equal(calls[0].options.messageLedger, null);
  assert.deepEqual(
    { transport: receipt.transport, dispatched: receipt.dispatched, verified: receipt.verified, localId: receipt.localId, chat: receipt.chat, targetVerified: receipt.targetVerified },
    { transport: "wechat-cua", dispatched: true, verified: true, localId: "9f2c1d3e4b5a6978", chat: "Azzy", targetVerified: true }
  );
});

test("CUA reports a mismatched conversation label as an unconfirmed target", async () => {
  const receipt = await sendViaCua(
    { wechatCuaEnabled: true },
    {
      talker: "wxid_canary",
      contact: "Azzy",
      text: "hello",
      sendImpl: async () => ({ dispatched: true, verified: false, localId: "abc123", chat: "柳毓琳" }),
    }
  );
  assert.equal(receipt.dispatched, true);
  assert.equal(receipt.targetVerified, false, "typing into the wrong chat must not read as a confirmed target");
});

test("CUA failures keep their uncertainty flag so callers can retry", async () => {
  const receipt = await sendViaCua(
    { wechatCuaEnabled: true },
    {
      talker: "wxid_canary",
      text: "hello",
      sendImpl: async () => ({ dispatched: false, verified: false, localId: "", chat: "Azzy", uncertain: true, verificationError: "composer still holds the text" }),
    }
  );
  assert.equal(receipt.dispatched, false);
  assert.equal(receipt.uncertain, true);
  assert.match(receipt.verificationError, /composer/);
});

test("without CUA the legacy bridge is used, with the bridge's own proof fields", async () => {
  const seen = [];
  const receipt = await sendViaBridge({
    bridgeBaseUrl: "http://127.0.0.1:8776/",
    talker: "wxid_canary",
    contact: "Azzy",
    text: "trigger",
    timeoutSeconds: 20,
    exactContact: true,
    fetchImpl: async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) });
      return {
        status: 200,
        async text() {
          return JSON.stringify({
            dispatched: true,
            verified: true,
            localId: "249",
            selectedContact: "Azzy",
            verifiedTalker: "wxid_canary",
            targetVerified: true,
          });
        },
      };
    },
  });

  assert.equal(seen[0].url, "http://127.0.0.1:8776/api/send");
  assert.equal(seen[0].body.contact, "Azzy");
  assert.equal(seen[0].body.talker, "wxid_canary");
  assert.equal(seen[0].body.exactContact, true);
  assert.equal(receipt.transport, "weflow-uia");
  assert.equal(receipt.dispatched, true);
  assert.equal(receipt.localId, "249");
  assert.equal(receipt.targetVerified, true);
});

test("the bridge branch requires a base url instead of silently failing", async () => {
  await assert.rejects(
    () => sendAccountText({ config: { wechatCuaEnabled: false }, talker: "wxid_x", text: "hi" }),
    /bridge base url/
  );
});
