#!/usr/bin/env node
/**
 * Offline tests for "which window is WeChat?".
 *
 * Measured 2026-10-01 on the live desktop: WeChat showed its own "新版本" promo
 * dialog (690x564) while the chat window sat minimized (183x26). The old rule -
 * "the title-matching window with the largest area" - picked the promo, which has
 * no conversation list and no message box: the bot read an empty chat list (deaf)
 * and would have typed a reply into an advertisement. Identity is structural.
 *
 * Run: node test/wechat-cua-window.test.js
 */

const assert = require("assert");

const { findWeChatWindow } = require("../src/integrations/wechat-cua/client");

const PROMO = { pid: 1, window_id: 10, title: "微信", minimized: false, bounds: { x: 615, y: 229, width: 690, height: 564 } };
const MAIN = { pid: 1, window_id: 20, title: "微信", minimized: true, bounds: { x: -31992, y: -32000, width: 183, height: 26 } };

// Measured 2026-10-14 on the live desktop: a harness window whose TITLE mentions 微信
// (its session is named "清理微信更新升级包") sat next to the real client. The harness
// has a session list and an input box, so it scored a perfect chat structure and won the
// pick - every send went to a window with no "Ally" row. Only the binary tells them apart.
const HARNESS = {
  pid: 7608,
  window_id: 30,
  title: "清理微信更新升级包 — DeepSeek Harness",
  app_name: "DeepSeek Harness.exe",
  minimized: false,
  bounds: { x: 0, y: 0, width: 1920, height: 1020 },
};
const CLIENT = {
  pid: 44964,
  window_id: 40,
  title: "微信",
  app_name: "Weixin.exe",
  minimized: false,
  bounds: { x: 138, y: 76, width: 1107, height: 866 },
};

const row = (label) => ({ role: "ListItem", label, frame: { x: 485, y: 300, w: 300, h: 78 } });
const composer = { role: "Edit", label: "文件传输助手", value: "", frame: { x: 400, y: 700, w: 700, h: 60 } };
const promoElement = { role: "Button", label: "忽略本次更新", frame: { x: 700, y: 400, w: 120, h: 40 } };

function session({ windows, snapshots }) {
  return {
    call(tool, args) {
      if (tool === "list_windows") return { windows };
      if (tool === "get_window_state") return { elements: snapshots[args.window_id] || [] };
      throw new Error(`unexpected call ${tool}`);
    },
  };
}

// Measured 2026-10-16 on the live desktop: two clients, same binary, two accounts
// (pid 31468 = Ally, pid 48900 = Azzy). A window record names no account, so the scorer
// below cannot tell them apart - and the canary receipts show what that cost: the driver
// ended up in the client whose chat list has no "Ally" row.
const ALLY = { pid: 31468, window_id: 50, title: "微信", app_name: "Weixin.exe", minimized: false, bounds: { x: 0, y: 0, width: 1107, height: 866 } };
const AZZY = { pid: 48900, window_id: 60, title: "微信", app_name: "Weixin.exe", minimized: true, bounds: { x: -31992, y: -32000, width: 183, height: 26 } };

test_a_promo_dialog_never_wins_over_the_chat_window();
test_without_a_structural_match_the_largest_window_is_used();
test_a_chat_like_window_of_another_binary_never_wins_over_the_client();
test_the_binary_filter_holds_even_when_the_client_has_no_structural_match();
test_two_client_processes_are_refused_instead_of_guessed_between();
test_an_explicit_pid_pin_picks_the_client_deliberately();
console.log("all window tests passed");

function test_two_client_processes_are_refused_instead_of_guessed_between() {
  const s = session({
    windows: [ALLY, AZZY],
    snapshots: {
      50: [row("柳毓琳\nhi\n13:00\n"), row("Azzy\nold\n13:01\n"), composer],
      60: [row("Ally\nhi\n13:02\n"), row("柳毓琳\nold\n13:03\n"), composer],
    },
  });
  assert.throws(
    () => findWeChatWindow(s),
    (error) => {
      assert.strictEqual(error.code, "CUA_WINDOW_AMBIGUOUS", "the refusal must be identifiable");
      assert.strictEqual(error.deliveryUncertain, false, "nothing was typed, so this is a CERTAIN failure");
      assert.match(error.message, /pid=31468/);
      assert.match(error.message, /pid=48900/, "the message must name both candidates");
      return true;
    },
    "driving the wrong account is worse than not driving anything",
  );
  console.log("ok   two client processes are refused, never guessed between");
}

function test_an_explicit_pid_pin_picks_the_client_deliberately() {
  const s = session({
    windows: [ALLY, AZZY],
    snapshots: { 50: [row("柳毓琳\nhi\n13:00\n"), composer], 60: [row("Ally\nhi\n13:02\n"), composer] },
  });
  process.env.CYBERBOSS_CUA_WINDOW_PID = "48900";
  try {
    const win = findWeChatWindow(s);
    assert.strictEqual(win.pid, 48900, "an explicit pin selects that client, and only it");
    assert.strictEqual(win.candidates, 1, "the pin shrinks the pool instead of adding a tie-breaker");
  } finally {
    delete process.env.CYBERBOSS_CUA_WINDOW_PID;
  }
  console.log("ok   an explicit pid pin picks the client deliberately");
}

function test_a_promo_dialog_never_wins_over_the_chat_window() {
  const s = session({
    windows: [PROMO, MAIN],
    snapshots: { 10: [promoElement], 20: [row("文件传输助手\nhi\n13:00\n"), row("Azzy\nold\n13:01\n"), composer] },
  });
  const win = findWeChatWindow(s);
  assert.strictEqual(win.window_id, 20, "the chat window must win even though the promo is far larger");
  assert.strictEqual(win.matchedBy, "chat-structure");
  assert.strictEqual(win.candidates, 2, "both title-matching windows were considered");
  console.log("ok   a larger promo dialog does not shadow the chat window");
}

function test_without_a_structural_match_the_largest_window_is_used() {
  const s = session({ windows: [PROMO, MAIN], snapshots: { 10: [promoElement], 20: [promoElement] } });
  const win = findWeChatWindow(s);
  assert.strictEqual(win.window_id, 10, "with nothing looking like a chat client, size remains the fallback");
  assert.strictEqual(win.matchedBy, "largest-window", "and the caller can tell that this was a guess");
  console.log("ok   with no structural match it falls back to size, and says so");
}

function test_a_chat_like_window_of_another_binary_never_wins_over_the_client() {
  const s = session({
    windows: [HARNESS, CLIENT],
    snapshots: {
      // The harness is the better-looking chat of the two, and still must lose.
      30: [row("清理微信更新升级包\nhi\n13:00\n"), row("另一个会话\nold\n13:01\n"), composer],
      40: [row("Ally\nhi\n13:02\n"), row("文件传输助手\nold\n13:03\n"), composer],
    },
  });
  const win = findWeChatWindow(s);
  assert.strictEqual(win.pid, 44964, "only the WeChat client binary may be picked");
  assert.strictEqual(win.candidates, 1, "the harness window was filtered out, not merely out-scored");
  assert.strictEqual(win.titleCandidates, 2, "and the report still says how many titles matched");
  console.log("ok   a chat-like window of another binary never shadows the client");
}

function test_the_binary_filter_holds_even_when_the_client_has_no_structural_match() {
  const s = session({
    windows: [HARNESS, CLIENT],
    snapshots: { 30: [row("清理微信更新升级包\nhi\n13:00\n"), row("另一个会话\nold\n13:01\n"), composer], 40: [] },
  });
  const win = findWeChatWindow(s);
  assert.strictEqual(win.pid, 44964, "the client is still the only candidate when it looks empty");
  assert.strictEqual(win.matchedBy, "largest-window", "and the guess is labelled as a guess");
  console.log("ok   the binary filter does not depend on the client scoring");
}
