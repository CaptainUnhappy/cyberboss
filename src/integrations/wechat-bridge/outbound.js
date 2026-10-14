"use strict";

/**
 * Bridge-backed text sender.
 *
 * Mirrors the contract of `sendWeChatCuaText` (integrations/wechat-cua/outbound.js) so the
 * channel adapter can swap drivers without the ledger or the stream layer noticing:
 * same result vocabulary (`dispatched` / `verified` / `localId` / `chat`), same echo
 * bookkeeping in the shared message ledger.
 *
 * Why the ledger matters here: the inbound reader polls the WeChat database and treats a
 * new outgoing row as "ours" only when the ledger already holds that text. Sending through
 * the bridge without recording the echo makes the bot answer its own message (measured
 * 2026-10-02 on the CUA path, same rule applies to every driver).
 *
 * Difference from CUA: `verified` here means the injected worker reported success from the
 * client's own send function - there is no composer or preview row to check, and the window
 * is never touched.
 */

const { sendText, probeBridge, resolveBridgeRoot } = require("./client");
const { resolveChatLabel, sharedLedger } = require("../wechat-cua/outbound");

const DEFAULT_TALKER = "filehelper";
const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * @param {object} config         bot config (unused today; kept for signature parity)
 * @param {object} options
 * @param {string} options.text   message body
 * @param {string} [options.talker]   recipient wxid (preferred)
 * @param {string} [options.contact]  recipient fallback
 * @param {string} [options.chatLabel] exact conversation label, for ledger attribution only
 * @param {string} [options.messageKind]
 * @param {string} [options.idempotencyKey]
 * @param {object} [options.messageLedger] ledger to record the echo in (defaults to the shared one)
 * @param {(talker: string, opts?: object) => string} [options.resolveLabel]
 * @param {string} [options.root]      bridge checkout root
 * @param {number} [options.timeoutMs] result wait budget
 * @returns {Promise<{dispatched: boolean, verified: boolean, localId: string, chat: string,
 *   provider: string, message: string, seq: string}>}
 */
async function sendWeChatBridgeText(config = {}, {
  text = "",
  talker = "",
  contact = "",
  chatLabel = "",
  messageKind = "",
  idempotencyKey = "",
  messageLedger = null,
  ledger = sharedLedger,
  resolveLabel = resolveChatLabel,
  root = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const content = String(text || "");
  if (!content.trim()) {
    throw new Error("sendWeChatBridgeText needs non-empty text");
  }

  const recipient = String(talker || contact || "").trim();
  if (!recipient) {
    throw new Error("sendWeChatBridgeText needs a recipient wxid (talker/contact)");
  }

  const chat = chatLabel || resolveLabel(recipient, { fallback: recipient || DEFAULT_TALKER });

  const health = probeBridge({ root });
  if (!health.available) {
    const error = new Error(`wechat-bridge unavailable: ${health.reason}`);
    error.code = "BRIDGE_UNAVAILABLE";
    error.bridgeRoot = health.root;
    throw error;
  }

  const result = await sendText({ to: recipient, text: content, root: resolveBridgeRoot(root), timeoutMs });

  // Record before returning - the inbound reader must know this text is ours by the time the
  // next poll happens (see the module comment). Echo attribution has to land in the SAME ledger
  // the readers query: app.js hands "ledger: sharedLedger" to both the db worker and the Cua
  // inbox, so a record anywhere else (or nowhere) makes the bot answer its own message -
  // measured 2026-10-13 as a "处理中" reply loop.
  //
  // The key matters too: the db reader matches with `peer = displayName || chatUsername`, the Cua
  // reader with the conversation label. Rather than guess which one this caller will be read back
  // as, record under both the resolved chat key and the raw recipient.
  const ledgerKeys = [...new Set([chat, recipient].map((value) => String(value || "").trim()).filter(Boolean))];
  if (ledger && typeof ledger.record === "function") {
    for (const key of ledgerKeys) ledger.record(key, content);
  }
  if (messageLedger && messageLedger !== ledger && typeof messageLedger.record === "function") {
    for (const key of ledgerKeys) messageLedger.record(key, content);
  }

  return {
    dispatched: result.ok === true,
    // The bridge's ack IS the client-side confirmation: the injected worker only writes
    // ok:true when the client's own send call succeeded.
    verified: result.ok === true,
    // The file protocol carries no message-store id, so there is nothing honest to report here.
    localId: "",
    chat,
    provider: "wechat-bridge",
    message: result.message,
    seq: result.seq,
  };
}

module.exports = {
  DEFAULT_TALKER,
  DEFAULT_TIMEOUT_MS,
  sendWeChatBridgeText,
};
