/** Dump the raw shape of a few UIA elements so bubble text can be extracted. */
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");
process.chdir(ROOT);
require(path.join(ROOT, "node_modules", "dotenv")).config({ path: path.join(ROOT, ".env") });
const { CuaSession, toTarget, findWeChatWindow, ensureConversation, elements } = require(
  path.join(ROOT, "src", "integrations", "wechat-cua", "client"));

const LABEL = process.argv.slice(2).filter((a) => !a.startsWith("--"))[0] || "文件传输助手";

const session = new CuaSession(`dump-elems-${Date.now()}`);
const window = findWeChatWindow(session);
ensureConversation(session, toTarget(window), LABEL);
const snap = session.call("get_window_state", { window_id: window.window_id, max_elements: 4000 });
console.log("snapshot keys:", Object.keys(snap || {}).join(", "));
const list = elements(snap);
console.log("elements():", Array.isArray(list) ? list.length : typeof list);
const arr = Array.isArray(list) ? list : [];
console.log("--- first 3 raw elements ---");
for (const el of arr.slice(0, 3)) console.log(JSON.stringify(el).slice(0, 900));
const names = new Set();
for (const el of arr) for (const k of Object.keys(el || {})) names.add(k);
console.log("--- union of element keys ---", [...names].join(", "));
// Look for anything carrying Chinese text.
let shown = 0;
for (const el of arr) {
  const text = [el.label, el.name, el.value, el.text, el.legacy_name, el.automation_id]
    .filter((v) => typeof v === "string" && v.trim()).join(" || ");
  if (text && shown < 40) {
    shown += 1;
    console.log(`[${el.role || el.control_type || "?"}] ${text.slice(0, 160)}`);
  }
}
