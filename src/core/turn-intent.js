"use strict";

/**
 * What the user asked for, in the user's words.
 *
 * The old progress fallback described the tool that happened to run first
 * ("我先跑一条命令"), which told the user nothing about the task and read like a
 * log line. This module derives one intent-level sentence from the inbound
 * message, media, and links, so the first process bubble can say what the bot is
 * about to do: "好的，我来看一下这个视频".
 *
 * It is deliberately heuristic: the goal is a natural opening, not a classifier.
 * A miss falls back to the tool-derived line, so an unusual message never blocks
 * the turn.
 */

const VIDEO_HOST_RE = /(?:b23\.tv|bilibili\.com|youtube\.com|youtu\.be|douyin\.com|iesdouyin\.com|kuaishou\.com|ixigua\.com|v\.qq\.com|weibo\.com\/tv)/i;
const URL_RE = /https?:\/\/[^\s]+/i;
const SUMMARY_RE = /总结|摘要|概括|讲了什么|说了什么|讲了啥|主要内容|核心|要点|提炼|梳理|分析|解读|看懂|转写|字幕/i;
const CODE_RE = /代码|项目|仓库|脚本|报错|错误|bug|测试|部署|接口|服务|函数|配置|日志|命令|编译|构建|重构|优化|修复/i;
const TASK_RE = /帮我|给我|做个|做一个|写个|写一个|改一下|修一下|查一下|看一下|检查|排查|处理|整理|生成|创建|安装|配置|部署|实现|优化|分析|总结|翻译|转写|提取|对比|找一下|发我|发给我/i;
const FILE_EXT_RE = /\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|txt|md|csv|json|ya?ml)\b/i;

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeKind(value) {
  return normalizeText(value).toLowerCase();
}

function collectKinds(prepared = {}) {
  const kinds = new Set();
  if (prepared.contentKind) {
    kinds.add(normalizeKind(prepared.contentKind));
  }
  for (const item of Array.isArray(prepared.quotedContexts) ? prepared.quotedContexts : []) {
    if (item?.kind) kinds.add(normalizeKind(item.kind));
  }
  for (const item of Array.isArray(prepared.attachments) ? prepared.attachments : []) {
    if (item?.kind) kinds.add(normalizeKind(item.kind));
    const mime = normalizeKind(item?.mimeType);
    if (mime.startsWith("image/")) kinds.add("image");
    if (mime.startsWith("video/")) kinds.add("video");
    if (mime.startsWith("audio/")) kinds.add("voice");
  }
  return kinds;
}

function collectText(prepared = {}) {
  const parts = [
    prepared.originalText,
    prepared.text,
    prepared.contentTitle,
    prepared.contentText,
    prepared.contentUrl,
  ];
  for (const item of Array.isArray(prepared.quotedContexts) ? prepared.quotedContexts : []) {
    parts.push(item?.title, item?.text, item?.url);
  }
  for (const item of Array.isArray(prepared.attachments) ? prepared.attachments : []) {
    parts.push(item?.fileName, item?.sourceFileName, item?.absolutePath, item?.mimeType);
  }
  return parts.map(normalizeText).filter(Boolean).join("\n");
}

function makeIntent(kind, opening, ongoing) {
  return { kind, opening, ongoing };
}

/**
 * Derive one intent-level opening and a short rotation of ongoing lines.
 * Returns null for ordinary chat, where a process update would be noise.
 */
function deriveTurnIntent(prepared = {}) {
  const text = collectText(prepared);
  if (!text) {
    return null;
  }
  const kinds = collectKinds(prepared);
  // A forwarded chat is source material, not the task. Its transcript can
  // mention a video or a file without the user asking us to watch or read it.
  if (/合并转发|聊天记录|转发记录/.test(text)) {
    return makeIntent("task", "好的，我先看一下", [
      "还在看这段记录",
      "快好了，稍等",
      "还在收尾",
    ]);
  }
  const hasUrl = URL_RE.test(text) || Boolean(normalizeText(prepared.contentUrl));
  const hasSummary = SUMMARY_RE.test(text);
  const hasVideo = kinds.has("video")
    || VIDEO_HOST_RE.test(text)
    || (hasSummary && /视频|短视频|B站|b站|哔哩哔哩|抖音|youtube/i.test(text));
  const hasImage = kinds.has("image");
  const hasAudio = kinds.has("voice") || kinds.has("audio");
  const hasFile = kinds.has("file") || FILE_EXT_RE.test(text);
  const hasLink = kinds.has("link") || hasUrl;

  // A link/file/voice that arrived without a prompt is receipt-only material
  // for the main account: the turn may legitimately answer with silence. An
  // opening would promise work that never happens. Direct images and videos are
  // the documented exception - those are always treated as tasks.
  const receiptOnly = prepared.sharedContent === true
    && prepared.explicitPrompt !== true
    && !kinds.has("image")
    && !kinds.has("video");
  if (receiptOnly) {
    return null;
  }

  if (hasVideo) {
    return makeIntent("video", "好的，我来看一下这个视频", [
      "还在看这个视频",
      "视频有点长，我还在整理",
      "还在把视频里的重点理出来",
      "还在收尾，稍等",
    ]);
  }
  if (hasImage) {
    return makeIntent("image", "好，我先看看这张图", [
      "还在看这张图",
      "图里的信息我还在整理",
      "还在收尾，稍等",
    ]);
  }
  if (hasAudio) {
    return makeIntent("audio", "好，我先把这段语音听完", [
      "还在听这段语音",
      "语音内容我还在整理",
      "还在收尾，稍等",
    ]);
  }
  if (hasFile) {
    return makeIntent("file", "好，我先把这份文件看一下", [
      "还在看这份文件",
      "文件内容我还在整理",
      "还在收尾，稍等",
    ]);
  }
  if (hasLink) {
    return makeIntent("link", "好的，我来看一下这篇", [
      "还在看这篇",
      "内容有点长，我还在整理",
      "还在把要点理出来",
      "还在收尾，稍等",
    ]);
  }
  if (CODE_RE.test(text)) {
    return makeIntent("code", "好，我先看一下现在的代码", [
      "还在看代码",
      "在跑一下确认问题",
      "还在改，稍等",
      "还在收尾，稍等",
    ]);
  }
  if (TASK_RE.test(text)) {
    return makeIntent("task", "好的，我先看一下", [
      "还在处理",
      "快好了，稍等",
      "还在收尾",
    ]);
  }
  if (hasSummary) {
    return makeIntent("summary", "好的，我先整理一下", [
      "还在整理",
      "快好了，稍等",
      "还在收尾",
    ]);
  }
  return null;
}

function normalizeTurnIntent(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const kind = normalizeText(value.kind).toLowerCase();
  const opening = normalizeText(value.opening);
  if (!kind || !opening) {
    return null;
  }
  const ongoing = (Array.isArray(value.ongoing) ? value.ongoing : [])
    .map(normalizeText)
    .filter(Boolean)
    .slice(0, 5);
  return { kind, opening, ongoing };
}

function buildOpeningProgressText(intent) {
  return normalizeText(normalizeTurnIntent(intent)?.opening);
}

/**
 * The ongoing line for the Nth fallback after the opening. An exhausted
 * rotation returns "" so the caller can fall back to the tool-derived line
 * instead of repeating the same sentence.
 */
function pickOngoingProgressText(intent, index) {
  const normalized = normalizeTurnIntent(intent);
  if (!normalized || !normalized.ongoing.length) {
    return "";
  }
  const position = Number.isInteger(index) && index >= 0 ? index : 0;
  return normalized.ongoing[position] || "";
}

module.exports = {
  deriveTurnIntent,
  normalizeTurnIntent,
  buildOpeningProgressText,
  pickOngoingProgressText,
  SUMMARY_RE,
  CODE_RE,
  TASK_RE,
};
