// "Click a message in WeChat" - the capability, separated from any one caller.
//
// Why it is not just `session.call("click", {element_token})`: WeChat's chat surface is
// largely self-drawn. A message bubble exposes a bare `ListItem` with `invoke` / `select`
// and nothing that means "play" or "open", and a foreground pixel click from this process
// is refused (`foreground_unavailable`) because the desktop's foreground belongs to the
// browser showing the agent's own UI - raising WeChat with the driver's `bring_to_front`
// is a silent no-op under Windows' foreground lock. Measured 2026-10-10; the working
// sequence, and the pixel-coordinate trap that made three earlier attempts land on
// another application, are documented in `window-action.ps1` and in
// `.agents/notes/implemented/feature/2026-10-10-wechat-message-click-tool.md`.
//
// So the ladder is:
//
//   1. find the message in the accessibility tree (by label prefix - the same tree the
//      reader uses) and take its ABSOLUTE SCREEN centre from `frame`;
//   2. try the driver's own background click (UIA invoke; free, no focus change);
//   3. try the driver's foreground pixel click;
//   4. if the driver refuses for lack of foreground, run `window-action.ps1`, which raises
//      WeChat with the AttachThreadInput sequence and injects the click in the same
//      process, then reports whether the raise actually landed.
//
// It never claims the click took effect: the driver reports delivery, not effect, and a
// video bubble ignores input that "was delivered". The caller decides what "worked"
// means (for a video: the mp4 appears on disk).

const { execFileSync } = require("node:child_process");
const path = require("node:path");

const ACTION_SCRIPT = path.join(__dirname, "window-action.ps1");

/**
 * Run the PowerShell helper and parse its single JSON reply. Stubbable for tests.
 *
 * The request goes in over STDIN, not `-InputJson`: passing JSON through `-File`
 * argument binding mangles it on this machine (measured: `Invalid JSON primitive:
 * wheel`), and stdin is the path that was verified working.
 */
function defaultRunWindowAction(request, { execFileSyncImpl = execFileSync } = {}) {
  try {
    const out = execFileSyncImpl(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ACTION_SCRIPT],
      { input: JSON.stringify(request), encoding: "utf8", windowsHide: true, timeout: 60_000 },
    );
    const line = String(out || "").trim().split("\n").pop();
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" ? parsed : { ok: false, error: "empty helper reply" };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

/**
 * The window rectangle in a single shape.
 *
 * The driver reports `{x, y, width, height}`; the PowerShell helper reports
 * `{left, top, right, bottom}`. Both have to produce the same absolute screen point, and
 * conflating them is how a click ends up tens of pixels off, so the conversion lives in
 * exactly one place.
 */
function normalizeBounds(bounds = {}) {
  if (bounds == null) return { left: 0, top: 0 };
  if (Number.isFinite(Number(bounds.left)) || Number.isFinite(Number(bounds.top))) {
    return { left: Number(bounds.left) || 0, top: Number(bounds.top) || 0 };
  }
  return { left: Number(bounds.x) || 0, top: Number(bounds.y) || 0 };
}

/**
 * The screen point to click for a tree element.
 *
 * Two facts, both measured on the live client (2026-10-10), decide the arithmetic here.
 *
 * 1. **The frame IS absolute screen pixels.** Proven against UIA's `BoundingRectangle` with
 *    the window at (410,75): the chat row `文件传输助手` is (485,411) in both, and the video
 *    bubble is (785,237) in both. Adding the window origin (as the first version did) aimed
 *    every click ~400px right and ~75px down - at another application entirely.
 *
 * 2. **A media ListItem spans the WHOLE message row, and the bubble is drawn at one end of
 *    it.** The row is 723px wide here, so its centre is empty chat background. Clicking the
 *    centre of a phone-sent video's row (`视频 下载0:28` at 1147,524) three times changed
 *    nothing; clicking 120px in from the row's LEFT edge (905,524) downloaded the file
 *    immediately. Incoming bubbles sit on the left, outgoing on the right, and the caller
 *    knows which - so `align` is part of the click, not a detail of the geometry.
 *
 * @param {object} el  a tree element with `{frame:{x,y,w,h}}`
 * @param {{align?: "left"|"right"|"center", inset?: number}} [options]
 */
function screenPointOf(el, options = {}) {
  const frame = el?.frame || {};
  const x = Number(frame.x);
  const y = Number(frame.y);
  const w = Number(frame.w);
  const h = Number(frame.h);
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  const inset = Number.isFinite(options.inset) ? Number(options.inset) : 120;
  const align = options.align || "center";
  let clickX = x + w / 2;
  if (align === "left") {
    clickX = x + Math.min(inset, w / 2);
  } else if (align === "right") {
    clickX = x + w - Math.min(inset, w / 2);
  }
  return { x: Math.round(clickX), y: Math.round(y + h / 2) };
}

/** Does this element look like the message we want? The bubble IS a ListItem. */
function matchMessage(elements, wanted) {
  const list = Array.isArray(elements) ? elements : [];
  const bubbles = list.filter((el) => el?.role === "ListItem");
  if (!wanted) return null;
  if (typeof wanted === "function") {
    return bubbles.find((el) => wanted(String(el.label || ""), el)) || null;
  }
  if (wanted instanceof RegExp) return bubbles.find((el) => wanted.test(String(el.label || ""))) || null;
  const text = String(wanted);
  return bubbles.find((el) => String(el.label || "").startsWith(text)) || null;
}

/**
 * Is this element's centre actually inside the window?
 *
 * A message scrolled half out of the list still appears in the tree, with a frame whose
 * vertical centre is off-screen (measured 2026-10-10: a video bubble at `y = -81` was
 * "found" and clicked at `y = 86`, which is the chat header). Clicking there is worse than
 * not clicking: it sends a real click somewhere harmless-looking and reports success.
 */
function isFullyInView(element, bounds = {}) {
  const frame = element?.frame || {};
  const height = Number(bounds?.height ?? bounds?.bottom ?? 0);
  const y = Number(frame.y);
  const h = Number(frame.h);
  if (![y, h].every(Number.isFinite) || h <= 0) return false;
  if (!height) return y >= 0;
  return y >= 0 && y + h <= height;
}

/**
 * Find a message bubble, scrolling the list when it is not where it should be.
 *
 * Two situations, both measured on 2026-10-10, and they need different moves:
 *
 *   * the bubble IS in the tree but its centre is outside the window (a video bubble at
 *     `y = -81`); scrolling one page in the direction it hangs off brings it back;
 *   * the bubble is NOT in the tree at all (a card from yesterday, while the list sits at
 *     the newest message). Nothing says which way it is, so the search scrolls UP first:
 *     the newest message is at the bottom, so anything the reader still calls incomplete is
 *     behind that point. Measured: the wheel really does move this canvas list (a
 *     10-tick burst changed the window screenshot hash and brought the older bubble from
 *     `y = -81` to `y = 543`).
 *
 * The search is bounded (`maxSteps`) and re-reads after every scroll: an element
 * remembered from before a scroll is an element at the wrong coordinates.
 *
 * @returns {{element: object|null, steps: number, snapshot: object, error?: string}}
 */
function findBubbleByScrolling(session, target, wanted, options = {}) {
  const runWindowAction = options.runWindowAction || defaultRunWindowAction;
  const maxSteps = Number.isFinite(options.maxSteps) ? Number(options.maxSteps) : 6;
  const read = () => {
    const state = session.call("get_window_state", { ...target, max_elements: 400, include_screenshot: false });
    return state?.payload ?? state;
  };
  let snapshot = options.snapshot || read();
  let element = matchMessage(snapshot?.elements, wanted);
  let steps = 0;
  const wheel = (clicks) => {
    const bounds = snapshot?.window_bounds || {};
    const point = {
      x: Math.round(Number(bounds.x ?? 0) + Number(bounds.width ?? 0) / 2),
      y: Math.round(Number(bounds.y ?? 0) + Number(bounds.height ?? 0) / 2),
    };
    const scroll = runWindowAction({ action: { type: "wheel", points: [point], clicks, repeat: 25 } });
    steps += 1;
    if (!scroll?.ok) {
      return false;
    }
    snapshot = read();
    element = matchMessage(snapshot?.elements, wanted);
    return true;
  };

  // Not in the tree at all: the chat is scrolled back, and what we want is almost always
  // the NEWEST thing (an expandable message is what just arrived). So scroll to the BOTTOM
  // first - WeChat does not follow new messages while the window is in the background, so a
  // fresh video sits BELOW the viewport - and only then search upwards.
  //
  // This direction was wrong in the first version (it scrolled UP when the element was
  // absent), and the cost was measurable: with a phone-sent 0:28 video sitting below the
  // viewport, three consecutive production attempts clicked OLD bubbles instead, and the
  // video the operator was waiting for stayed unprocessed.
  if (!element && !wheel(-3)) {
    return { element: null, steps, snapshot, error: "the scroll to the bottom failed" };
  }
  for (let step = 0; step <= maxSteps; step += 1) {
    if (element && isFullyInView(element, snapshot?.window_bounds)) {
      return { element, steps, snapshot };
    }
    if (step === maxSteps) {
      break;
    }
    // Found-but-off-screen: scroll toward the side it hangs off. Still not found: UP, which
    // is now a real search direction rather than the first guess.
    const clicks = element ? (Number(element.frame?.y) < 0 ? 3 : -3) : 3;
    if (!wheel(clicks)) {
      return { element, steps, snapshot, error: "scroll failed" };
    }
  }
  return { element, steps, snapshot };
}

/**
 * Is this bubble drawn by WeChat itself rather than by a real control?
 *
 * WeChat's client is a mix: chat rows and buttons are real UIA controls, while media
 * bubbles are canvas. The tell that matters here is behavioural, not aesthetic: a media
 * bubble is a `ListItem` whose only actions are the container's (`invoke`/`select`) and
 * whose click is accepted and IGNORED through the accessibility channel. Media labels are
 * the reliable signal; anything else is treated as invokable and gets the cheap rung first.
 */
function isSelfDrawnBubble(element) {
  return /^(视频|图片|语音|动画表情|\[视频\]|\[图片\]|\[语音\])/.test(String(element?.label || ""));
}

/**
 * Is this tree element one of the chat's video bubbles?
 *
 * Not `startsWith("视频")`: a TEXT message that happens to begin with the word 视频
 * ("视频我从缓存里翻到了…") matched that and got clicked instead of the bubble it was
 * standing next to - a real click on the wrong thing, measured 2026-10-10. A video bubble's
 * label is `视频 m:ss`, with the download marker `视频 下载m:ss` while the body is absent.
 */
function isVideoBubble(label) {
  return /^视频\s*(下载)?\s*\d+:\d+/.test(String(label || ""));
}

/**
 * Find the message bubble the READER meant, using the time marker as the anchor.
 *
 * Why not "the first video bubble": every video bubble's label is just `视频 m:ss`, so a
 * chat with two videos gives two identical-looking candidates and the first was clicked
 * - measured 2026-10-10, three production attempts in a row clicked OLD videos while the
 * new one the operator was waiting for stayed unprocessed ("定位不准确").
 *
 * What the list does give, reliably, is the time marker WeChat prints above each group of
 * messages (`14:30` today, `昨天 14:50` or a weekday for older ones), and it is in the tree
 * as its own ListItem. So: find the marker for THIS message's time, take the first matching
 * bubble AFTER it, and stop at the next marker (a message cannot belong to the next group).
 *
 * @param {object[]} elements  the driver snapshot's elements, in tree order
 * @param {{timestamp?: number, kind?: string, cardTitle?: string}} wanted
 * @param {{isVideo?: Function, cardTitle?: string}} [options]
 * @returns {object|null}
 */
function findMessageByTime(elements, wanted, options = {}) {
  const items = (Array.isArray(elements) ? elements : []).filter((el) => el?.role === "ListItem");
  const stamp = Number(wanted?.timestamp || 0);
  if (!stamp) {
    return null;
  }
  const when = new Date(stamp * 1000);
  const hhmm = `${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`;
  const isVideo = options.isVideo || isVideoBubble;
  const isTarget = (label) => {
    if (normalizeKind(wanted?.kind) === "video") {
      return isVideo(label);
    }
    const title = String(wanted?.cardTitle || options.cardTitle || "");
    if (title && label.includes(title)) {
      return true;
    }
    return /聊天记录/.test(label);
  };
  let seenMarker = false;
  for (const el of items) {
    const label = String(labelOf(el)).replace(/\s+/g, " ").trim();
    const marker = extractTimeMarker(label);
    if (marker !== null) {
      if (seenMarker) {
        // Past the target group: the bubble was not in it.
        return null;
      }
      seenMarker = marker === hhmm;
      continue;
    }
    if (seenMarker && isTarget(label)) {
      return el;
    }
  }
  return null;
}

/**
 * The `HH:MM` a time-marker ListItem stands for, or null when the label is not a marker.
 *
 * Exactness matters: a first version treated any short label containing `d:dd` as a marker,
 * which made `视频 0:30` (the bubble it was looking at) look like the 0:30 time marker.
 * WeChat's markers are `14:30` today, `昨天 14:50`, or a weekday name - nothing else.
 */
function extractTimeMarker(label) {
  const text = String(label || "").trim();
  const match = /(?:^|\s)(\d{1,2}):(\d{2})$/.exec(text);
  if (!match) {
    return null;
  }
  if (text.length > 3 && !/^(\d{1,2}):(\d{2})$/.test(text) && !/^(昨天|星期[一二三四五六日天])\s/.test(text)) {
    return null;
  }
  return `${String(match[1]).padStart(2, "0")}:${match[2]}`;
}

function normalizeKind(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function labelOf(el) {
  return el?.label || el?.name || "";
}

/**
 * Click one message in the open WeChat conversation.
 *
 * @param {object} session   a `CuaSession`
 * @param {object} target    `{pid, window_id}`
 * @param {string|RegExp} wanted  message label (a video bubble's label is `视频 0:04`)
 * @param {object} [options]
 * @param {object} [options.snapshot]  reuse an existing snapshot instead of reading again
 * @param {Function} [options.runWindowAction]  the PowerShell seam (tests inject it)
 * @param {string} [options.captureId]  the driver's capture id, required for a driver pixel
 *   click; without it the pixel rungs are skipped and the helper is used directly
 * @param {object} [options.bounds]  the window rectangle in the driver's own shape, used to
 *   convert the absolute screen point back into the capture's window-local pixels
 * @returns {{clicked: boolean, route: string, element?: object, point?: object, helper?: object, error?: string}}
 */
function clickMessage(session, target, wanted, options = {}) {
  const runWindowAction = options.runWindowAction || defaultRunWindowAction;
  const snapshot = options.snapshot || session.snapshot(target);
  // Three ways in, and the caller says which:
  //   * `options.element` - an element the caller already resolved (any role; the login
  //     screen's 进入微信 button is a Button, not a ListItem, and matching by label alone
  //     would never find it);
  //   * `wanted` as an element - the same thing, for callers that pass it positionally;
  //   * `wanted` as a label / regex / predicate - matched against ListItems, which is what
  //     a message bubble is.
  const askedForElement = wanted && typeof wanted === "object" && !(wanted instanceof RegExp)
    && wanted.role === "ListItem";
  const element = options.element
    || (askedForElement ? wanted : matchMessage(snapshot?.elements, wanted));
  if (!element) {
    return { clicked: false, route: "not-found", error: `no message matching ${String(wanted)} is in view` };
  }
  const point = screenPointOf(element, { align: options.align, inset: options.inset });
  // Everything past the driver's own UIA invoke needs a screen point, and guessing one is
  // how a click lands on another application. Check it once, up front.
  if (!point) {
    return {
      clicked: false,
      route: "no-point",
      element,
      error: "the element has no usable frame, so a pixel click cannot be aimed",
    };
  }
  const args = { ...target, element_token: element.element_token };
  const selfDrawn = isSelfDrawnBubble(element);

  // Rung 2: the driver's own background click (UIA invoke). Free, no focus change, and the
  // documented mandatory first attempt - but ONLY for elements that expose an invokable
  // action. On a self-drawn bubble the driver reports `effect: unverifiable` and WeChat
  // does nothing, which is worse than a refusal: measured 2026-10-10, the acceptance run
  // "succeeded" here (`route=driver-background`) and no video was ever downloaded. So a
  // self-drawn bubble skips this rung entirely.
  if (!selfDrawn) {
    const background = session.call("click", { ...args, delivery_mode: "background" });
    if (!background?.__failed && background?.effect !== "refused") {
      return { clicked: true, route: "driver-background", element, point, outcome: outcomeOf(background) };
    }
  }

  // Rung 3: the driver's own pixel click, which is the CUA input path for a canvas. The
  // driver wants WINDOW-LOCAL pixels of the capture it returned, and our point is already
  // absolute screen pixels, so the window origin comes back off here. Only attempted when
  // the caller passed the capture id - without it the driver cannot anchor the coordinate
  // and the helper is the honest next rung.
  let foreground = null;
  if (options.captureId) {
    const origin = normalizeBounds(options.bounds);
    foreground = session.call("click", {
      ...args,
      x: point.x - origin.left,
      y: point.y - origin.top,
      capture_id: options.captureId,
      delivery_mode: "foreground",
    });
    const verified = !foreground?.__failed
      && (foreground?.verified === true || foreground?.effect === "verified");
    if (verified) {
      return { clicked: true, route: "driver-foreground", element, point, outcome: outcomeOf(foreground) };
    }
  }

  // Rung 4: raise + inject in one process. This is the rung that actually reaches a
  // self-drawn bubble on this desktop, and the only one that reports `raised`.
  const helper = runWindowAction({
    action: { type: "click", points: [point] },
    windowPid: target?.pid,
  });
  if (helper?.ok && helper.raised) {
    return {
      clicked: true,
      route: foreground === null ? "helper-raise-click"
        : (foreground?.__failed ? "helper-raise-click" : "helper-after-unverifiable"),
      element,
      point,
      helper,
      outcome: outcomeOf(foreground),
    };
  }
  return {
    clicked: false,
    route: helper?.ok ? "foreground-unavailable" : "helper-failed",
    element,
    point,
    helper,
    error: helper?.error || (helper?.ok === false
      ? "the raise-and-inject helper did not run"
      : "WeChat did not become the foreground window, so no click was sent"),
    outcome: outcomeOf(foreground),
  };
}

/** A compact view of a driver response, without pretending delivery means effect. */
function outcomeOf(res) {
  if (!res) return { failed: true, reason: "no response" };
  if (res.__failed) {
    return {
      failed: true,
      reason: res.payload?.refusal?.code || "driver-error",
      detail: res.payload?.refusal?.message || (typeof res.payload === "string" ? res.payload.slice(0, 200) : ""),
    };
  }
  return {
    failed: false,
    route: res.route || "",
    mode: res.delivery?.mode || "",
    effect: res.effect || "",
    refused: res.refusal?.code || "",
  };
}

module.exports = {
  clickMessage,
  matchMessage,
  isSelfDrawnBubble,
  isVideoBubble,
  findMessageByTime,
  isFullyInView,
  findBubbleByScrolling,
  screenPointOf,
  normalizeBounds,
  defaultRunWindowAction,
  ACTION_SCRIPT,
};