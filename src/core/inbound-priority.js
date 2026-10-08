/**
 * Inbound text prefixes that let one WeChat message ask for queue priority.
 *
 * Two levels, two different purchases:
 * - `!`  (steer)   buys **position**: it skips the inbound collection window and
 *                  jumps to the front of the pending queue, so it is dispatched
 *                  the moment the running turn ends. It cannot cut that turn short.
 * - `!!` (preempt) buys **time**: the caller cancels the running turn first, so it
 *                  does not wait for the current work to finish. The cost is that
 *                  turn's progress.
 *
 * Why a prefix and not a slash command: interjecting is the emergency path, so the
 * marker must be one keystroke (`!` is Shift+1) instead of a remembered word.
 *
 * The marker is stripped from the text handed to the model — the user's words are
 * the payload, not the `!`. `originalText` keeps the exact input for idempotency
 * fingerprints and audit; only the model-facing copy is cleaned.
 *
 * Decision and rejected options: .agents/notes/proposed/feature/2026-10-07-bang-prefix-turn-steering.md
 */

const PRIORITY_NORMAL = "normal";
const PRIORITY_STEER = "steer";
const PRIORITY_PREEMPT = "preempt";

/** Highest first. Used for queue ordering, never for display. */
const PRIORITY_RANK = {
  [PRIORITY_PREEMPT]: 2,
  [PRIORITY_STEER]: 1,
  [PRIORITY_NORMAL]: 0,
};

/**
 * The line prefixed to the model-facing text of a priority inbound.
 *
 * Deliberately narrow. It tells the model the message arrived mid-turn and is the
 * priority now, and asks for visible progress; it does **not** tell the model to
 * abandon what it is doing, because that decision belongs to `!!` and to the user,
 * not to a prompt string.
 *
 * `interrupted: true` is the honest case: the caller knows a running turn was
 * actually cancelled for this message. Without it the annotation says the user
 * marked the message urgent rather than claiming an interruption that may not have
 * happened — a `!!` sent while nothing was running never interrupted anything.
 */
function buildPriorityAnnotation(priority, { interrupted = false } = {}) {
  const normalized = normalizePriority(priority);
  if (normalized === PRIORITY_NORMAL) {
    return "";
  }
  if (normalized === PRIORITY_PREEMPT) {
    return interrupted
      ? "The user interrupted your previous turn to send this message."
      : "The user marked this message urgent.";
  }
  return interrupted
    ? "The user interrupted your previous turn to send this message: treat it as the priority now and report visible progress soon."
    : "The user sent this message while you were working: treat it as the priority now and report visible progress soon.";
}

/**
 * Parse the leading priority marker off one inbound text.
 *
 * Conservative by design: a marker only counts when more text follows it, so a
 * message that is exactly `!` or `!!` stays ordinary input. `\!` escapes to a
 * literal `!` (the escape itself is dropped), because `!!` is already taken by the
 * preempt level and cannot double as its own escape.
 *
 * @param {unknown} value raw inbound text
 * @returns {{ priority: string, text: string, originalText: string, marked: boolean }}
 */
function parseInboundPriority(value) {
  const originalText = typeof value === "string" ? value : "";
  const unmarked = {
    priority: PRIORITY_NORMAL,
    text: originalText,
    originalText,
    marked: false,
  };
  if (!originalText.startsWith("!")) {
    if (!originalText.startsWith("\\!")) {
      return unmarked;
    }
    // `\!` is the only way to send a message that really begins with `!`.
    return {
      priority: PRIORITY_NORMAL,
      text: originalText.slice(1),
      originalText,
      marked: false,
    };
  }

  const isPreempt = originalText.startsWith("!!");
  const markerLength = isPreempt ? 2 : 1;
  const body = originalText.slice(markerLength);
  // A bare marker carries no instruction: leave it alone rather than swallowing
  // the user's punctuation.
  if (!body.trim()) {
    return unmarked;
  }
  // The marker must stand apart from the payload, and the separator is either a
  // space the user typed or a script boundary. `!important` is a CSS word and
  // stays literal; `!改一下方向` is a marker in front of Chinese text, which is how
  // every Chinese interjection is typed (`!` is Shift+1 — nobody puts a space
  // after it). Reading EITHER script boundary as a marker keeps the Chinese case
  // usable without swallowing ASCII words.
  const startsWithSpace = /^\s/u.test(body);
  const startsWithIdeograph = /^[^\x00-\x7f]/u.test(body);
  if (!startsWithSpace && !startsWithIdeograph) {
    return unmarked;
  }
  return {
    priority: isPreempt ? PRIORITY_PREEMPT : PRIORITY_STEER,
    text: body.replace(/^\s+/u, ""),
    originalText,
    marked: true,
  };
}

/** One inbound text, with the marker parsed and the model-facing copy cleaned. */
function applyInboundPriority(value) {
  const { priority, text } = parseInboundPriority(value);
  return { priority, text };
}

function normalizePriority(value) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return Object.prototype.hasOwnProperty.call(PRIORITY_RANK, normalized) ? normalized : PRIORITY_NORMAL;
}

function priorityRank(value) {
  return PRIORITY_RANK[normalizePriority(value)];
}

function isPriorityInbound(value) {
  return normalizePriority(value) !== PRIORITY_NORMAL;
}

module.exports = {
  PRIORITY_NORMAL,
  PRIORITY_STEER,
  PRIORITY_PREEMPT,
  applyInboundPriority,
  buildPriorityAnnotation,
  isPriorityInbound,
  normalizePriority,
  parseInboundPriority,
  priorityRank,
};
