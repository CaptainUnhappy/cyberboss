// target-denylist.js - "the objects this bot must never operate".
//
// 2026-10-16: this desktop runs TWO WeChat clients at once (Ally = wxid_ty69l7hjiqt012 and
// Azzy = wxid_s3178hwvzsl922, the same `Weixin.exe` binary). The CUA writer operates a
// *window*, and a window record carries no account - so with two instances the driver
// silently drove whichever one the picker chose. The evidence is in
// `~/.cyberboss/cyberboss-watchdog-canary.json` (urgentAttempts): the canary receipt failed
// with `no conversation row matching "Ally" in the chat list` / `could not open "Ally"
// (foreground click refused ...)` - i.e. the driver was sitting in the client whose chat list
// has no "Ally" row, which is the Azzy instance. Mode names are not the point; "CUA operated
// Azzy's account" is exactly that observation.
//
// So "which objects may not be operated" is configuration, not a note to remember:
//   * an entry may be a wxid or the display label the peer is addressed by; both are compared
//     case-insensitively, because the two halves of this deployment use different spellings
//     (`wxid_s3178...` in the bridge config, `Azzy` in the CUA label map);
//   * refusal happens where "who to operate" is decided: the DB inbox scope, the CUA peer
//     allow-list, the canary target, and every outbound send (the single gate in
//     `sendTextChunks`, under which CUA, the bridge, the legacy UIA path and the official API
//     all sit);
//   * a hit is a HARD failure (`WECHAT_TARGET_DENIED`): no fallback, no re-addressing, no
//     "send it to someone else instead" - the same trade this repo already made for
//     "rather late/never than to the wrong peer".

/** Case/space-insensitive form used for every comparison. */
function normalizeTarget(value) {
  return String(value === undefined || value === null ? "" : value).trim().toLowerCase();
}

/**
 * Build one deduplicated list from any mix of comma strings and arrays.
 * Empty entries are dropped, never treated as "everything".
 */
function parseTargetDenylist(...values) {
  const list = [];
  for (const value of values) {
    const items = Array.isArray(value) ? value : String(value === undefined || value === null ? "" : value).split(",");
    for (const item of items) {
      const token = normalizeTarget(item);
      if (token && !list.includes(token)) {
        list.push(token);
      }
    }
  }
  return list;
}

/**
 * Which denylist entry this target hits, or "". `target` may be a single value or the
 * whole set of fields a caller could address it by (wxid, talker, contact, chat label):
 * a hit on any of them is a hit, because they all name the same object.
 */
function matchDeniedTarget(target, denylist) {
  const list = Array.isArray(denylist) ? denylist : [];
  if (!list.length) {
    return "";
  }
  const candidates = (Array.isArray(target) ? target : [target]).map(normalizeTarget).filter(Boolean);
  for (const candidate of candidates) {
    const hit = list.find((entry) => normalizeTarget(entry) === candidate);
    if (hit) {
      return hit;
    }
  }
  return "";
}

/**
 * Split a configured scope into what stays and what the denylist removes.
 * Dropping is reported, never silent: the caller logs `dropped`, so a scope that shrank
 * because of the denylist is visible at boot instead of showing up as "why is nobody
 * answering that chat".
 */
function filterDeniedTargets(targets, denylist) {
  const kept = [];
  const dropped = [];
  for (const target of Array.isArray(targets) ? targets : []) {
    const hit = matchDeniedTarget(target, denylist);
    if (hit) {
      dropped.push({ target: String(target), matched: hit });
    } else {
      kept.push(target);
    }
  }
  return { kept, dropped };
}

/**
 * Refuse to operate a denied target. Throws a tagged, certain failure so the delivery
 * layers record it instead of retrying it - retrying cannot turn a denied target into an
 * allowed one.
 */
function assertTargetAllowed({ target, denylist, what = "send" } = {}) {
  const hit = matchDeniedTarget(target, denylist);
  if (!hit) {
    return;
  }
  const error = new Error(
    `refusing to ${what} a denied target ${JSON.stringify(hit)}; `
    + "it is listed in CYBERBOSS_WECHAT_DENY_TARGETS (or the bridge deny list) and is not an "
    + "object this bot may operate",
  );
  error.code = "WECHAT_TARGET_DENIED";
  error.deniedTarget = hit;
  // A denied target is a decision, not a transient fault: nothing at this point has been
  // typed or written anywhere, and no retry can change the answer.
  error.deliveryUncertain = false;
  throw error;
}

/**
 * The canary talks to exactly one chat, and a denied one must stop the boot rather than
 * leave a probe aimed at an account the operator removed from the service.
 */
function assertCanaryTargetAllowed({ canaryChat, denylist } = {}) {
  const hit = matchDeniedTarget(canaryChat, denylist);
  if (!hit) {
    return true;
  }
  const error = new Error(
    `CYBERBOSS_WEFLOW_CANARY_CHAT is a denied target ${JSON.stringify(hit)}; `
    + "point the canary at a chat this bot is allowed to operate",
  );
  error.code = "CANARY_TALKER_DENIED";
  error.repairable = false;
  throw error;
}

module.exports = {
  assertCanaryTargetAllowed,
  assertTargetAllowed,
  filterDeniedTargets,
  matchDeniedTarget,
  normalizeTarget,
  parseTargetDenylist,
};
