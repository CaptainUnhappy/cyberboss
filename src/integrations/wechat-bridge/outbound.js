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

const fs = require("node:fs");
const path = require("node:path");

const {
  sendText,
  sendFileViaHttp,
  sendImageViaHttp,
  probeBridge,
  fetchBridgeIdentity,
  resolveBridgeRoot,
  wireTextFor,
  toWireText,
  assertBridgeAccount,
} = require("./client");
const { resolveChatLabel, sharedLedger } = require("../wechat-cua/outbound");
const { imageSizeHint } = require("./image-size");
const { loadExpectations, saveExpectations } = require("./media-expect-store");

// Warm start: a restart inside the expectation window must not turn our own picture into
// operator input when the reader is configured to replay on start. Failures here leave the
// ledger memory-only and are never allowed to affect a send.
try {
  loadExpectations(sharedLedger);
} catch {
  /* expectations are a hint, not state the service depends on */
}

const DEFAULT_TALKER = "filehelper";
const DEFAULT_TIMEOUT_MS = 20_000;
// A file send is one HTTP call that the client answers as soon as it has accepted the path, so
// it does not need the result-file budget a text send waits out.
const DEFAULT_FILE_TIMEOUT_MS = 30_000;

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
  httpUrl = "",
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
  let forceHttp = false;
  if (!health.available) {
    // The heartbeat file is bookkeeping written by the file-protocol worker; the injected
    // hook itself answers a JSON API (`POST /api/userInfo`, `POST /api/sendTextMsg`), and
    // that API is what the account pin - and the watchdog's hook guard - already
    // interrogate. Measured 2026-11-03: heartbeat.txt had not been written since 06:12Z
    // while POST http://127.0.0.1:19088/api/userInfo answered
    // {"code":1,"msg":"success","data":{"wxid":"wxid_ty69l7hjiqt012",...}}, so every reply
    // was refused with BRIDGE_UNAVAILABLE for hours - a live bridge declared dead by a
    // stale file. Ask the bridge itself before believing the file, and if it answers, send
    // over HTTP instead of dropping the message.
    let identity = null;
    try {
      identity = await fetchBridgeIdentity({ url: httpUrl });
    } catch (error) {
      identity = { ok: false, reason: String(error?.message || error), wxid: "" };
    }
    if (!identity.ok) {
      const error = new Error(
        `wechat-bridge unavailable: ${health.reason}; `
        + `the bridge's HTTP API did not answer either: ${identity.reason || "identity unavailable"}`,
      );
      error.code = "BRIDGE_UNAVAILABLE";
      error.bridgeRoot = health.root;
      throw error;
    }
    forceHttp = true;
    console.log(
      `[cyberboss] bridge heartbeat is stale (${health.reason}); `
      + `its HTTP API answers as ${identity.wxid || "the pinned account"}, sending over HTTP`,
    );
  }

  // The hook lives inside ONE WeChat process, and that process is the identity every reply
  // leaves from. With more than one client logged in on this desktop (澶氬紑) the worker can sit
  // in the wrong account - the heartbeat stays fresh and the send still "succeeds", so nothing
  // downstream can tell. Ask the bridge who it serves before anything is written; `strict`
  // (the default) throws BRIDGE_WRONG_ACCOUNT / BRIDGE_ACCOUNT_UNVERIFIED instead of sending
  // as somebody else.
  // Note: 澶氬紑涓嬬殑璐﹀彿 pin 涓?fail-closed 閫夋嫨瑙?.agents/notes/implemented/bug-fix/2026-10-15-bridge-hook-serves-pinned-account.md
  await assertBridgeAccount({ root, url: httpUrl });

  const result = await sendText({ to: recipient, text: content, root: resolveBridgeRoot(root), timeoutMs, httpUrl, forceHttp });

  // Record before returning - the inbound reader must know this text is ours by the time the
  // next poll happens (see the module comment). Echo attribution has to land in the SAME ledger
  // the readers query: app.js hands "ledger: sharedLedger" to both the db worker and the Cua
  // inbox, so a record anywhere else (or nowhere) makes the bot answer its own message -
  // measured 2026-10-13 as a "澶勭悊涓? reply loop.
  //
  // The key matters too: the db reader matches with `peer = displayName || chatUsername`, the Cua
  // reader with the conversation label. Rather than guess which one this caller will be read back
  // as, record under both the resolved chat key and the raw recipient.
  //
  // The TEXT matters most of all, and it is the text that ACTUALLY reaches the conversation:
  // `result.wireText`, reported by the client for whichever transport ran. A body with a break
  // goes over the bridge's JSON API verbatim; a body without one travels as the folded outbox
  // record. Guessing here from the input text is what the 2026-10-14 orphan acks came from:
  // `wireTextFor(content)` answers "verbatim" for a multi-line body even when that send then
  // fell back to the file queue and landed folded, so the row could never be attributed and the
  // bot answered itself with "澶勭悊涓? (measured 2026-10-14, 缇庡コ 10:19 / 鏌虫瘬鐞?22:22). The
  // reader compares the row verbatim (`SentLedger.matches` = equality or prefix), so the ledger
  // gets the client's own answer rather than a second opinion about it.
  const wireText = String(result.wireText ?? wireTextFor(content));
  const ledgerKeys = [...new Set([chat, recipient].map((value) => String(value || "").trim()).filter(Boolean))];
  const ledgerTexts = [...new Set([wireText, toWireText(wireText)].filter(Boolean))];
  if (ledger && typeof ledger.record === "function") {
    for (const key of ledgerKeys) for (const text of ledgerTexts) ledger.record(key, text);
  }
  if (messageLedger && messageLedger !== ledger && typeof messageLedger.record === "function") {
    for (const key of ledgerKeys) for (const text of ledgerTexts) messageLedger.record(key, text);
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

/**
 * Send one file through the injected bridge.
 *
 * Contract parity with `sendWeChatBridgeText` on purpose: the channel adapter, the reply
 * lifecycle and the echo ledger all speak `dispatched / verified / localId / chat`, so the file
 * path must not invent a second vocabulary. What differs is the echo key.
 *
 * A file row comes back from the database reader as `kind=file` with an empty body and the name
 * in `title` (scripts/wechat-db-inbox-read.py: `text = "" if title else "[鏂囦欢]"`). The ledger
 * therefore gets the FILE NAME, under both keys a reader can use - the resolved chat label and the
 * raw wxid - exactly like the text sender records under both. Without this the send is read back
 * as operator input and the bot answers its own file (measured 2026-10-18 on 鏌虫瘬鐞?.
 *
 * @param {object} config         bot config (unused today; kept for signature parity)
 * @param {object} options
 * @param {string} options.filePath   absolute or cwd-relative path of the file to send
 * @param {string} [options.talker]   recipient wxid (preferred)
 * @param {string} [options.contact]  recipient fallback
 * @param {string} [options.chatLabel] exact conversation label, for ledger attribution only
 * @param {object} [options.ledger]   echo ledger (defaults to the shared one)
 * @param {object} [options.messageLedger] ledger handed in by the channel adapter
 * @returns {Promise<{dispatched: boolean, verified: boolean, localId: string, chat: string,
 *   provider: string, message: string, fileName: string, fileSize: number}>}
 */
async function sendWeChatBridgeFile(config = {}, {
  filePath = "",
  talker = "",
  contact = "",
  chatLabel = "",
  messageKind = "",
  idempotencyKey = "",
  messageLedger = null,
  ledger = sharedLedger,
  resolveLabel = resolveChatLabel,
  root = "",
  timeoutMs = DEFAULT_FILE_TIMEOUT_MS,
  httpUrl = "",
} = {}) {
  const requested = String(filePath || "").trim();
  if (!requested) {
    throw new Error("sendWeChatBridgeFile needs a filePath");
  }
  const recipient = String(talker || contact || "").trim();
  if (!recipient) {
    throw new Error("sendWeChatBridgeFile needs a recipient wxid (talker/contact)");
  }

  // Resolve and stat before touching the bridge: a path that is gone would otherwise be accepted
  // by the client and fail silently on the far side of the injection point, where nothing the
  // caller can see would ever say so.
  const absolute = path.resolve(requested);
  let stat = null;
  try {
    stat = fs.statSync(absolute);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    throw new Error(`sendWeChatBridgeFile needs an existing regular file: ${absolute}`);
  }

  const chat = chatLabel || resolveLabel(recipient, { fallback: recipient || DEFAULT_TALKER });

  const health = probeBridge({ root });
  if (!health.available) {
    const error = new Error(`wechat-bridge unavailable: ${health.reason}`);
    error.code = "BRIDGE_UNAVAILABLE";
    error.bridgeRoot = health.root;
    throw error;
  }

  // Same identity gate as the text sender: the hook lives inside ONE client process, and with
  // 澶氬紑 running the worker can sit in a different account - the heartbeat stays fresh, the send
  // still "succeeds", and the reply leaves from the wrong identity (measured 2026-10-15).
  await assertBridgeAccount({ root, url: httpUrl });

  const result = await sendFileViaHttp({
    to: recipient,
    filePath: absolute,
    root: resolveBridgeRoot(root),
    url: httpUrl,
    timeoutMs,
    requested: recipient,
  });

  if (result.ok !== true) {
    const error = new Error(
      `wechat-bridge rejected the file send: ${result.message || "no message"}`
    );
    error.code = "BRIDGE_SEND_REJECTED";
    error.detail = result.raw;
    throw error;
  }

  const fileName = String(result.wireText || path.basename(absolute));
  const ledgerKeys = [...new Set([chat, recipient].map((value) => String(value || "").trim()).filter(Boolean))];
  if (ledger && typeof ledger.record === "function") {
    for (const key of ledgerKeys) ledger.record(key, fileName);
  }
  if (messageLedger && messageLedger !== ledger && typeof messageLedger.record === "function") {
    for (const key of ledgerKeys) messageLedger.record(key, fileName);
  }

  return {
    dispatched: true,
    // The injected worker only answers ok on the client's own send call; there is no row to check.
    verified: true,
    // Nothing in the response identifies the stored message, and inventing one here would let the
    // reply lifecycle "verify" a delivery it never observed.
    localId: "",
    chat,
    provider: "wechat-bridge",
    message: result.message,
    fileName,
    fileSize: result.fileSize,
  };
}

/**
 * Send one picture through the injected bridge (`/api/sendImagesMsg`).
 *
 * Same result vocabulary as the file sender, with one honest difference: a picture row cannot be
 * attributed by name or body - WeChat stores it under a hash of its own payload, and the reader
 * reports an empty body (measured 2026-10-18: source md5 2f3397a3鈥? stored 59649bf2鈥?. So the echo
 * goes into the ledger as a ONE-SHOT media token for this conversation, which the read side
 * consumes on the next outgoing picture row (see `SentLedger.consumeMedia`). Consume-once keeps
 * the blast radius at a single row even if the operator sends their own photo seconds later.
 */
async function sendWeChatBridgeImage(config = {}, {
  filePath = "",
  talker = "",
  contact = "",
  chatLabel = "",
  messageKind = "",
  idempotencyKey = "",
  messageLedger = null,
  ledger = sharedLedger,
  resolveLabel = resolveChatLabel,
  root = "",
  timeoutMs = DEFAULT_FILE_TIMEOUT_MS,
  httpUrl = "",
} = {}) {
  const requested = String(filePath || "").trim();
  if (!requested) {
    throw new Error("sendWeChatBridgeImage needs a filePath");
  }
  const recipient = String(talker || contact || "").trim();
  if (!recipient) {
    throw new Error("sendWeChatBridgeImage needs a recipient wxid (talker/contact)");
  }

  const absolute = path.resolve(requested);
  let stat = null;
  try {
    stat = fs.statSync(absolute);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    throw new Error(`sendWeChatBridgeImage needs an existing regular file: ${absolute}`);
  }

  const chat = chatLabel || resolveLabel(recipient, { fallback: recipient || DEFAULT_TALKER });
  const ledgerKeys = [...new Set([chat, recipient].map((value) => String(value || "").trim()).filter(Boolean))];

  const health = probeBridge({ root });
  if (!health.available) {
    const error = new Error(`wechat-bridge unavailable: ${health.reason}`);
    error.code = "BRIDGE_UNAVAILABLE";
    error.bridgeRoot = health.root;
    throw error;
  }

  await assertBridgeAccount({ root, url: httpUrl });

  // Register BEFORE dispatch: `sentAtMs` is the earliest creation time the row can carry, and
  // the size travels with it so a same-second picture of a different size is still operator
  // input (see SentLedger.consumeMedia). A failed send revokes both, or it would swallow the
  // operator's next picture.
  const sentAtMs = Date.now();
  const sizeHint = imageSizeHint(absolute);
  const expectationOwners = [ledger, messageLedger].filter((target) =>
    target && typeof target.expectMedia === "function"
  );
  for (const target of expectationOwners) {
    for (const key of ledgerKeys) target.expectMedia(key, { kind: "image", sentAtMs, sizeHint });
  }
  const persist = () => {
    if (ledger === sharedLedger) saveExpectations(sharedLedger);
  };
  persist();

  let result = null;
  try {
    result = await sendImageViaHttp({
      to: recipient,
      filePath: absolute,
      root: resolveBridgeRoot(root),
      url: httpUrl,
      timeoutMs,
      requested: recipient,
    });
  } catch (error) {
    for (const target of expectationOwners) {
      for (const key of ledgerKeys) target.revokeMedia(key, { kind: "image" });
    }
    persist();
    throw error;
  }

  if (result.ok !== true) {
    for (const target of expectationOwners) {
      for (const key of ledgerKeys) target.revokeMedia(key, { kind: "image" });
    }
    persist();
    const error = new Error(
      `wechat-bridge rejected the image send: ${result.message || "no message"}`
    );
    error.code = "BRIDGE_SEND_REJECTED";
    error.detail = result.raw;
    throw error;
  }

  return {
    dispatched: true,
    verified: true,
    localId: "",
    chat,
    provider: "wechat-bridge",
    message: result.message,
    fileName: path.basename(absolute),
    fileSize: result.fileSize,
  };
}

module.exports = {
  DEFAULT_TALKER,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_FILE_TIMEOUT_MS,
  sendWeChatBridgeText,
  sendWeChatBridgeFile,
  sendWeChatBridgeImage,
};
