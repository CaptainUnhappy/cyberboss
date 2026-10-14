"use strict";

/**
 * File-queue client for tools/jqr/wx_hook_bridge.
 *
 * The bridge is a DLL injected into the WeChat process: it polls
 * `bridge/outbox/next.txt` for commands and writes one result file per command
 * (`bridge/control/result_<seq>.json`). Because the send happens *inside* the client,
 * no window, composer or keyboard is involved - the message goes out while the client
 * is minimised and the foreground is never touched (verified 2026-10-13 by sampling
 * GetForegroundWindow() across sends: the foreground window did not change).
 *
 * Protocol (one command per file, tab separated):
 *   seq \t type \t wxid \t content      type 1 = send_text
 * The file must be UTF-8 WITHOUT a BOM, and the content cannot contain tabs or
 * newlines (the native reader splits on tabs and treats the rest of the line as text),
 * so `sanitizeField` folds those characters into spaces.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_ROOT = path.resolve(__dirname, "..", "..", "..", "tools", "jqr", "wx_hook_bridge");
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_POLL_MS = 120;
const HEARTBEAT_MAX_AGE_MS = 15_000;
const DEFAULT_CONTACT_DB = path.join(
  os.homedir(), ".cyberboss", "wechat-db-cache", "cyberboss-wechat-db", "contact.db"
);
const LABEL_CACHE_TTL_MS = 60_000;

function resolveBridgeRoot(root = "") {
  return root || process.env.CYBERBOSS_WECHAT_BRIDGE_ROOT || DEFAULT_ROOT;
}

function bridgePaths(root = "") {
  const base = resolveBridgeRoot(root);
  return {
    root: base,
    outboxDir: path.join(base, "bridge", "outbox"),
    outbox: path.join(base, "bridge", "outbox", "next.txt"),
    controlDir: path.join(base, "bridge", "control"),
    heartbeat: path.join(base, "bridge", "control", "heartbeat.txt"),
    stop: path.join(base, "bridge", "control", "stop.txt"),
    resultFor: (seq) => path.join(base, "bridge", "control", `result_${seq}.json`),
  };
}

/** Age of the worker heartbeat in ms, or null when the file does not exist. */
function heartbeatAgeMs(root = "") {
  const { heartbeat } = bridgePaths(root);
  try {
    return Date.now() - fs.statSync(heartbeat).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Is the injected worker alive right now?
 * @returns {{available: boolean, reason: string, ageMs: number|null, root: string}}
 */
function probeBridge({ root = "", maxAgeMs = HEARTBEAT_MAX_AGE_MS } = {}) {
  const paths = bridgePaths(root);
  const ageMs = heartbeatAgeMs(root);
  if (ageMs === null) {
    return {
      available: false,
      reason: fs.existsSync(paths.root)
        ? "bridge worker heartbeat missing (inject the DLL into the WeChat client)"
        : `bridge root not found: ${paths.root}`,
      ageMs: null,
      root: paths.root,
    };
  }
  if (ageMs > maxAgeMs) {
    return { available: false, reason: `bridge worker heartbeat is stale (${ageMs}ms > ${maxAgeMs}ms)`, ageMs, root: paths.root };
  }
  return { available: true, reason: "", ageMs, root: paths.root };
}

function sanitizeField(value, label) {
  const text = String(value ?? "");
  if (!text) throw new Error(`sendText needs a non-empty ${label}`);
  return text.replace(/[\t\r\n]+/g, " ").trim();
}

/**
 * Is this recipient an unambiguous client id (as opposed to a display label)?
 *
 * The bridge addresses a session by the string the CLIENT stores for it. A display label is not
 * that string: measured 2026-10-13, a label-addressed send landed in a conversation whose table
 * key was the label while the phone showed a completely different contact ("微信用户"), i.e. the
 * message went to the wrong person. Only id-shaped recipients are accepted here; anything else
 * raises BRIDGE_BAD_RECIPIENT so the caller can use a driver that resolves labels (Cua) instead.
 */
const RECIPIENT_ID_PATTERNS = [
  /^wxid_[A-Za-z0-9_-]+$/i, // ordinary contact / self
  /^filehelper$/i, // file transfer assistant
  /^[A-Za-z0-9_.-]+@chatroom$/i, // group chat
  /^[A-Za-z0-9_.-]+@openim$/i, // openim / service session
  /^gh_[A-Za-z0-9_-]+$/i, // official account
  /^\d{5,}$/, // bare numeric ids some builds use for service sessions
];

function isRecipientId(recipient) {
  const value = String(recipient ?? "").trim();
  if (!value) return false;
  return RECIPIENT_ID_PATTERNS.some((pattern) => pattern.test(value));
}

/** Path of the decrypted contact database the reader maintains (label -> wxid lookups). */
function contactDbPath(explicit = "") {
  return explicit || process.env.CYBERBOSS_WECHAT_BRIDGE_CONTACT_DB || DEFAULT_CONTACT_DB;
}

const labelResolutionCache = new Map();

/**
 * Resolve a display label (remark / nickname / alias) to the account's wxid.
 *
 * The client stores a session under the string it was created with, and a stray session can share
 * a person's display name - measured 2026-10-13: the label "美女" existed as its own session next to
 * `wxid_6r2qv9w2hgth22` (whose remark is "美女"), so a label-addressed bridge send landed in the
 * stray session and reached the wrong contact. `contact.db` holds the real mapping, so labels are
 * resolved here before anything is written to the outbox.
 *
 * @returns {string} the wxid, or "" when the label is unknown or ambiguous.
 */
function resolveLabelToId(label, { contactDbPath: dbFile = "", ttlMs = LABEL_CACHE_TTL_MS, now = Date.now } = {}) {
  const key = String(label ?? "").trim();
  if (!key) return "";
  const cached = labelResolutionCache.get(key);
  if (cached && now() - cached.at < ttlMs) return cached.id;

  const file = contactDbPath(dbFile);
  if (!fs.existsSync(file)) return "";
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    return ""; // no sqlite binding: caller falls back to a driver that resolves labels itself
  }

  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT username FROM contact WHERE remark = ? OR nick_name = ? OR alias = ?")
      .all(key, key, key);
    const usernames = [...new Set(rows.map((row) => String(row.username || "").trim()).filter(Boolean))];
    if (usernames.length !== 1) return "";
    labelResolutionCache.set(key, { id: usernames[0], at: now() });
    return usernames[0];
  } catch {
    return "";
  } finally {
    try {
      db.close();
    } catch {
      /* closing a read-only handle cannot fail meaningfully */
    }
  }
}

/**
 * Turn whatever the caller addresses a conversation with into a bridge-safe wxid.
 * @returns {{id: string, resolvedFrom: string}} `resolvedFrom` is the label when a lookup happened.
 */
function resolveRecipient(recipient, options = {}) {
  const value = String(recipient ?? "").trim();
  if (isRecipientId(value)) return { id: value, resolvedFrom: "" };
  const resolved = resolveLabelToId(value, options);
  if (resolved) return { id: resolved, resolvedFrom: value };
  return { id: "", resolvedFrom: value };
}

function makeBadRecipientError(recipient, detail = "") {
  const error = new Error(
    `wechat-bridge cannot address ${JSON.stringify(String(recipient ?? ""))}: the bridge addresses `
      + "sessions by their stored key, so an unresolved display label can reach a different "
      + `conversation (measured 2026-10-13)${detail ? `; ${detail}` : ""}. Send by wxid, or let the `
      + "Cua driver resolve the label."
  );
  error.code = "BRIDGE_BAD_RECIPIENT";
  return error;
}

function assertRecipientId(recipient, options = {}) {
  const resolved = resolveRecipient(recipient, options);
  if (resolved.id) return resolved.id;
  throw makeBadRecipientError(
    recipient,
    "no unique contact.db match for this label (unknown or ambiguous)"
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Append one audit line per send attempt.
 *
 * The 2026-10-13 mis-delivery ("a message reached a contact I do not know") could only be
 * diagnosed from the message database after the fact. Every attempt now records the recipient it
 * resolved to, the label it came from and the outcome, so the next report is a one-line lookup.
 */
function appendSendLog(root, entry) {
  try {
    const file = path.join(resolveBridgeRoot(root), "bridge", "control", "sends.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    /* auditing must never break a send */
  }
}

/**
 * Send one text message through the bridge.
 *
 * @param {object} options
 * @param {string} options.to         recipient wxid (e.g. "filehelper"); groups use the room id
 * @param {string} options.text       message body
 * @param {string} [options.root]     bridge checkout root (defaults to CYBERBOSS_WECHAT_BRIDGE_ROOT)
 * @param {number} [options.timeoutMs] how long to wait for the result file
 * @param {number} [options.pollMs]   result polling interval
 * @returns {Promise<{ok: boolean, seq: string, command: string, message: string, raw: object}>}
 */
async function sendText({
  to = "",
  text = "",
  root = "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollMs = DEFAULT_POLL_MS,
  now = Date.now,
  contactDbPath: contactDb = "",
} = {}) {
  // Labels are resolved to a wxid through contact.db before anything is written; an unresolvable
  // label raises BRIDGE_BAD_RECIPIENT so the caller can pick a driver that resolves labels itself.
  const rawRecipient = sanitizeField(to, "recipient");
  const recipient = assertRecipientId(rawRecipient, { contactDbPath: contactDb });
  const content = sanitizeField(text, "text");
  const paths = bridgePaths(root);

  fs.mkdirSync(paths.outboxDir, { recursive: true });
  fs.mkdirSync(paths.controlDir, { recursive: true });

  const seq = String(now());
  const resultPath = paths.resultFor(seq);
  try {
    fs.rmSync(resultPath, { force: true });
  } catch {
    /* a stale result with the same seq is harmless; the write below wins */
  }

  const line = `${seq}\t1\t${recipient}\t${content}`;
  fs.writeFileSync(paths.outbox, line, { encoding: "utf8" });

  const deadline = Date.now() + Math.max(1, timeoutMs);
  for (;;) {
    if (fs.existsSync(resultPath)) {
      const raw = JSON.parse(fs.readFileSync(resultPath, "utf8"));
      appendSendLog(root, {
        ts: Date.now(),
        seq,
        requested: rawRecipient,
        resolvedTo: recipient,
        ok: raw && raw.ok === true,
        message: String(raw?.message || ""),
      });
      return {
        ok: raw && raw.ok === true,
        seq,
        command: String(raw?.command || ""),
        message: String(raw?.message || ""),
        raw,
      };
    }
    if (Date.now() >= deadline) {
      appendSendLog(root, { ts: Date.now(), seq, requested: rawRecipient, resolvedTo: recipient, ok: false, message: "timeout" });
      throw new Error(
        `bridge send timed out after ${timeoutMs}ms (seq=${seq}); is the worker injected and the client running?`
      );
    }
    await sleep(pollMs);
  }
}

module.exports = {
  DEFAULT_ROOT,
  DEFAULT_CONTACT_DB,
  contactDbPath,
  resolveLabelToId,
  resolveRecipient,
  RECIPIENT_ID_PATTERNS,
  isRecipientId,
  assertRecipientId,
  DEFAULT_TIMEOUT_MS,
  HEARTBEAT_MAX_AGE_MS,
  resolveBridgeRoot,
  bridgePaths,
  heartbeatAgeMs,
  probeBridge,
  sendText,
};
