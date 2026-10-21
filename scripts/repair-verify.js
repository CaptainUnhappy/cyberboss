#!/usr/bin/env node
"use strict";

/**
 * Post-repair verification: send a restart notice to 大号 through the reserved
 * `test-session` window and wait for the bot to answer with the unique marker.
 *
 * Why this shape:
 *  - The trigger is a `[test]`-marked message dropped into the target conversation
 *    through the UIA bridge, so it has no ledger entry and Cyberboss reads it as a
 *    same-account manual message. The marker routes the turn into the reserved
 *    `test-session` conversation (src/core/app.js TEST_SESSION_KEY), which keeps a
 *    drill out of the real window's context.
 *  - The bot's answer has to come back through the whole pipeline (inbound ->
 *    turn -> outbound -> WeChat), so a marker seen in the WeFlow reader proves the
 *    service works end to end, and 大号 sees the restart notice at the same time.
 *
 * Usage:
 *   node scripts/repair-verify.js [--text "..."] [--timeout-seconds 300]
 *
 * Exit code 0 only when the marker came back.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { readConfig } = require("../src/core/config");
const { sendAccountText } = require("./shared-account-send");
const { sendWeChatBridgeText } = require("../src/integrations/wechat-bridge/outbound");
const { WechatDbWorker } = require("../src/integrations/wechat-db/worker");
const os = require("node:os");

const PROJECT_ROOT = path.resolve(__dirname, "..");
require("dotenv").config({ path: path.join(PROJECT_ROOT, ".env") });

const STATE_DIR = process.env.CYBERBOSS_REPAIR_STATE_DIR || path.join(os.homedir(), ".cyberboss", "repair");
const DEFAULT_TIMEOUT_MS = 300_000;
const POLL_INTERVAL_MS = 3_000;

function normalizeBaseUrl(value, label) {
  const text = String(value || "").trim().replace(/\/+$/, "");
  if (!text) throw new Error(`${label} is required`);
  return text;
}

function requiredEnv(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function parseArgs(argv) {
  const args = { text: "", timeoutMs: DEFAULT_TIMEOUT_MS, force: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--text") args.text = argv[++index] || "";
    else if (argv[index] === "--timeout-seconds") args.timeoutMs = Math.max(30, Number(argv[++index]) || 300) * 1000;
    else if (argv[index] === "--force") args.force = true;
  }
  return args;
}

/**
 * The CUA switch decides the transport. A config read failure must not turn a
 * verification into a crash, so fall back to reading that one variable directly.
 */
function loadSendConfig() {
  try {
    return readConfig();
  } catch {
    return {
      wechatCuaEnabled: /^(1|true|yes|on)$/i.test(String(process.env.CYBERBOSS_ENABLE_WECHAT_CUA || "").trim()),
    };
  }
}

/**
 * Every run drops a user-visible notice into 大号's chat, so runs are throttled.
 *
 * Measured 2026-09-22: the repair worker re-ran this after each repair attempt while
 * the underlying fault persisted, and the user received a stream of restart
 * notices. One notice per cooldown proves delivery; `--force` is for a human who
 * explicitly wants another round trip.
 */
const VERIFY_COOLDOWN_MS = 30 * 60_000;

function newestVerifyReportMs() {
  try {
    const names = fs.readdirSync(STATE_DIR).filter((name) => name.startsWith("verify-") && name.endsWith(".json"));
    let newest = 0;
    for (const name of names) {
      const stamp = Date.parse(
        name.slice("verify-".length, -".json".length).replace(
          /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/,
          "$1T$2:$3:$4.$5Z",
        ),
      );
      if (Number.isFinite(stamp) && stamp > newest) newest = stamp;
    }
    return newest;
  } catch {
    return 0;
  }
}

/**
 * Read the last `limit` rows of one conversation straight from the WeChat database.
 *
 * This replaced the WeFlow `/api/v1/messages` leg: on this deployment WeFlow's native
 * component answers HTTP 500 `{error: -101}` for every talker, so two repair rounds in a row
 * could not certify a healthy service. The bot already reads this same database, so judging
 * the round trip here means judging the channel the user actually gets replies on.
 */
async function readChatMessages(worker, talker, limit = 50) {
  const payload = await worker.snapshots({ chats: [talker], limit });
  const chats = Array.isArray(payload?.chats) ? payload.chats : [];
  const chat = chats.find((entry) => [entry?.chatUsername, entry?.talker, entry?.displayName, entry?.chat]
    .map((value) => String(value || "").trim())
    .includes(talker)) || chats[0];
  return Array.isArray(chat?.messages) ? chat.messages : [];
}

/** Silence the reader's own chatter; only its answers matter here. */
const quietLogger = { info() {}, warn() {}, error() {}, debug() {}, log() {} };

function messageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (typeof message.text === "string") return message.text;
  return "";
}

// The reader answers with the raw WeChat row schema, where "this account sent
// it" is `isSend` (1) and there is no `direction` field at all. Accept the
// normalized `direction: "outgoing"` shape too, so this stays correct for either
// reader. Checking only `direction` made every successful round trip look like a
// timeout: the reply was in the chat, the poll simply skipped it.
function isOutgoingMessage(message) {
  if (!message) return false;
  const flag = message.isSend ?? message.is_send;
  if (flag === true || flag === 1 || flag === "1") return true;
  return String(message.direction || "").trim().toLowerCase() === "outgoing";
}

/**
 * Send the trigger over the transport this deployment actually uses.
 *
 * `CYBERBOSS_WECHAT_SEND_BACKEND=bridge` means the injected wx_hook_bridge inside the WeChat
 * client is the writer. `shared-account-send` still speaks the retired WeFlow/UIA bridge
 * (`fetch failed` on 8776) and CUA, so with CUA disabled every verification died on its send
 * leg - two repair rounds in a row reported `ok:false` for that reason alone. The bridge wants
 * an id-shaped recipient, which is exactly what `CYBERBOSS_REPAIR_VERIFY_CHAT` holds.
 *
 * @returns {Promise<{transport: string, dispatched: boolean, status: number, localId: string, raw: object, verificationError?: string}>}
 */
async function sendTrigger({ config, bridgeBaseUrl, talker, contact, chatLabel, text, timeoutSeconds }) {
  const backend = String(process.env.CYBERBOSS_WECHAT_SEND_BACKEND || "").trim().toLowerCase();
  if (backend === "bridge") {
    const result = await sendWeChatBridgeText({}, {
      text,
      talker,
      contact,
      chatLabel,
      messageKind: "repair_verify_trigger",
      idempotencyKey: `repair-verify:${Date.now()}`,
      timeoutMs: Math.max(5_000, Number(timeoutSeconds || 120) * 1_000),
    });
    return {
      transport: result.provider || "wechat-bridge",
      dispatched: result.dispatched === true,
      status: result.dispatched === true ? 200 : 0,
      localId: result.localId || "",
      raw: result,
      verificationError: result.dispatched === true ? "" : String(result.message || ""),
    };
  }
  return sendAccountText({ config, bridgeBaseUrl, talker, contact, chatLabel, text, timeoutSeconds });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(STATE_DIR, { recursive: true });

  // Throttle before anything visible happens: this script's whole point is to put a
  // message in front of the user, and a repair loop must not turn that into spam.
  if (!args.force) {
    const previous = newestVerifyReportMs();
    if (previous && Date.now() - previous < VERIFY_COOLDOWN_MS) {
      const waitedMinutes = Math.round((Date.now() - previous) / 60_000);
      console.log(
        JSON.stringify({
          ok: false,
          skipped: true,
          reason: "verify_cooldown",
          detail: `last verification was ${waitedMinutes} minute(s) ago; pass --force to send another notice`,
        }),
      );
      return 2;
    }
  }
  // The bridge only exists on deployments that still run the WeFlow/UIA stack; the
  // wechat-db/CUA cutover retired it (nothing listens on 8776). `sendAccountText`
  // picks CUA when this deployment has it enabled, bridge otherwise, and returns the
  // same receipt either way. See `.agents/notes/implemented/process/2026-10-09-self-check-tools-move-to-cua-transport.md`.
  const sendConfig = loadSendConfig();
  const bridgeBaseUrl = String(process.env.CYBERBOSS_WEFLOW_BRIDGE_BASE_URL || "").trim().replace(/\/+$/, "");
  // The read leg no longer needs WeFlow; keep the URL only for the report's provenance.
  const weflowBaseUrl = String(process.env.CYBERBOSS_WEFLOW_BASE_URL || "").trim().replace(/\/+$/, "");
  // Where the verification round trip lands.
  //
  // It used to be hard-wired to the main inbox chat (`CYBERBOSS_WEFLOW_INBOX_CHAT`), so
  // every drill put a "[test] 服务已重启完成…" notice in front of the operator's own
  // conversation - noise the operator rejected twice (2026-10-08 and again 2026-10-09,
  // after this script's transport moved to CUA and kept the old target). The target is
  // now its own configuration with the operator's own account as the default intent:
  // on this machine the logged-in account is Ally, so the drill talks to Ally's
  // same-account conversation (`wxid_ty69l7hjiqt012`, label "Ally").
  //
  // The inbox keys stay as the fallback so a deployment that never sets these two keeps
  // its previous behaviour.
  const talker = String(
    process.env.CYBERBOSS_REPAIR_VERIFY_CHAT || process.env.CYBERBOSS_WEFLOW_INBOX_CHAT || ""
  ).trim();
  const contact = String(
    process.env.CYBERBOSS_REPAIR_VERIFY_DISPLAY_NAME || process.env.CYBERBOSS_WEFLOW_INBOX_DISPLAY_NAME || ""
  ).trim();
  if (!talker) throw new Error("CYBERBOSS_REPAIR_VERIFY_CHAT (or CYBERBOSS_WEFLOW_INBOX_CHAT) is required");
  if (!contact) throw new Error("CYBERBOSS_REPAIR_VERIFY_DISPLAY_NAME (or CYBERBOSS_WEFLOW_INBOX_DISPLAY_NAME) is required");

  const runId = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${crypto.randomBytes(3).toString("hex")}`;
  const marker = `REPAIR_OK_${runId}`;
  const text = args.text
    || `[test] 服务已重启完成，这是一条验证消息 ${runId}。请简短回复，并原样包含标记：${marker}`;

  const result = {
    runId,
    marker,
    talker,
    contact,
    bridgeBaseUrl,
    weflowBaseUrl,
    readTransport: "wechat-db",
    dispatched: false,
    replySeen: false,
    ok: false,
  };
  fs.mkdirSync(STATE_DIR, { recursive: true });

  const send = await sendTrigger({
    config: sendConfig,
    bridgeBaseUrl,
    talker,
    contact,
    // CUA opens a conversation by its LABEL, and the legacy bridge name ("yourself")
    // is not necessarily the label the client renders; allow an explicit override and
    // fall back to the configured contact.
    chatLabel: String(process.env.CYBERBOSS_REPAIR_VERIFY_CUA_LABEL || contact).trim(),
    text,
    timeoutSeconds: 120,
  });
  result.transport = send.transport;
  result.sendStatus = send.status || (send.dispatched ? 200 : 0);
  result.sendBody = send.raw;
  if (!send.dispatched) {
    result.detail = `${send.transport} refused the trigger (HTTP ${result.sendStatus})`
      + (send.verificationError ? `: ${send.verificationError}` : "");
    result.verify = send.raw;
  } else {
    result.dispatched = true;
    // The trigger is itself an outgoing row from the same account, and its text
    // contains the marker (we ask the bot to echo it). So "an outgoing row that
    // contains the marker" also matches the trigger: a poll that accepts that
    // reports success before the bot has answered anything. The answer must be a
    // *later* row than the one we just sent, and never the trigger text itself.
    //
    // CUA hands back a hashed dispatch id rather than a row id, so on that transport
    // the ordering bound is unavailable and the text comparison carries the whole
    // judgement - which is why the trigger text itself is never accepted.
    //
    // `Number.parseInt` is the trap here: parseInt("94648a43571e7050") is 94648, a
    // perfectly finite number, so the "no numeric id, fall back to text" branch never
    // fired and every CUA round trip was rejected as "no reply containing …" even
    // though the reply row was in the chat (measured 2026-10-09). Only an all-digit id
    // may be used as an ordering bound.
    const triggerLocalIdText = String(send.localId || "").trim();
    const triggerLocalId = /^\d+$/.test(triggerLocalIdText) ? Number.parseInt(triggerLocalIdText, 10) : Number.NaN;
    const triggerText = text.trim();
    result.triggerLocalId = send.localId || "";
    const isRepairReply = (message) => {
      if (!isOutgoingMessage(message)) return false;
      const body = messageText(message);
      if (!body.includes(marker) || body.trim() === triggerText) return false;
      const localId = Number.parseInt(String(message.localId ?? ""), 10);
      if (Number.isFinite(triggerLocalId) && Number.isFinite(localId)) {
        return localId > triggerLocalId;
      }
      return true;
    };
    const deadline = Date.now() + args.timeoutMs;
    // One long-lived reader: the first snapshots call pays the decrypt, every later poll
    // costs milliseconds. `stop()` in the finally keeps it from outliving this run.
    const worker = new WechatDbWorker({
      pythonCommand: process.env.CYBERBOSS_WECHAT_DB_PYTHON || "python",
      logger: quietLogger,
    });
    try {
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        let messages = [];
        try {
          messages = await readChatMessages(worker, talker);
        } catch (error) {
          result.detail = `reader error: ${error.message}`;
          continue;
        }
        const hit = messages.find(isRepairReply);
        if (hit) {
          result.replySeen = true;
          result.ok = true;
          result.reply = messageText(hit).slice(0, 500);
          result.replyLocalId = hit.localId ?? "";
          result.replyAt = hit.timestamp || "";
          break;
        }
      }
    } finally {
      try {
        await worker.stop({ graceMs: 800 });
      } catch {
        worker.kill("verify finished");
      }
    }
    if (!result.ok) result.detail = result.detail || `no reply containing ${marker} within ${Math.round(args.timeoutMs / 1000)}s`;
  }

  const reportPath = path.join(STATE_DIR, `verify-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(reportPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  fs.appendFileSync(
    path.join(STATE_DIR, "verify.log"),
    `[${new Date().toISOString()}] ok=${result.ok} dispatched=${result.dispatched} detail=${result.detail || ""}\n`,
    "utf8",
  );
  console.log(JSON.stringify({ ...result, report: reportPath }, null, 2));
  return result.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error && error.stack ? error.stack : String(error));
    process.exit(1);
  },
);
