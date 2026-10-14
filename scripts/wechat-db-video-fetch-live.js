#!/usr/bin/env node
/**
 * End-to-end acceptance: does the SERVICE fetch a newly arrived video's body by itself?
 *
 * Measured shape: a received video has no local body until the client plays it, so the
 * inbox clicks the bubble once per chat per cooldown and then re-reads. This script runs
 * that exact path against the live client and the live database - no mocks - and prints the
 * state before and after:
 *
 *   1. reader says the video is `missing` (nothing on disk);
 *   2. one `pollOnce()` runs with a `videoFetch` callback wired exactly as app.js wires it;
 *   3. the reader says `original`, and `msg/video/<month>/` holds a file whose stem is the
 *      row's `packed_info_data` stem and whose size equals the row's `<length>`.
 *
 * usage: node scripts/wechat-db-video-fetch-live.js [chat wxid] [--no-delete]
 */
const fs = require("node:fs");
const path = require("node:path");

require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const ROOT = path.resolve(__dirname, "..");

const CHAT = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "wxid_ubo0cy5xh4px22";
const ACCOUNT = path.join(process.env.CYBERBOSS_WECHAT_DB_DIR || "D:\\xwechat_files", "wxid_ty69l7hjiqt012_f2b4");
const VIDEO_DIR = path.join(ACCOUNT, "msg", "video");

function listVideos() {
  const out = [];
  if (!fs.existsSync(VIDEO_DIR)) return out;
  for (const month of fs.readdirSync(VIDEO_DIR)) {
    const folder = path.join(VIDEO_DIR, month);
    if (!fs.statSync(folder).isDirectory()) continue;
    for (const name of fs.readdirSync(folder)) {
      const full = path.join(folder, name);
      out.push({ rel: `${month}/${name}`, size: fs.statSync(full).size });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

async function createSource() {
  const { WechatDbWorker } = require(path.join(ROOT, "src", "integrations", "wechat-db", "worker"));
  const { WechatDbInboxSource } = require(path.join(ROOT, "src", "integrations", "wechat-db", "inbox"));
  const { sharedLedger } = require(path.join(ROOT, "src", "integrations", "wechat-cua", "outbound"));
  const { readConfig } = require(path.join(ROOT, "src", "core", "config"));
  const config = readConfig();
  const worker = new WechatDbWorker({
    pythonCommand: config.wechatDbPythonCommand,
    scriptPath: config.wechatDbReaderScript,
    env: {
      CYBERBOSS_WECHAT_DB_KEY: config.wechatDbKey,
      CYBERBOSS_WECHAT_DB_DIR: config.wechatDbDataDir,
      CYBERBOSS_WECHAT_DB_WXID: config.wechatDbWxid,
      CYBERBOSS_WECHAT_DB_ACCOUNT_DIR: config.wechatDbAccountDir,
      CYBERBOSS_WECHAT_DB_SELF_WXID: config.wechatDbSelfWxid,
      CYBERBOSS_WECHAT_DB_CACHE_DIR: config.wechatDbCacheDir,
      CYBERBOSS_STATE_DIR: config.stateDir,
    },
  });
  const delivered = [];
  const source = new WechatDbInboxSource({
    config,
    worker,
    chats: config.wechatDbInboxChats,
    ledger: sharedLedger,
    pollIntervalMs: config.wechatDbInboxPollMs,
    historyLimit: config.wechatDbInboxHistoryLimit,
    imageUpgrade: null,
    onMessage: async (message, snapshot) => {
      delivered.push({
        localId: message?.localId,
        kind: message?.kind,
        videoQuality: message?.videoQuality,
        videoSource: message?.videoSource,
        attachments: (message?.attachments || []).map((a) => a.path),
        peer: snapshot?.displayName,
      });
    },
  });
  // The production behaviour under test, wired exactly as app.js wires it.
  const { CuaSession, findWeChatWindow, toTarget, ensureConversation } = require(
    path.join(ROOT, "src", "integrations", "wechat-cua", "client"));
  const { clickMessage, findBubbleByScrolling, isFullyInView, isVideoBubble } = require(
    path.join(ROOT, "src", "integrations", "wechat-cua", "message-click"));
  source.expandFetch = (peer, talker, targets) => {
    const session = new CuaSession(`cyberboss-expand-live-${process.pid}`);
    const win = findWeChatWindow(session);
    if (win?.minimized) session.restoreMinimized(win.pid);
    const target = toTarget(findWeChatWindow(session));
    ensureConversation(session, target, peer, { settleMs: 1500 });
    console.log(`[live] targets: ${JSON.stringify(targets.map((t) => t.reason))}`);
    let clicked = 0;
    for (const entry of targets.slice(0, 3)) {
      const message = entry.message || {};
      const kind = String(message.kind || "");
      const matcher = kind === "video"
        ? (text) => isVideoBubble(text)
        : (text) => {
          const title = String(message.cardTitle || "");
          if (title && text.includes(title)) return true;
          return /聊天记录/.test(text);
        };
      const fresh = session.call("get_window_state", { ...target, max_elements: 400, include_screenshot: false });
      let freshPayload = fresh?.payload ?? fresh;
      let bubble = (freshPayload?.elements || []).find(
        (el) => el?.role === "ListItem" && matcher(String(el.label || ""))
      );
      if (!bubble) {
        console.log(`[live] kind=${kind} localId=${message.localId}: no bubble in view`);
        continue;
      }
      if (!isFullyInView(bubble, freshPayload?.window_bounds)) {
        const moved = findBubbleByScrolling(session, target, (text) => matcher(text), {
          snapshot: freshPayload,
          maxSteps: 4,
        });
        console.log(`[live] scrolled steps=${moved.steps} `
          + `inView=${Boolean(moved.element && isFullyInView(moved.element, moved.snapshot?.window_bounds))}`);
        if (!moved.element || !isFullyInView(moved.element, moved.snapshot?.window_bounds)) {
          console.log(`[live] kind=${kind} localId=${message.localId}: stayed out of view; not clicking blind`);
          continue;
        }
        freshPayload = moved.snapshot;
        bubble = moved.element;
      }
      const inView = (bubble.frame?.y ?? -1) >= 0;
      const result = clickMessage(session, target, bubble, {
        snapshot: freshPayload,
        bounds: freshPayload?.window_bounds,
        captureId: freshPayload?.capture_id,
      });
      console.log(`[live] click kind=${kind} localId=${message.localId} label=${JSON.stringify(String(bubble.label || "").slice(0, 30))} `
        + `frame=${JSON.stringify(bubble.frame)} inView=${inView} clicked=${result.clicked} route=${result.route} `
        + `point=${JSON.stringify(result.point)} ${result.error || ""}`);
      if (result.clicked) {
        clicked += 1;
        break;
      }
    }
    return clicked > 0;
  };
  return { source, delivered };
}

async function readVideos(source) {
  const snapshots = await source.worker.snapshots({ chats: [CHAT], limit: 60 });
  const chat = (snapshots?.chats || [])[0];
  return (chat?.messages || []).filter((m) => m.kind === "video").map((m) => ({
    localId: m.localId, videoQuality: m.videoQuality, videoSource: m.videoSource,
  }));
}

(async () => {
  console.log("[live] videos on disk before:", JSON.stringify(listVideos()));
  const { source, delivered } = await createSource();
  console.log("[live] reader before:", JSON.stringify(await readVideos(source)));

  console.log("[live] running one pollOnce() ...");
  const result = await source.pollOnce();
  console.log("[live] poll result:", JSON.stringify(result));
  console.log("[live] videos on disk after:", JSON.stringify(listVideos()));
  console.log("[live] reader after:", JSON.stringify(await readVideos(source)));
  console.log("[live] delivered during poll:", JSON.stringify(delivered));
  console.log("[live] stats:", JSON.stringify({
    videoFetches: source.stats.videoFetches,
    videoFetched: source.stats.videoFetched,
    errors: source.stats.errors,
  }));
  await source.stop?.();
  process.exit(0);
})().catch(async (error) => {
  console.error("[live] failed:", error?.stack || error);
  process.exit(1);
});
