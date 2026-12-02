"use strict";

/**
 * Fetch the ORIGINAL (HD) copy of a picture the user sent.
 *
 * Why this is a tool and not part of delivery: WeChat keeps the sender compressed
 * copy on disk and downloads the HD variant only when the message is opened. The
 * inbox therefore delivers whatever exists at that second, and a later re-read of
 * the same message keeps pointing at that older file. Measured 2026-10-22: the bot
 * told the user a 1170x14496 screenshot was "only 64 pixels wide" three times in a
 * row even though the HD copy had landed next to it.
 *
 * So the agent gets an explicit verb: resolve this chat now, make the client fetch
 * the HD copy if it is missing (bridge outbox command 27 with dl_type=3), wait, and
 * hand back the local path. Only the no-UI download is shared with delivery;
 * everything else is on demand.
 */

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_OUTBOX = path.join(REPO_ROOT, "tools", "jqr", "wx_hook_bridge", "bridge", "outbox", "next.txt");
const DEFAULT_TIMEOUT_MS = 60_000;
const POLL_MS = 1_500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isHd(message) {
  const source = String(message?.imageSource || "").toLowerCase();
  const attachment = String(message?.attachments?.[0]?.path || "").toLowerCase();
  return source.endsWith("_h.dat") || source.includes("_h.jpg") || attachment.includes("_h.jpg");
}

function describe(message) {
  const attachment = Array.isArray(message?.attachments) ? message.attachments[0] : null;
  const filePath = String(attachment?.path || "");
  const [width, height] = String(message?.imageSize || "").split("x");
  return {
    localId: String(message?.localId ?? ""),
    path: filePath,
    width: Number(width) || 0,
    height: Number(height) || 0,
    quality: String(message?.imageQuality || ""),
    bytes: Number(fs.existsSync(filePath) ? fs.statSync(filePath).size : 0),
    source: String(message?.imageSource || ""),
    hd: isHd(message),
  };
}

class OriginalImageService {
  constructor({ config }) {
    this.config = config || {};
  }

  readerScript() {
    return this.config.wechatDbReaderScript
      || path.join(REPO_ROOT, "scripts", "wechat-db-inbox-read.py");
  }

  pythonCommand() {
    return this.config.wechatDbPythonCommand || "python";
  }

  /** One snapshot of this chat, exactly what the inbox reader would produce. */
  readSnapshot(chatId, limit = 12) {
    const args = [this.readerScript(), "--chat", chatId, "--limit", String(limit)];
    return new Promise((resolve, reject) => {
      execFile(this.pythonCommand(), args, {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          CYBERBOSS_WECHAT_DB_KEY: this.config.wechatDbKey || process.env.CYBERBOSS_WECHAT_DB_KEY || "",
          CYBERBOSS_WECHAT_DB_DIR: this.config.wechatDbDataDir || process.env.CYBERBOSS_WECHAT_DB_DIR || "",
          CYBERBOSS_WECHAT_DB_WXID: this.config.wechatDbWxid || process.env.CYBERBOSS_WECHAT_DB_WXID || "",
          CYBERBOSS_WECHAT_DB_CACHE_DIR: this.config.wechatDbCacheDir || process.env.CYBERBOSS_WECHAT_DB_CACHE_DIR || "",
        },
        maxBuffer: 16 * 1024 * 1024,
        timeout: DEFAULT_TIMEOUT_MS,
      }, (error, stdout) => {
        if (error) {
          reject(new Error(`reader failed: ${error.message}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseError) {
          reject(new Error(`reader returned unreadable JSON: ${parseError.message}`));
        }
      });
    });
  }

  /** Ask the injected bridge to make the client download this picture HD copy. */
  requestHd(message) {
    const msgId = String(message?.serverId || "").trim();
    if (!msgId) return false;
    const outbox = process.env.CYBERBOSS_WECHAT_MEDIA_OUTBOX || DEFAULT_OUTBOX;
    try {
      if (fs.existsSync(outbox) && fs.statSync(outbox).size > 0) return false;
      fs.mkdirSync(path.dirname(outbox), { recursive: true });
      const seq = String(Date.now());
      const line = [seq, "27", msgId, "3", "1", "1", "8000", "260"].join("\t");
      const temp = `${outbox}.${process.pid}.tmp`;
      fs.writeFileSync(temp, line, "utf8");
      fs.renameSync(temp, outbox);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resolve the original picture for this chat.
   * @returns {Promise<{localId:string,path:string,width:number,height:number,quality:string,source:string,hd:boolean,requested:boolean}>}
   */
  async fetchOriginal({ senderId = "", localId = "", waitMs = 12_000 } = {}) {
    const chatId = String(senderId || "").trim();
    if (!chatId) throw new Error("this tool needs a chat id (senderId)");

    const pick = (snapshot) => {
      const images = (snapshot?.messages || []).filter((message) => String(message?.kind) === "image");
      if (localId) return images.find((message) => String(message.localId) === String(localId)) || null;
      return images[images.length - 1] || null;
    };

    let snapshot = await this.readSnapshot(chatId);
    let message = pick(snapshot);
    if (!message) throw new Error("no picture in this chat recent history");
    const initial = describe(message);
    if (isHd(message)) return { ...initial, hd: true, requested: false };

    // Always ask once: the message may predate the HD download, and the reader
    // cannot tell "compressed copy" from "HD that arrived under the plain name".
    const requested = this.requestHd(message);
    const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
    let best = initial;
    while (Date.now() < deadline) {
      await sleep(POLL_MS);
      snapshot = await this.readSnapshot(chatId);
      const next = pick(snapshot);
      if (!next) continue;
      const described = describe(next);
      if (described.width * described.height > best.width * best.height) best = described;
      if (isHd(next) || described.width * described.height > initial.width * initial.height) {
        return { ...best, hd: true, requested };
      }
    }
    return { ...best, hd: false, requested };
  }
}

module.exports = { OriginalImageService };
