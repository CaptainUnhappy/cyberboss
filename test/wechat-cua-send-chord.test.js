#!/usr/bin/env node
/**
 * The CUA send chord.
 *
 * WeChat sends on Enter by default and on Ctrl+Enter when the client is configured that way
 * (the operator switched this deployment on 2026-10-14: "单回车则为换行"). The difference is
 * not cosmetic - a bare Return on a Ctrl+Enter client INSERTS A NEWLINE and sends nothing, so
 * every rung of the send ladder has to deliver the configured chord, and a rung that only
 * changed the composer must not be believed.
 *
 * Run: node test/wechat-cua-send-chord.test.js
 */

const assert = require("node:assert/strict");

const { CuaSession, sendMessage, parseSendChord, composerHoldsText } = require("../src/integrations/wechat-cua/client");

const TARGET = { pid: 4242, window_id: 999 };

const snapshot = (elements) => ({ elements, element_count: elements.length });
const row = (label, token = "tok-row") => ({ role: "ListItem", label, element_token: token });
const box = (label, value = "", token = "tok-box") => ({ role: "Edit", label, value, element_token: token });
const searchBox = (value = "") => ({ role: "Edit", label: "搜索", value, element_token: "tok-search" });

/**
 * A stateful fake driver: the window state is the script, not a call list.
 *
 * `get_window_state` answers with the CURRENT composer, so the ladder's own "is the text still
 * in the box?" probes behave the way the real client makes them behave.
 */
function statefulSession({ onWindowMessage = null, onHotkey = null } = {}) {
  const session = new CuaSession("chord-test");
  const calls = [];
  const state = { box: "", text: "", sent: false, windowMessageOptions: null };
  session.windowMinimized = () => false;
  session.sendReturnViaWindowMessage = (pid, options) => {
    calls.push({ tool: "window-message", options });
    state.windowMessageOptions = options;
    return onWindowMessage
      ? onWindowMessage(state, options)
      : { ok: false, error: "declared absent in this harness" };
  };
  session.call = (tool, args) => {
    calls.push({ tool, args });
    if (tool === "get_window_state") {
      const label = state.sent ? `文件传输助手 ${state.text} 13:21` : "文件传输助手";
      return snapshot([row(label), box("文件传输助手", state.box), searchBox()]);
    }
    if (tool === "type_text") {
      state.text = String(args.text ?? "");
      state.box = state.text;
      return { route: "accessibility", effect: "confirmed" };
    }
    if (tool === "set_value") {
      state.box = String(args.value ?? "");
      return { ok: true, effect: "confirmed" };
    }
    if (tool === "hotkey") {
      if (onHotkey) return onHotkey(state, args);
      state.box = "";
      state.sent = true;
      return { ok: true, route: "synthetic_events" };
    }
    if (tool === "press_key" || tool === "click") {
      // No route of this fake's client can send with a keystroke it was not given.
      return { __failed: true, payload: { refusal: { code: "stale_element_token", message: "refused in this harness" } } };
    }
    throw new Error(`unexpected call: ${tool}`);
  };
  return { session, calls, state };
}

// On a Ctrl+Enter client the send rung delivers the chord, and the bare-Return window message is
// not even tried: Qt reads modifier state from the keyboard, not from the messages it receives,
// so a message-level VK_CONTROL down makes the Return insert a newline instead of sending
// (measured live 2026-10-14: `vk=13 modifiers=ctrl`, composer gained a newline, nothing sent).
const text = "chord-probe";
{
  const { session, calls, state } = statefulSession();
  const result = sendMessage(TARGET, "文件传输助手", text, { session, sendChord: "ctrl+enter" });

  assert.equal(state.windowMessageOptions, null, "the zero-foreground rung cannot deliver a chord");
  const hotkey = calls.find((call) => call.tool === "hotkey");
  assert.deepEqual(hotkey?.args.keys, ["ctrl", "enter"], "the chord is delivered through the driver");
  const send = result.steps.find((step) => step.step === "send");
  assert.equal(send.via, "foreground-hotkey:ctrl+enter");
  assert.equal(result.ok, true, `expected ok, got ${result.verify}`);
  assert.equal(state.box, "", "the composer let the text go");
  assert.equal(calls.some((call) => call.tool === "type_text" && call.args.text === "\n"), false,
    "the bare-newline rung must not run on a Ctrl+Enter client");
  console.log("ok   a Ctrl+Enter client is sent with the chord; a bare Return is never used to send");
}

// A send that fails everywhere clears its own text out of the composer again.
{
  const { session, state } = statefulSession({
    onWindowMessage: () => ({ ok: true, output: "hk=1 vk=13 modifiers=ctrl wechat_foreground=False", wechatForeground: false }),
    // A refusal that changes nothing: the reply is still sitting in the box afterwards.
    onHotkey: () => ({ __failed: true, payload: { refusal: { code: "stale_element_token", message: "refused in this harness" } } }),
  });
  const result = sendMessage(TARGET, "文件传输助手", text, { session, sendChord: "ctrl+enter" });

  assert.equal(result.ok, false);
  assert.equal(result.certainNotSent, true, "the text never left the composer, and the caller has to know");
  assert.equal(result.leftoverCleared, true, "an unconfirmed send must not leave its text behind");
  assert.ok(result.steps.some((step) => step.step === "clear-unsent-text" && step.cleared === true));
  assert.equal(state.box, "", "the input box the operator looks at is left clean");
  console.log("ok   an unconfirmed send clears its own text from the composer");
}

// The chord itself.
{
  assert.deepEqual(parseSendChord("enter"), {
    key: "return", modifiers: [], hotkeyKeys: ["enter"], plainReturn: true, label: "enter",
  });
  const ctrl = parseSendChord("ctrl+enter");
  assert.deepEqual(ctrl.modifiers, ["ctrl"]);
  assert.deepEqual(ctrl.hotkeyKeys, ["ctrl", "enter"]);
  assert.equal(ctrl.plainReturn, false);
  assert.equal(parseSendChord("control+enter").label, "ctrl+enter", "control is ctrl");
  assert.equal(parseSendChord("CTRL+ENTER").label, "ctrl+enter", "case does not matter");
  assert.throws(() => parseSendChord("hyper+enter"), /unknown modifier/);
  assert.equal(composerHoldsText(`${text}\n`, text), true, "a trailing newline is still our text");
  assert.equal(composerHoldsText("", text), false);
  assert.equal(composerHoldsText(`${text}x`, text), false);
  console.log("ok   the chord is parsed, and a trailing newline still counts as our own text");
}
