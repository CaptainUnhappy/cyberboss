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
 *
 * Text that CONTAINS a break does not go through that file at all: folding it is what
 * turned every multi-line reply into one long line (measured 2026-10-14 - the reply to
 * "还是没有多次换行" came out with 0 newlines, localId=427). The same injected bridge
 * also serves a local JSON API (`POST /api/sendTextMsg`, docs/api.md §3), which carries
 * the text verbatim - same in-client send, still no window or composer involved. Only
 * when that listener is unreachable does this client fold and say so out loud.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_ROOT = path.resolve(__dirname, "..", "..", "..", "tools", "jqr", "wx_hook_bridge");
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_POLL_MS = 120;
const HEARTBEAT_MAX_AGE_MS = 15_000;
const DEFAULT_HTTP_URL = "http://127.0.0.1:19088";
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const HTTP_SEND_PATH = "/api/sendTextMsg";
const HTTP_FILE_SEND_PATH = "/api/sendFileMsg";
const HTTP_IMAGE_SEND_PATH = "/api/sendImagesMsg";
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

/**
 * The exact text the client will store for this message.
 *
 * Exported because the echo ledger must hold the SAME string the conversation row ends up
 * with: folding happens here and nowhere else, so a caller that records the raw text it was
 * handed can never match the row it just created (measured 2026-10-14: every multi-line
 * reply came back as operator input, was acked with "处理中", and - being a bare content
 * message - was then answered with nothing, leaving the chat hanging).
 */
function toWireText(value, label = "text") {
  const text = String(value ?? "");
  if (!text) throw new Error(`sendText needs a non-empty ${label}`);
  return text.replace(/[\t\r\n]+/g, " ").trim();
}

const sanitizeField = toWireText;

/** The local JSON API of the same injected bridge (docs/api.md §3). */
function bridgeHttpUrl(url = "") {
  return String(url || process.env.CYBERBOSS_WECHAT_BRIDGE_HTTP_URL || DEFAULT_HTTP_URL)
    .replace(/\/+$/, "");
}

/** Would the one-line file protocol mangle this text? (A tab is as fatal as a newline.) */
function needsHttpTransport(value) {
  return /[\t\r\n]/.test(String(value ?? ""));
}

/**
 * Which account must the injected bridge be serving?
 *
 * The hook runs inside ONE WeChat process, and that process decides the identity every reply
 * leaves from. With more than one client logged in on the same desktop (多开) the worker can
 * come up in the wrong one, and then the bot answers as somebody else while every local check
 * still looks healthy - which is what the bridge-side pin below exists to catch. The account
 * that is pinned is the one whose database this deployment reads (and therefore speaks for).
 */
function expectedBridgeSelfWxid(env = process.env) {
  return (
    String(env?.CYBERBOSS_WECHAT_BRIDGE_SELF_WXID ?? "").trim()
    || String(env?.CYBERBOSS_WECHAT_DB_WXID ?? "").trim()
  );
}

/** `strict` (default) refuses to send when the account is wrong OR cannot be confirmed. */
const BRIDGE_ACCOUNT_MODES = ["strict", "warn", "off"];

function bridgeAccountMode(env = process.env) {
  const raw = String(env?.CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE ?? "").trim().toLowerCase();
  return BRIDGE_ACCOUNT_MODES.includes(raw) ? raw : "strict";
}

const BRIDGE_IDENTITY_PATH = "/api/userInfo";
const BRIDGE_IDENTITY_TTL_MS = 60_000;

/**
 * Who is serving the bridge right now?
 *
 * `POST /api/userInfo` is answered BY the injected worker, so it is the only authority on which
 * account the hook sits in (docs/api.md). Envelope is the bridge's own:
 * `{"code":1,"msg":"success","data":{"wxid":…}}`.
 */
async function fetchBridgeIdentity({ url = "", timeoutMs = DEFAULT_HTTP_TIMEOUT_MS } = {}) {
  const endpoint = new URL(BRIDGE_IDENTITY_PATH, `${bridgeHttpUrl(url)}/`);
  const response = await postJson(endpoint, "{}", timeoutMs);
  const data = response && typeof response === "object" ? response.data : null;
  const fields = data && typeof data === "object" ? data : {};
  const wxid = String(fields.wxid ?? "").trim();
  const ok = Number(response?.code ?? 0) !== 0 && Boolean(wxid);
  return {
    ok,
    code: Number(response?.code ?? 0),
    message: String(response?.msg ?? ""),
    wxid,
    account: String(fields.account ?? ""),
    nickname: String(fields.nickname ?? ""),
    reason: ok ? "" : `bridge answered code=${response?.code} msg=${JSON.stringify(String(response?.msg ?? ""))}`,
    raw: response,
  };
}

let bridgeIdentityCache = { key: "", at: 0, value: null };

/** Testing seam: forget the cached identity so the next check asks the bridge again. */
function resetBridgeIdentityCache() {
  bridgeIdentityCache = { key: "", at: 0, value: null };
}

/**
 * Refuse to send through a bridge that serves a different account than the pinned one.
 *
 * Note: 多开下的账号 pin 与 fail-closed 选择见 .agents/notes/implemented/bug-fix/2026-10-15-bridge-hook-serves-pinned-account.md
 *
 * @returns {Promise<{checked: boolean, ok: boolean, servingWxid: string, expectedWxid: string,
 *   mode: string, root: string}>}
 */
async function assertBridgeAccount({
  root = "",
  url = "",
  expected = "",
  mode = "",
  timeoutMs = 5_000,
  now = Date.now,
  cacheTtlMs = BRIDGE_IDENTITY_TTL_MS,
} = {}) {
  const wanted = String(expected || expectedBridgeSelfWxid()).trim();
  const policy = String(mode || bridgeAccountMode()).toLowerCase();
  if (policy === "off" || !wanted) {
    return {
      checked: false,
      ok: true,
      servingWxid: "",
      expectedWxid: wanted,
      mode: policy || "off",
      root: resolveBridgeRoot(root),
    };
  }

  const key = bridgeHttpUrl(url);
  const cached = bridgeIdentityCache.key === key && now() - bridgeIdentityCache.at < cacheTtlMs
    ? bridgeIdentityCache.value
    : null;
  let identity = cached;
  if (!identity) {
    try {
      identity = await fetchBridgeIdentity({ url, timeoutMs });
    } catch (error) {
      identity = { ok: false, reason: String(error?.message || error) };
    }
    // Only a confirmed lookup is cached: an unreachable API has to be retried, not remembered.
    bridgeIdentityCache = identity?.ok
      ? { key, at: now(), value: identity }
      : { key: "", at: 0, value: null };
  }

  const serving = String(identity?.wxid ?? "");
  if (identity?.ok && serving) {
    if (serving.toLowerCase() === wanted.toLowerCase()) {
      return {
        checked: true,
        ok: true,
        servingWxid: serving,
        expectedWxid: wanted,
        mode: policy,
        root: resolveBridgeRoot(root),
      };
    }
    const detail =
      `the injected bridge is serving ${serving} (account=${identity.account || "?"}) while this `
      + `deployment reads and speaks for ${wanted}: the reply would leave from the wrong account `
      + "(measured 2026-10-15, after a multi-instance 多开 start)";
    if (policy === "warn") {
      console.log(`[cyberboss] bridge account mismatch (warn): ${detail}`);
      return {
        checked: true,
        ok: false,
        servingWxid: serving,
        expectedWxid: wanted,
        mode: policy,
        root: resolveBridgeRoot(root),
      };
    }
    const error = new Error(`wechat-bridge wrong account: ${detail}`);
    error.code = "BRIDGE_WRONG_ACCOUNT";
    error.servingWxid = serving;
    error.expectedWxid = wanted;
    throw error;
  }

  const reason = String(identity?.reason || identity?.message || "identity unavailable");
  if (policy === "warn") {
    console.log(`[cyberboss] bridge account unverified (warn): ${reason}`);
    return {
      checked: false,
      ok: false,
      servingWxid: "",
      expectedWxid: wanted,
      mode: policy,
      root: resolveBridgeRoot(root),
    };
  }
  const error = new Error(
    `wechat-bridge account could not be confirmed, so this send cannot be attributed to ${wanted} `
    + `(${reason}). Re-inject the hook for that account `
    + "(python python/tools/inject_bridge.py --wxid …), or set "
    + "CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE=warn to send anyway."
  );
  error.code = "BRIDGE_ACCOUNT_UNVERIFIED";
  error.expectedWxid = wanted;
  throw error;
}

/**
 * The text the conversation will actually end up with.
 *
 * `toWireText` alone describes only the file path. Text with a break travels over the HTTP
 * API instead, verbatim, so the wire text for it is the text itself - and the echo ledger,
 * which has to hold exactly what a reader will read back, must be given THIS function's
 * answer rather than the folder's.
 */
function wireTextFor(value, label = "text") {
  const text = String(value ?? "");
  if (!text.trim()) {
    throw new Error(`sendText needs a non-empty ${label}`);
  }
  return needsHttpTransport(text) ? text.trim() : toWireText(text, label);
}

/** POST JSON and decode the response; rejects on transport errors and non-JSON answers. */
function postJson(endpoint, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const transport = endpoint.protocol === "https:" ? require("node:https") : require("node:http");
    const body = Buffer.from(payload, "utf8");
    const request = transport.request({
      protocol: endpoint.protocol,
      hostname: endpoint.hostname,
      port: endpoint.port,
      path: `${endpoint.pathname}${endpoint.search}`,
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", "content-length": body.length },
      timeout: Math.max(1, timeoutMs),
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error(`bridge http answered with non-JSON: ${text.slice(0, 120)}`));
        }
      });
    });
    request.on("timeout", () => request.destroy(new Error(`bridge http timed out after ${timeoutMs}ms`)));
    request.on("error", (error) => reject(error));
    request.end(body);
  });
}

/**
 * Send one text message over the bridge's local HTTP API, newlines and all.
 *
 * The response convention is inverted compared with the rest of the world: `code` is a
 * non-zero handle on success and 0 on failure (`docs/api.md` §3: "返回状态,不为0成功").
 */
async function sendTextViaHttp({
  to = "",
  text = "",
  root = "",
  url = "",
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  requested = "",
} = {}) {
  const endpoint = new URL(HTTP_SEND_PATH, `${bridgeHttpUrl(url)}/`);
  const response = await postJson(
    endpoint,
    JSON.stringify({ wxid: to, msg: text }),
    timeoutMs,
  );
  const ok = Number(response?.code || 0) !== 0;
  appendSendLog(root, {
    ts: Date.now(),
    seq: "",
    requested: requested || to,
    resolvedTo: to,
    ok,
    message: String(response?.msg || ""),
    transport: "http",
  });
  return {
    ok,
    seq: "",
    command: "send_text_http",
    message: String(response?.msg || ""),
    raw: response,
    transport: "http",
    // The exact string this call handed to the client, so the caller can record the
    // echo under what a reader will read back instead of guessing from the input text.
    // The HTTP API carries the body verbatim (that is why multi-line text uses it).
    wireText: String(text),
  };
}

/**
 * Send one file over the bridge's local JSON API (`docs/api.md` §7).
 *
 * Same in-client path the text send takes, different argument shape: `{wxid, filePath}` with an
 * ABSOLUTE path that the client itself reads, so the file has to exist when the worker picks the
 * command up. `code` keeps the inverted convention (non-zero = success), and the ack is an
 * acceptance rather than a delivery: the worker only reports "the client's own send call
 * returned".
 *
 * `wireText` is the FILE NAME, because that is what the conversation row will carry. The reader
 * emits `kind=file` with an EMPTY body and puts the name in `title`
 * (scripts/wechat-db-inbox-read.py), so an echo recorded under anything else can never match and
 * the bot answers its own file - measured 2026-10-18: a 52.8 MB video sent at 20:03 came back as
 * operator input within one poll and produced "处理中" twice plus two "let me look at this file"
 * replies.
 *
 * @returns {Promise<{ok: boolean, command: string, message: string, raw: object,
 *   transport: string, fileName: string, fileSize: number, wireText: string}>}
 */
async function sendFileViaHttp({
  to = "",
  filePath = "",
  root = "",
  url = "",
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  requested = "",
} = {}) {
  const rawRecipient = sanitizeField(to, "recipient");
  const recipient = assertRecipientId(rawRecipient, {});
  const absolute = path.resolve(String(filePath ?? "").trim());
  let stat = null;
  try {
    stat = fs.statSync(absolute);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    throw new Error(`wechat-bridge sendFile needs an existing regular file: ${absolute}`);
  }
  const fileName = path.basename(absolute);
  const endpoint = new URL(HTTP_FILE_SEND_PATH, `${bridgeHttpUrl(url)}/`);
  const response = await postJson(
    endpoint,
    JSON.stringify({ wxid: recipient, filePath: absolute }),
    timeoutMs,
  );
  const ok = Number(response?.code || 0) !== 0;
  appendSendLog(root, {
    ts: Date.now(),
    seq: "",
    requested: requested || to,
    resolvedTo: recipient,
    ok,
    message: String(response?.msg || ""),
    transport: "http-file",
    file: fileName,
    bytes: stat.size,
  });
  return {
    ok,
    command: "send_file_http",
    message: String(response?.msg || ""),
    raw: response,
    transport: "http-file",
    fileName,
    fileSize: stat.size,
    // What the conversation row will be attributed by (see the comment above).
    wireText: fileName,
  };
}

/**
 * Send one picture over the bridge's local JSON API (`docs/api.md` §21).
 *
 * `{wxid, imagePath}`, and the code convention is the ordinary one here (greater than zero =
 * success, -1 = failure) rather than the "non-zero" shape the text and file routes use - the
 * docs disagree with themselves and this endpoint is the one that says so explicitly.
 *
 * There is no `wireText` worth having: a picture row comes back with an empty body and no name
 * the sender could have predicted (WeChat files it under the md5 of the payload it stored -
 * measured 2026-10-18: packed md5 59649bf2… for a source file whose md5 was 2f3397a3…). Echo
 * attribution for pictures therefore cannot use text; see `SentLedger.expectMedia`.
 */
async function sendImageViaHttp({
  to = "",
  filePath = "",
  root = "",
  url = "",
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  requested = "",
} = {}) {
  const rawRecipient = sanitizeField(to, "recipient");
  const recipient = assertRecipientId(rawRecipient, {});
  const absolute = path.resolve(String(filePath ?? "").trim());
  let stat = null;
  try {
    stat = fs.statSync(absolute);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    throw new Error(`wechat-bridge sendImage needs an existing regular file: ${absolute}`);
  }
  const fileName = path.basename(absolute);
  const endpoint = new URL(HTTP_IMAGE_SEND_PATH, `${bridgeHttpUrl(url)}/`);
  const response = await postJson(
    endpoint,
    JSON.stringify({ wxid: recipient, imagePath: absolute }),
    timeoutMs,
  );
  const ok = Number(response?.code || 0) > 0;
  appendSendLog(root, {
    ts: Date.now(),
    seq: "",
    requested: requested || to,
    resolvedTo: recipient,
    ok,
    message: String(response?.msg || ""),
    transport: "http-image",
    file: fileName,
    bytes: stat.size,
  });
  return {
    ok,
    command: "send_image_http",
    message: String(response?.msg || ""),
    raw: response,
    transport: "http-image",
    fileName,
    fileSize: stat.size,
    wireText: "",
  };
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

/**
 * Path of the decrypted contact database the reader maintains (label -> wxid lookups).
 *
 * The reader writes it into its snapshot cache, whose location is configurable. The
 * default used to be the old fixed C: directory, so moving the cache silently broke
 * every label-addressed send: the bridge reported BRIDGE_BAD_RECIPIENT, fell back to
 * the Cua writer, and with Cua disabled no reply left the machine (2026-10-28, after
 * the cache moved off a full C: drive). Deriving the path from the cache directory
 * keeps both readers (messages and contacts) on the same snapshot.
 */
function contactDbPath(explicit = "") {
  if (explicit) return explicit;
  if (process.env.CYBERBOSS_WECHAT_BRIDGE_CONTACT_DB) {
    return process.env.CYBERBOSS_WECHAT_BRIDGE_CONTACT_DB;
  }
  const cacheDir = String(process.env.CYBERBOSS_WECHAT_DB_CACHE_DIR || "").trim();
  if (cacheDir) {
    return path.join(cacheDir, "contact.db");
  }
  return DEFAULT_CONTACT_DB;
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
  httpUrl = "",
  // Send over the bridge's JSON API even when the body is a single line. Set by the
  // caller when the file protocol is provably dead (see the stale-heartbeat fallback in
  // outbound.js): the outbox record would otherwise be written into a queue nobody
  // drains and the send would time out instead of reaching the conversation.
  forceHttp = false,
} = {}) {
  // Labels are resolved to a wxid through contact.db before anything is written; an unresolvable
  // label raises BRIDGE_BAD_RECIPIENT so the caller can pick a driver that resolves labels itself.
  const rawRecipient = sanitizeField(to, "recipient");
  const recipient = assertRecipientId(rawRecipient, { contactDbPath: contactDb });
  let content = wireTextFor(text, "text");
  let note = "";

  // Text with a break: the file record cannot hold it, so it goes over the bridge's JSON API.
  if (forceHttp || needsHttpTransport(content)) {
    try {
      return await sendTextViaHttp({
        to: recipient,
        text: content,
        root: resolveBridgeRoot(root),
        url: httpUrl,
        timeoutMs: Math.max(1, Math.min(timeoutMs, DEFAULT_HTTP_TIMEOUT_MS)),
        requested: rawRecipient,
      });
    } catch (error) {
      // A one-line reply still beats no reply, so fall back to the file path - but never
      // silently: the fold is part of the result the caller logs and reports. When the
      // caller DEMANDED HTTP because the file queue is provably dead, falling back would
      // just hand the text to a queue nobody drains - report the failure instead.
      if (forceHttp) { throw error; }
      content = toWireText(content, "text");
      note = `; multi-line text folded (bridge http unavailable: ${error.message})`;
    }
  }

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
        message: String(raw?.message || "") + note,
        transport: "file",
      });
      return {
        ok: raw && raw.ok === true,
        seq,
        command: String(raw?.command || ""),
        message: String(raw?.message || "") + note,
        raw,
        transport: "file",
        // Folded, because the one-line file protocol cannot carry a break: after a
        // fallback this IS the text the conversation ends up with, and the echo ledger
        // has to hold exactly that (see `wireTextFor`).
        wireText: content,
      };
    }
    if (Date.now() >= deadline) {
      appendSendLog(root, { ts: Date.now(), seq, requested: rawRecipient, resolvedTo: recipient, ok: false, message: "timeout", transport: "file" });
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
  toWireText,
  wireTextFor,
  needsHttpTransport,
  bridgeHttpUrl,
  sendTextViaHttp,
  sendFileViaHttp,
  sendImageViaHttp,
  DEFAULT_HTTP_URL,
  DEFAULT_HTTP_TIMEOUT_MS,
  expectedBridgeSelfWxid,
  bridgeAccountMode,
  BRIDGE_ACCOUNT_MODES,
  fetchBridgeIdentity,
  assertBridgeAccount,
  resetBridgeIdentityCache,
  sendText,
};
