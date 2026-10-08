/** Send one short line - the option C that got stranded by the mixed-message guard. */
const path = require("node:path");
const ROOT = path.resolve(__dirname, "..");
process.chdir(ROOT);
require(path.join(ROOT, "node_modules", "dotenv")).config({ path: path.join(ROOT, ".env") });
const { CuaSession, toTarget, findWeChatWindow, sendMessage } = require(
  path.join(ROOT, "src", "integrations", "wechat-cua", "client"));

const TEXT = process.argv.slice(2).join(" ") ||
  "C) 你自己换个工具取文件，我来对接。";

const session = new CuaSession(`tail-msg-${Date.now()}`);
const target = toTarget(findWeChatWindow(session));
const res = sendMessage(target, "文件传输助手", TEXT, { session, requireForegroundType: true });
console.log(JSON.stringify({ ok: res.ok, verify: res.verify, error: res.error, sendMs: res.sendMs }));
const failed = (res.steps || []).filter((s) => s.outcome?.failed);
for (const f of failed) console.log("FAILED STEP:", f.step, JSON.stringify(f.outcome).slice(0, 300));
