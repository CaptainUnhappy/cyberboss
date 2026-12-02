#!/usr/bin/env node
"use strict";

/**
 * Print the highest-liked root comments from a bilibili-nologin comments.json.
 *
 * Usage:
 *   node scripts/bilibili-top-comments.js <comments.json|outputDir> [count] [--json]
 *
 * bilibili-nologin writes comments.json next to comments.txt; this helper keeps
 * "top 5 by likes" deterministic instead of relying on the text file's fetch order.
 */

const fs = require("fs");
const path = require("path");

function fail(message) {
  console.error(message);
  process.exit(1);
}

const argv = process.argv.slice(2);
const jsonMode = argv.includes("--json");
const positional = argv.filter((item) => !item.startsWith("--"));
if (positional.length === 0) {
  fail("Usage: node scripts/bilibili-top-comments.js <comments.json|outputDir> [count] [--json]");
}

const input = positional[0];
const count = Math.max(1, Math.min(50, Number(positional[1] || 5) || 5));
const filePath = fs.existsSync(input) && fs.statSync(input).isDirectory()
  ? path.join(input, "comments.json")
  : input;

let payload;
try {
  payload = JSON.parse(fs.readFileSync(filePath, "utf8"));
} catch (error) {
  fail(`Cannot read ${filePath}: ${error.message}`);
}

const comments = Array.isArray(payload.comments) ? payload.comments : [];
const isRoot = (item) => item && (item.level === "root" || !item.rootId || item.rootId === item.id);
const byLikes = (left, right) => (
  (Number(right.likes) || 0) - (Number(left.likes) || 0)
  || (Number(right.replyCount) || 0) - (Number(left.replyCount) || 0)
  || (Number(left.createdAtUnix) || 0) - (Number(right.createdAtUnix) || 0)
);

const roots = comments.filter(isRoot).sort(byLikes).slice(0, count);
const repliesByRoot = new Map();
for (const item of comments) {
  if (isRoot(item)) continue;
  const key = item.rootId;
  if (!key) continue;
  if (!repliesByRoot.has(key)) repliesByRoot.set(key, []);
  repliesByRoot.get(key).push(item);
}

const rows = roots.map((root, index) => {
  const replies = (repliesByRoot.get(root.id) || []).sort(byLikes).slice(0, 3).map((reply) => ({
    likes: Number(reply.likes) || 0,
    user: reply.userName || "",
    text: String(reply.message || "").trim(),
  }));
  return {
    rank: index + 1,
    likes: Number(root.likes) || 0,
    replies: Number(root.replyCount) || 0,
    user: root.userName || "",
    text: String(root.message || "").trim(),
    url: root.url || "",
    topReplies: replies,
  };
});

if (jsonMode) {
  console.log(JSON.stringify({
    title: payload.video?.title || "",
    bvid: payload.video?.bvid || "",
    capturedAt: payload.capturedAt || "",
    totalRoot: comments.filter(isRoot).length,
    rows,
  }, null, 2));
  process.exit(0);
}

console.log(`${payload.video?.title || "(unknown video)"} | ${payload.video?.bvid || ""} | 主评论 ${comments.filter(isRoot).length} 条 | 抓取 ${payload.capturedAt || ""}`);
for (const row of rows) {
  console.log(`\n${row.rank}. 赞 ${row.likes} · 回复 ${row.replies} · ${row.user}`);
  console.log(row.text.replace(/\n/g, " "));
  if (row.url) console.log(row.url);
  for (const reply of row.topReplies) {
    console.log(`   ↳ 赞 ${reply.likes} · ${reply.user}: ${reply.text.replace(/\n/g, " ").slice(0, 160)}`);
  }
}
