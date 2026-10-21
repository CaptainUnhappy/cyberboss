#!/usr/bin/env node
/**
 * Zero-foreground send: write the composer with UIA, then send with a synchronous
 * window message.
 *
 * Why this works when the driver's own background path does not
 * ------------------------------------------------------------
 * The CUA driver's background delivery failed at the send step (measured
 * 2026-10-12: a background `click` on the send button reports UIA Invoke success
 * but WeChat ignores it, and no SendMsgRequestNew reaches the wire). A *synchronous*
 * WM_KEYDOWN sent straight to WeChat's top-level window is a different mechanism:
 * WeChat 4.x is a single-HWND Qt window, Qt dispatches the key to its own focused
 * widget, and that dispatch does not require the window to be foreground.
 *
 * Verified with an in-process observer (scripts/wechat-hook-observe.js) that logs
 * the serialized SendMsgRequestNew: message text and recipient were captured while
 * `GetForegroundWindow() != wechat hwnd`, and the text then appeared in the
 * conversation.
 *
 * usage:
 *   node scripts/wechat-background-send.js "<chat label>" "<text>" [--no-switch] [--dry]
 *
 *   --no-switch  assume the chat is already open (no foreground click at all)
 *   --dry        write the composer but do not send
 *
 * Exit code 0 means the client accepted the composer write; the send is proven by
 * the text leaving the composer.
 */

const path = require("node:path");
const { execFileSync } = require("node:child_process");
const ROOT = path.resolve(__dirname, "..");
process.chdir(ROOT);
require(path.join(ROOT, "node_modules", "dotenv")).config({ path: path.join(ROOT, ".env") });

const { CuaSession, toTarget, findWeChatWindow, currentConversation, ensureConversation } = require(
  path.join(ROOT, "src", "integrations", "wechat-cua", "client"));

const argv = process.argv.slice(2);
const flags = argv.filter((a) => a.startsWith("--"));
const positional = argv.filter((a) => !a.startsWith("--"));
const CHAT = positional[0] || "鏂囦欢浼犺緭鍔╂墜";
const TEXT = positional.slice(1).join(" ") || `BG-${Date.now()}`;
const NO_SWITCH = flags.includes("--no-switch");
const DRY = flags.includes("--dry");

const stamp = () => new Date().toISOString().slice(11, 19);
const log = (line) => console.log(`[${stamp()}] ${line}`);

/** Synchronous sleep: this script keeps one driver session and cannot go async. */
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Send one key to a window with SendMessageW (synchronous, no foreground needed).
 * Returns the value reported by the PowerShell helper.
 *
 * The chord comes from `CYBERBOSS_CUA_SEND_CHORD` (default `enter`, WeChat's factory setting).
 * On 2026-10-14 the operator switched this client to Ctrl+Enter, where a bare Return only
 * inserts a newline - a script that keeps delivering VK_RETURN alone would report a send and
 * leave the text sitting in the composer.
 */
function sendChord() {
  const parts = String(process.env.CYBERBOSS_CUA_SEND_CHORD || "enter").trim().toLowerCase()
    .split("+").map((item) => item.trim()).filter(Boolean);
  const key = parts.pop() || "enter";
  const vkOf = { ctrl: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, enter: 13, return: 13, tab: 9, space: 32 };
  const vk = vkOf[key];
  if (!vk) {
    throw new Error(`CYBERBOSS_CUA_SEND_CHORD names an unsupported key ${JSON.stringify(key)}`);
  }
  const modifiers = parts.map((part) => (part === "control" ? "ctrl" : part));
  return { vk, modifiers, hotkeyKeys: [...modifiers, key === "return" ? "enter" : key] };
}

function sendKey(pid, vk, modifiers = []) {
  const script = path.join(ROOT, "scripts", "windows", "sendmessage-key.ps1");
  const args = [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", script, "-TargetPid", String(pid), "-Vk", String(vk),
  ];
  if (modifiers.length) {
    args.push("-Modifiers", modifiers.join(","));
  }
  const out = execFileSync("powershell.exe", args, { encoding: "utf8", windowsHide: true, timeout: 20000 });
  return out.trim();
}

function main() {
  const session = new CuaSession(`bg-send-${Date.now()}`);
  const target = toTarget(findWeChatWindow(session));
  log(`target pid=${target.pid} window=${target.window_id}`);

  if (!NO_SWITCH) {
    const opened = ensureConversation(session, target, CHAT);
    log(`open: route=${opened.route} cost=${opened.cost}`);
  }

  let conv = currentConversation(session, target);
  if (String(conv.box?.value ?? "").length > 0) {
    // never type over someone else's stranded draft
    throw new Error(`composer already holds ${JSON.stringify(String(conv.box.value).slice(0, 60))}`);
  }

  const wrote = session.call("set_value", {
    ...toTarget(target),
    element_token: conv.box.element_token,
    value: TEXT,
  });
  log(`write(background): ${JSON.stringify(wrote?.payload?.summary ?? wrote).slice(0, 140)}`);
  conv = currentConversation(session, target);
  const held = String(conv.box?.value ?? "");
  if (held !== TEXT) {
    throw new Error(`composer holds ${JSON.stringify(held.slice(0, 60))} instead of the text`);
  }
  log(`composer holds the text (${held.length} chars)`);

  if (DRY) {
    log("--dry: leaving the text unsent");
    return 0;
  }

  const chord = sendChord();
  const composerText = () => String(currentConversation(session, target).box?.value ?? "").replace(/[\r\n]+$/, "");
  // Sent = the composer let OUR text go. A trailing newline is not a send: on a Ctrl+Enter
  // client a bare Return only breaks the line, so "the value changed" would be a false pass.
  const rungs = [];
  if (chord.modifiers.length === 0) {
    rungs.push({
      via: `window-message:vk${chord.vk}`,
      run: () => sendKey(target.pid, chord.vk, []),
    });
  } else {
    // Qt reads modifier state from the keyboard, not from received messages: a
    // SendMessageW(VK_CONTROL) around the Return makes it insert a newline instead of sending
    // (measured live 2026-10-14). So a chord is delivered through the driver, which the docs
    // route through SendInput with a brief foreground swap.
    rungs.push({
      via: `hotkey:${chord.hotkeyKeys.join("+")}`,
      run: () => JSON.stringify(session.call("hotkey", {
        ...toTarget(target), keys: chord.hotkeyKeys, delivery_mode: "foreground",
      })).slice(0, 160),
    });
  }
  rungs.push({
    via: "send-button",
    run: () => {
      const button = (currentConversation(session, target).snapshot?.elements || [])
        .find((el) => el.role === "Button" && String(el.label || "").trim() === "发送");
      if (!button) return "no 发送 button in this window";
      return JSON.stringify(session.call("click", {
        ...toTarget(target), element_token: button.element_token, delivery_mode: "foreground",
      })).slice(0, 160);
    },
  });

  for (const rung of rungs) {
    let output;
    try {
      output = rung.run();
    } catch (error) {
      output = `threw: ${String(error && error.message ? error.message : error).slice(0, 120)}`;
    }
    sleep(1200);
    log(`send(${rung.via}): ${output}`);
    if (composerText().length === 0) {
      log(`VERDICT: sent via ${rung.via} (composer is empty)`);
      return 0;
    }
    log(`  · composer still holds ${JSON.stringify(composerText().slice(0, 40))}, next rung`);
  }

  // Never leave our own text behind for the next send to trip over.
  const residue = composerText();
  if (residue.length > 0 && conv.box) {
    session.call("set_value", { ...toTarget(target), element_token: conv.box.element_token, value: "" });
    log(`cleared our own unsent text (was ${JSON.stringify(residue.slice(0, 40))})`);
  }
  log("VERDICT: NOT sent");
  return 1;
}

process.exitCode = main();

