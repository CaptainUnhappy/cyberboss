#!/usr/bin/env node
/**
 * Click a message in WeChat - the capability the video path needs, as a real tool.
 *
 * Why a tool instead of `session.call("click", ...)`: WeChat's chat surface is largely
 * self-drawn, so a message bubble exposes only a bare `ListItem` (invoke/select) and a
 * foreground pixel click from this process is refused while the desktop's foreground
 * belongs to the browser showing the agent's UI. Measured 2026-10-10: the sequence that
 * works is (a) locate the bubble in the accessibility tree, (b) take its ABSOLUTE SCREEN
 * centre from `BoundingRectangle` - never arithmetic on the driver's PNG, which is scaled,
 * nor on `MainWindowHandle`, which pointed at a different window, (c) raise WeChat with
 * AttachThreadInput + SetForegroundWindow and inject the click from the SAME process.
 * `src/integrations/wechat-cua/window-action.ps1` is that helper; this script drives it
 * and adds the one thing the driver cannot: finding the message to click.
 *
 * usage:
 *   node scripts/wechat-click-message.js --chat 柳毓琳 --match "视频" [--scroll 6] [--verify-dir <dir>]
 *   node scripts/wechat-click-message.js --chat 柳毓琳 --match "聊天记录" --dry
 */

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const {
  CuaSession, toTarget, findWeChatWindow, currentConversation, ensureConversation, elements, labelOf,
} = require(path.join(ROOT, "src", "integrations", "wechat-cua", "client"));
const {
  screenPointOf, defaultRunWindowAction,
} = require(path.join(ROOT, "src", "integrations", "wechat-cua", "message-click"));

function arg(name, fallback = "") {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}
const has = (name) => process.argv.includes(`--${name}`);

const CHAT = arg("chat", "柳毓琳");
const MATCH = arg("match", "视频");
const SCROLL_TRIES = Number(arg("scroll", "0")) || 0;
const VERIFY_DIR = arg("verify-dir", "");
const DRY = has("dry");
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function dirState(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  for (const month of fs.readdirSync(dir)) {
    const sub = path.join(dir, month);
    if (!fs.statSync(sub).isDirectory()) continue;
    for (const name of fs.readdirSync(sub)) {
      const full = path.join(sub, name);
      out.push(`${month}/${name} ${fs.statSync(full).size}B`);
    }
  }
  return out.sort();
}

const session = new CuaSession(`wxdb-click-${Date.now()}`);
let win = findWeChatWindow(session);
const target = toTarget(win);
if (win.minimized) {
  console.log(JSON.stringify({ step: "restore", result: session.restoreMinimized(target.pid) }));
  sleep(1000);
  win = findWeChatWindow(session);
}

const open = currentConversation(session, target);
if (!new RegExp(`^\\s*${CHAT}`).test(open.label)) {
  const switched = ensureConversation(session, target, CHAT, { settleMs: 1800 });
  console.log(JSON.stringify({ step: "switch", route: switched.route, label: switched.label }));
}

const matchRe = new RegExp(MATCH);
const before = dirState(VERIFY_DIR);
let found = null;
let rect = null;

for (let attempt = 0; attempt <= SCROLL_TRIES && !found; attempt += 1) {
  const state = session.call("get_window_state", { ...target, max_elements: 400, include_screenshot: false });
  const payload = state?.payload ?? state;
  rect = payload?.window_bounds || rect;
  const list = elements(payload);
  found = list.find((el) => el?.role === "ListItem" && matchRe.test(labelOf(el))) || null;
  console.log(JSON.stringify({
    step: "look", attempt, windowBounds: rect,
    matches: list.filter((el) => el?.role === "ListItem" && matchRe.test(labelOf(el)))
      .map((el) => ({ label: labelOf(el).slice(0, 40), frame: el.frame })),
  }));
  if (found || attempt === SCROLL_TRIES) break;
  const scroll = defaultRunWindowAction({
    action: {
      type: "wheel",
      points: [{ x: Math.round((Number(rect?.x ?? 0) + Number(rect?.width ?? 0) / 2)), y: Math.round(Number(rect?.y ?? 0) + 400) }],
      clicks: 3,
      repeat: 25,
    },
  });
  console.log(JSON.stringify({ step: "scroll", ok: scroll?.ok, raised: scroll?.raised, error: scroll?.error }));
  sleep(400);
}

if (!found) {
  console.log(JSON.stringify({ step: "done", clicked: false, reason: `no message matching ${MATCH} found` }));
  process.exit(2);
}

const point = screenPointOf(found, rect);
console.log(JSON.stringify({ step: "target", label: labelOf(found).slice(0, 60), frame: found.frame, point }));
if (DRY) {
  console.log(JSON.stringify({ step: "done", clicked: false, dryRun: true }));
  process.exit(0);
}

// The driver's own background click first (free, no focus change) - it works on real UIA
// controls and is the documented mandatory first attempt.
const bg = session.call("click", { ...target, element_token: found.element_token, delivery_mode: "background" });
console.log(JSON.stringify({ step: "click-background", failed: Boolean(bg?.__failed), route: bg?.route, effect: bg?.effect }));

// Then the raise+inject helper, which is what actually reaches a self-drawn bubble.
const helper = defaultRunWindowAction({ action: { type: "click", points: [point] } });
console.log(JSON.stringify({ step: "click-helper", ok: helper?.ok, raised: helper?.raised, error: helper?.error }));

sleep(1500);
const after = dirState(VERIFY_DIR);
console.log(JSON.stringify({
  step: "done",
  clicked: Boolean(helper?.ok && helper?.raised),
  verifyDir: VERIFY_DIR || null,
  newFiles: after.filter((entry) => !before.includes(entry)),
  dir: VERIFY_DIR ? after : undefined,
}));
