#!/usr/bin/env node
/**
 * Offline tests for "click a message in WeChat".
 *
 * The behaviour worth pinning down is not "does it call the driver" but which rung of the
 * ladder it uses and whether it tells the truth about the outcome. Measured 2026-10-10 on
 * the real desktop:
 *
 *   * the driver's own `bring_to_front` reports success while the foreground does not move
 *     (the agent's browser owns it), so a plain foreground click is refused with
 *     `foreground_unavailable` - the ladder has to survive that refusal;
 *   * the coordinates that work are ABSOLUTE screen pixels from the UIA tree, so the
 *     driver's `{x, y, width, height}` window rect and the helper's
 *     `{left, top, right, bottom}` must produce the same point;
 *   * a wrong coordinate system does not error, it silently clicks another application -
 *     which is why the conversion is tested rather than trusted.
 *
 * The driver and the PowerShell helper are both injected, so this suite never touches the
 * real WeChat client.
 *
 * Run: node --test test/wechat-cua-message-click.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const {
  clickMessage,
  matchMessage,
  isSelfDrawnBubble,
  isVideoBubble,
  isFullyInView,
  findBubbleByScrolling,
  findMessageByTime,
  screenPointOf,
  normalizeBounds,
} = require(path.join(__dirname, "..", "src", "integrations", "wechat-cua", "message-click"));

const TARGET = { pid: 4242, window_id: 999 };
const BOUNDS = { x: 409, y: 140, width: 1106, height: 801 };
const VIDEO = { role: "ListItem", label: "视频 0:04", frame: { x: 785, y: 357, w: 723, h: 333 }, element_token: "tok-video" };
const TEXT = { role: "ListItem", label: "怎么了", frame: { x: 785, y: 200, w: 300, h: 68 }, element_token: "tok-text" };
const COMPOSER = { role: "Edit", label: "柳毓琳", frame: { x: 790, y: 860, w: 700, h: 40 }, element_token: "tok-box" };

/** A scripted session: each entry answers one call, in order. */
function fakeSession(script, { snapshotElements = [VIDEO, TEXT, COMPOSER] } = {}) {
  const calls = [];
  return {
    calls,
    snapshot: () => ({ elements: snapshotElements, element_count: snapshotElements.length }),
    call(tool, args) {
      calls.push({ tool, args });
      const next = script.shift();
      if (!next) throw new Error(`unexpected call: ${tool}`);
      assert.equal(tool, next.tool);
      return next.reply;
    },
  };
}

const refusal = (code) => ({ __failed: true, payload: { refusal: { code, message: `${code} happened` } } });
const accepted = (extra = {}) => ({ route: "global_input", delivery: { mode: "foreground" }, effect: "unverifiable", ...extra });

test("the message area's elements, not the composer, decide the target", () => {
  assert.equal(matchMessage([COMPOSER, TEXT], "怎么了")?.element_token, "tok-text");
  assert.equal(matchMessage([VIDEO], /视频/)?.element_token, "tok-video");
  assert.equal(matchMessage([TEXT], "视频"), null, "a label mismatch must not fall back to another message");
});

test("the driver's frame coordinates are used as-is, without adding the window origin", () => {
  // Proven against the live client on 2026-10-10 with the window at (410,75): the driver's
  // frame and UIA's BoundingRectangle are the SAME numbers for the same element
  // (文件传输助手 row: 485,411; video bubble: 785,237). The first version of this tool added
  // the origin, aimed every click ~400px to the right, and WeChat ignored it.
  assert.deepEqual(screenPointOf(VIDEO), { x: 1147, y: 524 });
  // The helper's rectangle is still parsed for the driver pixel rung's local conversion.
  assert.equal(normalizeBounds({ left: 409, top: 140 }).left, 409);
  assert.equal(normalizeBounds({ x: 409, y: 140 }).top, 140);
  assert.equal(normalizeBounds(undefined).left, 0);
});

test("a media bubble is clicked at its END of the row, not the row's centre", () => {
  // Measured 2026-10-10: a video ListItem spans the whole 723px row while the bubble is
  // drawn at one end, so the centre (1147) is empty background - three clicks there changed
  // nothing, and 120px in from the left edge (905) downloaded the file immediately.
  assert.deepEqual(screenPointOf(VIDEO, { align: "left" }), { x: 905, y: 524 });
  assert.deepEqual(screenPointOf(VIDEO, { align: "right" }), { x: 1388, y: 524 });
  assert.deepEqual(screenPointOf(VIDEO, { align: "left", inset: 200 }), { x: 985, y: 524 });
  // A narrow row cannot push the point outside itself.
  const narrow = { frame: { x: 100, y: 100, w: 100, h: 40 } };
  assert.deepEqual(screenPointOf(narrow, { align: "left" }), { x: 150, y: 120 });
});

test("an element with no usable frame is reported, not clicked blind", () => {
  const session = fakeSession([]);
  const out = clickMessage(session, TARGET, "视频", {
    snapshot: { elements: [{ ...VIDEO, frame: undefined }] },
    bounds: BOUNDS,
    captureId: "cap-1",
    runWindowAction: () => ({ ok: true, raised: true }),
  });
  assert.equal(out.clicked, false);
  assert.equal(out.route, "no-point");
  assert.equal(session.calls.length, 0, "no driver call may be made once the aim is impossible");
});

test("a media bubble never stops at the driver's background click", () => {
  // Measured 2026-10-10: the background click on a video bubble is ACCEPTED
  // (`route=driver-background`, `effect=unverifiable`) and WeChat does nothing with it -
  // the acceptance run reported success and no video was ever downloaded. So a media
  // bubble must go to the pixel path, where a refusal is explicit.
  assert.equal(isSelfDrawnBubble(VIDEO), true);
  assert.equal(isSelfDrawnBubble({ role: "ListItem", label: "图片" }), true);
  assert.equal(isSelfDrawnBubble({ role: "ListItem", label: "怎么了" }), false);
  assert.deepEqual(
    fakeSessionCalls("视频"),
    ["click:foreground"],
    "a video bubble skips the background rung",
  );
  assert.deepEqual(
    fakeSessionCalls("怎么了").slice(0, 1),
    ["click:background"],
    "an ordinary bubble still gets the cheap rung first",
  );
});

/** Which click modes a click on `label` asks for, in order. */
function fakeSessionCalls(label) {
  const modes = [];
  const element = label === "视频"
    ? VIDEO
    : { role: "ListItem", label, frame: { x: 785, y: 200, w: 300, h: 68 }, element_token: "tok-text" };
  const session = {
    snapshot: () => ({ elements: [element] }),
    call(tool, args) {
      modes.push(`${tool}:${args.delivery_mode}`);
      return args.delivery_mode === "background"
        ? accepted({ route: "uia_invoke" })
        : refusal("foreground_unavailable");
    },
  };
  clickMessage(session, TARGET, element, {
    snapshot: { elements: [element] },
    bounds: BOUNDS,
    captureId: "cap-1",
    runWindowAction: () => ({ ok: true, raised: true }),
  });
  return modes;
}

test("a driver background click is enough for an ordinary message", () => {
  const session = fakeSession([{ tool: "click", reply: accepted({ route: "uia_invoke", delivery: { mode: "background" } }) }]);
  const out = clickMessage(session, TARGET, "怎么了", { snapshot: { elements: [TEXT] }, bounds: BOUNDS, captureId: "cap-1" });
  assert.equal(out.clicked, true);
  assert.equal(out.route, "driver-background");
  assert.equal(session.calls.length, 1, "no escalation after a background click the driver accepted");
});

test("a refused foreground click escalates to the raise-and-inject helper", () => {
  const session = fakeSession([
    { tool: "click", reply: refusal("foreground_unavailable") },
  ]);
  let helperRequest = null;
  const out = clickMessage(session, TARGET, "视频", {
    snapshot: { elements: [VIDEO] },
    bounds: BOUNDS,
    captureId: "cap-1",
    runWindowAction: (request) => {
      helperRequest = request;
      return { ok: true, raised: true, window: { left: 409, top: 140 } };
    },
  });
  assert.equal(out.clicked, true);
  assert.equal(out.route, "helper-raise-click");
  assert.deepEqual(helperRequest.action.points, [{ x: 1147, y: 524 }],
    "the helper gets the driver's own absolute screen pixels - no window-origin arithmetic");
});

test("the helper is not allowed to claim success when it never got the foreground", () => {
  const session = fakeSession([
    { tool: "click", reply: refusal("foreground_unavailable") },
  ]);
  const out = clickMessage(session, TARGET, "视频", {
    snapshot: { elements: [VIDEO] },
    bounds: BOUNDS,
    captureId: "cap-1",
    runWindowAction: () => ({ ok: true, raised: false, foregroundAfter: { process: "chrome" } }),
  });
  assert.equal(out.clicked, false);
  assert.equal(out.route, "foreground-unavailable");
  assert.match(out.error, /did not become the foreground/);
});

test("an unverifiable driver click is not success - it escalates like a refusal", () => {
  // Measured 2026-10-10: the same acceptance run that reported
  // `clicked=true route=driver-foreground` downloaded nothing. `effect: unverifiable`
  // means "input delivered", never "WeChat reacted", so it must not stop the ladder.
  const session = fakeSession([
    { tool: "click", reply: accepted({ effect: "unverifiable" }) },
  ]);
  let helperCalled = false;
  const out = clickMessage(session, TARGET, "视频", {
    snapshot: { elements: [VIDEO] },
    bounds: BOUNDS,
    captureId: "cap-1",
    runWindowAction: () => {
      helperCalled = true;
      return { ok: true, raised: true };
    },
  });
  assert.equal(helperCalled, true, "the helper is the rung that can prove the click reached the client");
  assert.equal(out.clicked, true);
  assert.equal(out.route, "helper-after-unverifiable");
  assert.equal(out.outcome.effect, "unverifiable", "the driver's own verdict is preserved");
});

test("a verified driver click is accepted without the helper", () => {
  const session = fakeSession([
    { tool: "click", reply: accepted({ effect: "verified", verified: true }) },
  ]);
  let helperCalled = false;
  const out = clickMessage(session, TARGET, "视频", {
    snapshot: { elements: [VIDEO] },
    bounds: BOUNDS,
    captureId: "cap-1",
    runWindowAction: () => {
      helperCalled = true;
      return { ok: true, raised: true };
    },
  });
  assert.equal(out.clicked, true);
  assert.equal(out.route, "driver-foreground");
  assert.equal(helperCalled, false);
});

test("a bubble whose centre is outside the window is not clickable", () => {
  // Measured 2026-10-10: a video bubble at y=-81 was "found" and clicked at y=86, which is
  // the chat header. isFullyInView() is what stops that being reported as a success.
  assert.equal(isFullyInView({ frame: { y: -81, h: 333 } }, { height: 866 }), false);
  assert.equal(isFullyInView({ frame: { y: 800, h: 333 } }, { height: 866 }), false);
  assert.equal(isFullyInView({ frame: { y: 492, h: 198 } }, { height: 866 }), true);
  assert.equal(isFullyInView({ frame: undefined }, { height: 866 }), false);
});

test("an off-screen bubble is scrolled into view before it is clicked", () => {
  const offscreen = { ...VIDEO, frame: { x: 785, y: -81, w: 723, h: 333 } };
  const onscreen = { ...VIDEO, frame: { x: 785, y: 237, w: 723, h: 333 } };
  const snapshots = [
    { elements: [offscreen], window_bounds: { x: 409, y: 75, width: 1106, height: 866 } },
    { elements: [onscreen], window_bounds: { x: 409, y: 75, width: 1106, height: 866 } },
  ];
  const session = { call: () => snapshots.shift(), snapshot: () => snapshots[0] };
  const scrolls = [];
  const moved = findBubbleByScrolling(session, TARGET, (text) => /^视频/.test(text), {
    snapshot: snapshots.shift(),
    runWindowAction: (request) => {
      scrolls.push(request.action);
      return { ok: true, raised: true };
    },
  });
  assert.equal(moved.steps, 1);
  assert.equal(moved.element.frame.y, 237, "the bubble is re-read after the wheel, not remembered");
  assert.equal(scrolls[0].type, "wheel");
  assert.ok(scrolls[0].clicks > 0, "a bubble ABOVE the viewport is scrolled up (positive delta)");
});

test("scrolling gives up instead of clicking blind when the bubble never appears", () => {
  const offscreen = { ...VIDEO, frame: { x: 785, y: -81, w: 723, h: 333 } };
  const session = {
    call: () => ({ elements: [offscreen], window_bounds: { x: 409, y: 75, width: 1106, height: 866 } }),
    snapshot: () => ({ elements: [offscreen] }),
  };
  let scrolls = 0;
  const moved = findBubbleByScrolling(session, TARGET, (text) => /^视频/.test(text), {
    snapshot: { elements: [offscreen], window_bounds: { x: 409, y: 75, width: 1106, height: 866 } },
    maxSteps: 3,
    runWindowAction: () => {
      scrolls += 1;
      return { ok: true, raised: true };
    },
  });
  assert.ok(scrolls >= 3 && scrolls <= 4, `bounded scrolling (${scrolls} wheels)`);
  assert.equal(isFullyInView(moved.element, { height: 866 }), false);
});

test("a video is located by its time marker, not as the first video bubble", () => {
  // Measured 2026-10-10: with a phone-sent 0:28 video below the viewport, three production
  // attempts in a row clicked OLD video bubbles instead - every bubble is labelled
  // `视频 m:ss`, so "the first match" is whichever one happens to be on top.
  const list = [
    item("14:13", 100), item("视频 0:30", 150), item("处理中", 260),
    item("14:30", 330), item("视频 下载0:28", 380), item("处理中", 600),
    item("视频 下载0:16", 700),
  ];
  const at = (h, m) => Math.floor(new Date(`2026-10-10T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00+08:00`).getTime() / 1000);
  assert.equal(findMessageByTime(list, { timestamp: at(14, 30), kind: "video" }, { isVideo: isVideoBubble })?.label,
    "视频 下载0:28");
  assert.equal(findMessageByTime(list, { timestamp: at(14, 13), kind: "video" }, { isVideo: isVideoBubble })?.label,
    "视频 0:30");
  assert.equal(findMessageByTime(list, { timestamp: at(15, 0), kind: "video" }, { isVideo: isVideoBubble }), null,
    "a timestamp with no marker in view locates nothing rather than something");
});

test("a card is located by its own time marker and title", () => {
  const list = [item("14:30", 330), item("聊天记录成品率啊的聊天记录", 380)];
  const at = Math.floor(new Date("2026-10-10T14:30:00+08:00").getTime() / 1000);
  const found = findMessageByTime(list, { timestamp: at, kind: "link", cardTitle: "成品率啊的聊天记录" },
    { isVideo: isVideoBubble });
  assert.match(String(found?.label), /成品率啊的聊天记录/);
});

function item(label, y) {
  return { role: "ListItem", label, frame: { x: 785, y, w: 723, h: 60 }, element_token: `t${y}` };
}
