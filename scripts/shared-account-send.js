#!/usr/bin/env node
"use strict";

/**
 * Send one text as the account, through whichever transport this deployment has.
 *
 * Why this exists: every standalone tool that has to *send* (the heartbeat canary
 * runner, the restart-notification dispatch, `repair-verify.js`) used to post to the
 * WeFlow UIA bridge at `CYBERBOSS_WEFLOW_BRIDGE_BASE_URL`. The wechat-db/CUA cutover
 * retired that bridge - the service logs `WeFlow UIA bridge skipped` and nothing
 * listens on 8776 - so all three failed with `fetch failed` while the bot itself was
 * able to send perfectly well. Measured 2026-10-09.
 *
 * One transport decision lives here: CUA when `CYBERBOSS_ENABLE_WECHAT_CUA=true`
 * (the same `sendWeChatCuaText` the bot's own replies use), the bridge otherwise, so
 * an older deployment keeps its behaviour unchanged.
 *
 * The send is deliberately NOT ledger-claimed: a verification trigger has to stay an
 * *unclaimed* outgoing row, because that is exactly what makes the bot treat it as
 * same-account manual input and answer it. The bridge path never touched the ledger
 * either; the canary's manifest is what proves the round trip.
 *
 * Both transports return the same receipt vocabulary:
 *   { transport, dispatched, verified, localId, chat, uncertain, verificationError,
 *     targetVerified?, selectedContact?, verifiedTalker?, elapsedMs, raw }
 */

const { sendWeChatCuaText } = require("../src/integrations/wechat-cua/outbound");

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeBaseUrl(value) {
  return normalizeText(value).replace(/\/+$/, "");
}

/** CUA: the bot's own write path. The ledger claim is optional and off by default. */
async function sendViaCua(config, {
  talker = "",
  text = "",
  contact = "",
  chatLabel = "",
  // A verification trigger must stay UNCLAIMED so the bot reads it as same-account
  // manual input; a system notice (the restart notification) must be claimed so the bot
  // does not answer its own notice and so the notice can be reconciled to `verified`.
  // The caller decides, and the default is the conservative one.
  messageLedger = null,
  messageKind = "",
  idempotencyKey = "",
  sendImpl = sendWeChatCuaText,
} = {}) {
  const startedAtMs = Date.now();
  const result = await sendImpl(config, {
    talker,
    text,
    contact,
    chatLabel,
    messageLedger: messageLedger || null,
    ...(messageLedger ? { messageKind, idempotencyKey } : {}),
  });
  const chat = normalizeText(result?.chat);
  const expectedChat = normalizeText(chatLabel || contact);
  return {
    transport: "wechat-cua",
    dispatched: result?.dispatched === true,
    verified: result?.verified === true,
    localId: normalizeText(result?.localId),
    chat,
    // The client asserts the open conversation's title while it types, so a
    // successful dispatch to the expected label IS the target proof. Report it in
    // the same field the bridge callers already check.
    targetVerified: expectedChat === "" || chat === expectedChat,
    selectedContact: chat,
    verifiedTalker: normalizeText(talker),
    uncertain: result?.uncertain === true,
    verificationError: normalizeText(result?.verificationError),
    elapsedMs: Date.now() - startedAtMs,
    raw: result || null,
  };
}

/** Bridge: the legacy path, unchanged, for deployments that still run it. */
async function sendViaBridge({
  bridgeBaseUrl = "",
  talker = "",
  text = "",
  contact = "",
  timeoutSeconds = 120,
  requireDesktopIdleSeconds = 0,
  exactContact = false,
  fetchImpl = fetch,
} = {}) {
  const base = normalizeBaseUrl(bridgeBaseUrl);
  if (!base) {
    throw new Error("sendAccountText needs a bridge base url when CUA is disabled");
  }
  const startedAtMs = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(30, timeoutSeconds) * 1_000);
  let status = 0;
  let body = null;
  try {
    const response = await fetchImpl(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        contact,
        talker,
        text,
        timeout: Math.max(1, Math.ceil(timeoutSeconds)),
        ...(requireDesktopIdleSeconds > 0 ? { requireDesktopIdleSeconds } : {}),
        ...(exactContact ? { exactContact: true, expectedContact: contact, expectedTalker: talker } : {}),
      }),
      signal: controller.signal,
    });
    status = response.status;
    const raw = await response.text();
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = { raw };
    }
  } finally {
    clearTimeout(timer);
  }
  return {
    transport: "weflow-uia",
    status,
    dispatched: status === 200 && body?.dispatched === true,
    verified: body?.verified === true,
    localId: normalizeText(body?.localId),
    chat: normalizeText(body?.selectedContact || contact),
    targetVerified: body?.targetVerified === true,
    selectedContact: normalizeText(body?.selectedContact),
    verifiedTalker: normalizeText(body?.verifiedTalker),
    uncertain: body?.uncertain === true,
    verificationError: normalizeText(body?.verificationError),
    elapsedMs: Date.now() - startedAtMs,
    raw: body,
  };
}

/**
 * Send one text as the account.
 *
 * @param {object} options
 * @param {object} [options.config]   a `readConfig()`-shaped object (for `wechatCuaEnabled`)
 * @param {string} [options.bridgeBaseUrl]
 */
async function sendAccountText(options = {}) {
  const config = options.config || {};
  if (config.wechatCuaEnabled === true) {
    return sendViaCua(config, options);
  }
  return sendViaBridge(options);
}

module.exports = {
  sendAccountText,
  sendViaBridge,
  sendViaCua,
};
