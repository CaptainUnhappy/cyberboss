/**
 * Show the visible conversation bubbles (ListItem rows) for a chat.
 * usage: node scripts/cua-read-chat.js <chatLabel>
 */
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");
process.chdir(ROOT);
require(path.join(ROOT, "node_modules", "dotenv")).config({ path: path.join(ROOT, ".env") });
const { CuaSession, toTarget, findWeChatWindow, ensureConversation, elements, labelOf } = require(
  path.join(ROOT, "src", "integrations", "wechat-cua", "client"));

const LABEL = process.argv.slice(2).filter((a) => !a.startsWith("--"))[0] || "文件传输助手";

const session = new CuaSession(`read-chat-${Date.now()}`);
const window = findWeChatWindow(session);
const target = toTarget(window);
console.log(`wechat pid=${target.pid} window=${target.window_id}`);
ensureConversation(session, target, LABEL);
const snap = session.call("get_window_state", { ...target, max_elements: 4000 });
if (snap?.__failed) {
  console.log("snapshot FAILED:", JSON.stringify(snap).slice(0, 400));
  process.exit(1);
}
const els = elements(snap);
console.log(`elements=${els.length}`);
const rows = els
  .filter((el) => el.role === "ListItem" && el.frame?.w > 0)
  .map((el) => ({ label: labelOf(el), x: el.frame.x, y: el.frame.y, w: el.frame.w }))
  .sort((a, b) => a.y - b.y);
console.log(`--- ${rows.length} ListItem rows ---`);
for (const r of rows.slice(-40)) {
  console.log(`y=${String(r.y).padStart(5)} x=${String(r.x).padStart(5)} w=${String(r.w).padStart(4)} ${String(r.label).slice(0, 200).replace(/\n/g, " ⏎ ")}`);
}
const composer = els.filter((el) => el.role === "Edit").map(labelOf).filter(Boolean);
console.log("--- composer(s) ---", JSON.stringify(composer).slice(0, 400));
