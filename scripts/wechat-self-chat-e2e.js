#!/usr/bin/env node
"use strict";

/**
 * The self-test the operator asked for: run a drill through the bot's own same-account
 * conversation and verify there.
 *
 * "如果需要端到端测试，请对自己的同号进行做测试并验证" (2026-10-14). Three things are checked at
 * once, because all three were failing that day:
 *
 *   1. **`[test]` switches the delivery to the 同号 chat.** The probe is injected into a chat
 *      that is NOT the same-account one (default: 文件传输助手, which is the account's own note
 *      space), so the acknowledgement and the reply can only appear in the self chat if the
 *      route really moved. Nothing may land in the chat the probe came from.
 *   2. **The reply keeps its line breaks.** The probe asks for a three-line answer; the row is
 *      read back out of WeChat's own database with its newlines counted (`nl=`), so this is a
 *      question about bytes rather than about how a bubble looked.
 *   3. **The bot does not answer itself.** After the reply is observed the script keeps
 *      watching for a quiet window: an orphan 处理中 there is the echo bug (the bot reading its
 *      own row back as operator input), and it fails the run.
 *
 * The probe is sent through the real bridge client - the same code the bot sends with - and
 * deliberately through the `[test]` marker, so the run exercises the shipped path instead of a
 * private one.
 *
 * usage:
 *   node scripts/wechat-self-chat-e2e.js [--from filehelper] [--quiet-ms 20000] [--timeout-ms 180000]
 *                                        [--send-only] [--dry]
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
process.chdir(ROOT);
require(path.join(ROOT, "node_modules", "dotenv")).config({ path: path.join(ROOT, ".env") });

const { readConfig } = require(path.join(ROOT, "src", "core", "config"));
const { sendWeChatBridgeText } = require(path.join(ROOT, "src", "integrations", "wechat-bridge", "outbound"));

const PROCESSING_TEXT = "处理中";
const DEFAULT_FROM = "filehelper";
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_QUIET_MS = 20_000;
const POLL_MS = 2_000;
const READER_LIMIT = 12;

function parseArgv(argv) {
  const options = {
    from: DEFAULT_FROM,
    quietMs: DEFAULT_QUIET_MS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    sendOnly: false,
    dry: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--from": options.from = String(argv[++index] || "").trim(); break;
      case "--quiet-ms": options.quietMs = Number(argv[++index]); break;
      case "--timeout-ms": options.timeoutMs = Number(argv[++index]); break;
      case "--send-only": options.sendOnly = true; break;
      case "--dry": options.dry = true; break;
      default: throw new Error(`unknown argument ${arg}`);
    }
  }
  return options;
}

/** The rows of one chat, read straight out of WeChat's database with a private cache dir. */
function readChat(chat, cacheDir) {
  const result = spawnSync(process.env.CYBERBOSS_WECHAT_DB_PYTHON || "python", [
    "-u",
    path.join(ROOT, "scripts", "wechat-db-inbox-read.py"),
    "--chat", chat,
    "--limit", String(READER_LIMIT),
    "--cache-dir", cacheDir,
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      CYBERBOSS_WECHAT_DB_KEY: process.env.CYBERBOSS_WECHAT_DB_KEY || "",
      CYBERBOSS_WECHAT_DB_DIR: process.env.CYBERBOSS_WECHAT_DB_DIR || "",
    },
  });
  if (result.status !== 0) {
    throw new Error(`reader failed for ${chat}: ${String(result.stderr || result.stdout).slice(0, 400)}`);
  }
  const payload = JSON.parse(String(result.stdout).trim().split("\n").pop());
  return (payload.messages || []).map((message) => {
    const text = String(message.text || "");
    return {
      id: String(message.id || ""),
      localId: Number(message.localId) || 0,
      outgoing: message.direction === "outgoing",
      text,
      at: new Date(Number(message.timestamp) * 1000).toISOString(),
      newlines: (text.match(/\n/g) || []).length,
    };
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(code, message, detail = {}) {
  process.stdout.write(`${JSON.stringify({ ok: false, code, error: message, ...detail }, null, 2)}\n`);
  process.exitCode = 1;
}

async function main() {
  const options = parseArgv(process.argv.slice(2));
  const config = readConfig();
  const selfChat = String(config.wechatSelfChat || "").trim();
  const selfLabel = String(config.wechatSelfChatLabel || "").trim() || selfChat;
  if (!selfChat) {
    throw new Error("CYBERBOSS_WECHAT_SELF_CHAT (the same-account chat) is not configured");
  }
  const from = options.from || DEFAULT_FROM;
  if (from === selfChat || from === selfLabel) {
    // Not fatal, but then the routing half of the check proves nothing: say so.
    console.warn(`[self-chat-e2e] --from is the same-account chat itself; the routing check is vacuous`);
  }

  const runId = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
    + "-" + Math.random().toString(16).slice(2, 8);
  const marker = `SELF_E2E_${runId}`;
  const probeLines = [
    `[test] 同号自检 ${runId}（这条来自机器人自己的账号，属于演练）。`,
    "请按三行回答，每行一句，不要合并成一行：",
    `1) 第一行必须原样包含标记 ${marker}；`,
    "2) 第二行说一句当前时间；3) 第三行说「收到」。",
  ];
  const probeText = probeLines.join("\n");

  const cacheDir = path.join(os.tmpdir(), `cyberboss-self-chat-e2e-${process.pid}`);
  fs.mkdirSync(cacheDir, { recursive: true });

  const before = {
    from: readChat(from, cacheDir),
    self: readChat(selfChat, cacheDir),
  };
  const baselineSelfLocalId = Math.max(0, ...before.self.map((row) => row.localId));
  const newestBeforeFrom = Math.max(0, ...before.from.map((row) => row.at && Date.parse(row.at)));

  if (options.dry) {
    process.stdout.write(`${JSON.stringify({
      ok: true,
      dry: true,
      from,
      selfChat,
      probeText,
      wouldSendTo: from,
    }, null, 2)}\n`);
    return;
  }

  // The same-account send: this process is not the bot, so the row it writes is an
  // unattributed outgoing one - exactly what a manual message from the operator's phone
  // looks like, which is what makes the drill end-to-end instead of a private shortcut.
  const sent = await sendWeChatBridgeText({}, { text: probeText, talker: from, chatLabel: from });
  if (sent.dispatched !== true) {
    fail("SEND_FAILED", `the probe was not dispatched: ${sent.message}`, { marker });
    return;
  }
  console.log(`[self-chat-e2e] probe dispatched to ${from} (seq=${sent.seq || sent.message})`);

  if (options.sendOnly) {
    process.stdout.write(`${JSON.stringify({ ok: true, marker, sent, note: "send-only" }, null, 2)}\n`);
    return;
  }

  const deadline = Date.now() + Math.max(10_000, options.timeoutMs);
  let selfRows = [];
  let acknowledgement = null;
  let reply = null;
  let originRows = [];
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    selfRows = readChat(selfChat, cacheDir);
    originRows = readChat(from, cacheDir);
    // `localId` is per-chat monotonic, so "newer than everything that was there before the
    // probe" is the honest filter. (Comparing timestamps only would have matched an old
    // acknowledgement from a previous run sitting at the tail of the chat.)
    const after = selfRows.filter((row) => row.outgoing && row.localId > baselineSelfLocalId);
    acknowledgement = after.find((row) => row.text.trim() === PROCESSING_TEXT) || null;
    reply = after.find((row) => row.text.includes(marker)) || null;
    if (acknowledgement && reply && reply.localId > acknowledgement.localId) {
      break;
    }
  }

  // The write side of "newlines survive": the probe itself has to be in the chat it was sent
  // to with its three lines intact (the bridge carries a body with breaks over its JSON API).
  const probeRow = originRows.find((row) => row.outgoing && row.text.includes(marker)) || null;
  if (!probeRow) {
    fail("PROBE_NOT_FOUND", `the probe never appeared in ${from}`, { marker });
    return;
  }
  if (probeRow.newlines < 3) {
    fail("PROBE_FLATTENED", `the probe landed with ${probeRow.newlines} line break(s) instead of 3`, {
      marker,
      probe: probeRow.text,
    });
    return;
  }

  if (!reply) {
    fail("NO_REPLY", `no reply carrying ${marker} arrived in ${selfLabel} within ${options.timeoutMs}ms`, {
      marker,
      selfRows: selfRows.map((row) => `${row.at} ${row.outgoing ? "me" : "peer"} ${row.text.slice(0, 40)}`),
      originRowsTail: originRows.slice(-4).map((row) => `${row.at} ${row.text.slice(0, 40)}`),
    });
    return;
  }
  if (!acknowledgement || acknowledgement.localId >= reply.localId) {
    fail("ACK_ORDER", "the acknowledgement is missing or arrived after the reply", {
      marker,
      acknowledgement,
      reply,
    });
    return;
  }
  // Nothing may have been written into the chat the probe came from: that is the whole point
  // of switching the drill's delivery to the same-account chat.
  const leaked = originRows.filter((row) => row.localId > 0
    && Date.parse(row.at) > newestBeforeFrom - 1000
    && (row.text.includes(marker) !== true && row.text.trim() === PROCESSING_TEXT));
  if (leaked.length) {
    fail("ROUTE_LEAK", `a reply landed in ${from} instead of ${selfLabel}`, { marker, leaked });
    return;
  }
  const replyRow = reply;
  if (replyRow.newlines < 2) {
    fail("NO_NEWLINES", `the reply carries ${replyRow.newlines} line break(s); the probe asked for three lines`, {
      marker,
      reply: replyRow.text,
    });
    return;
  }

  // The quiet window: the echo bug shows up as an orphan 处理中 right after our own reply
  // (measured 2026-10-14: 22:22:04 reply → 22:22:05 orphan ack).
  await sleep(Math.max(0, options.quietMs));
  const afterQuiet = readChat(selfChat, cacheDir);
  const orphans = afterQuiet.filter((row) => row.localId > replyRow.localId && row.text.trim() === PROCESSING_TEXT);
  if (orphans.length) {
    fail("ECHO_ACK", `the bot acknowledged its own reply ${orphans.length} time(s) after the quiet window`, {
      marker,
      orphans: orphans.map((row) => `${row.at} localId=${row.localId}`),
      replyLocalId: replyRow.localId,
    });
    return;
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    runId,
    marker,
    from,
    selfChat,
    selfLabel,
    send: { seq: sent.seq, message: sent.message, chat: sent.chat },
    probe: { localId: probeRow.localId, newlines: probeRow.newlines },
    acknowledgement: { localId: acknowledgement.localId, at: acknowledgement.at },
    reply: {
      localId: replyRow.localId,
      at: replyRow.at,
      newlines: replyRow.newlines,
      length: replyRow.text.length,
      head: replyRow.text.slice(0, 120),
    },
    quietWindowMs: options.quietMs,
    checks: {
      dispatched: sent.dispatched === true,
      probeKeepsLineBreaks: probeRow.newlines >= 3,
      ackBeforeReply: acknowledgement.localId < replyRow.localId,
      replyKeepsLineBreaks: replyRow.newlines >= 2,
      noOrphanAcknowledgement: orphans.length === 0,
      routeStayedInSameAccountChat: leaked.length === 0,
    },
  }, null, 2)}\n`);
}

main().catch((error) => {
  fail(error?.code || "E2E_FAILED", error?.stack || String(error));
});
