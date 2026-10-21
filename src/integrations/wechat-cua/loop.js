// loop.js - the closed loop: inbound event -> decide -> send -> verify.
//
// One turn of this loop is the unit the bot would run forever:
//
//   1. read    (PreviewInboundSource, Cua, background, read-only)
//   2. decide  (injected: the real bot hands in its runtime; tests hand in a stub)
//   3. send    (sendMessage, Cua: a foreground click only when the conversation
//               is not already open, then a background write and a background
//               return)
//   4. verify  (the conversation's preview row must carry the reply, and the
//               message box must be empty again)
//
// The loop is deliberately transport-injected at both ends so it can be exercised
// without WeChat: `runOnce` takes an `inbound` array (or a source) and returns a
// per-event report instead of throwing, because "the send failed" is a normal
// outcome the caller has to schedule a retry for, not an exception.
//
// What it does NOT do: read message bodies. The preview is all a UIA reader gets
// (see inbound.js), so `event.text` may be a truncation. Anything that needs the
// full text has to come from a database reader.

const { CuaSession, findWeChatWindow, sendMessage } = require("./client");
const { PreviewInboundSource } = require("./inbound");

/** Default decision: echo the preview back, prefixed, so a probe is recognisable. */
function echoDecider(event, { prefix = "echo: " } = {}) {
  return { reply: `${prefix}${event.text}`, reason: "echo-decider" };
}

/**
 * Remembers what this loop itself sent, so its own output cannot come back as
 * input.
 *
 * Without this the bot answers itself forever: a send changes the conversation
 * row, the row change is the inbound signal, and the loop would treat its own
 * reply as a new message. The RDP-era deployment hit exactly this and solved it
 * with a message ledger; a UIA reader has less information than a database
 * reader, so the guard has to be at least as strict.
 */
// Measured 2026-10-19: an outgoing picture written locally at 00:12:22 carried create_time
// 00:12:37 - 14.5 s AHEAD of the local clock (the row is stamped from the server side). A
// 15 s window therefore sat one second away from never matching its own row. The upper bound
// is now the media TTL itself (the expectation cannot outlive it anyway); what keeps a
// stranger row out is the size gate plus consume-once, not the clock.
const MEDIA_WINDOW_MS = 120_000;
const MEDIA_PAST_TOLERANCE_MS = 5_000;

class SentLedger {
  constructor({
    ttlMs = 10 * 60_000,
    mediaTtlMs = 120_000,
    mediaWindowMs = MEDIA_WINDOW_MS,
    mediaPastToleranceMs = MEDIA_PAST_TOLERANCE_MS,
    now = Date.now,
  } = {}) {
    this.ttlMs = ttlMs;
    this.mediaTtlMs = mediaTtlMs;
    this.mediaWindowMs = mediaWindowMs;
    this.mediaPastToleranceMs = mediaPastToleranceMs;
    this.now = now;
    this.entries = new Map(); // peer -> [{ text, at }]
    // Pictures and video cannot be attributed by text: the database reader reports an empty
    // body and files the picture under a hash of the payload it stored, which the sender never
    // sees (measured 2026-10-18: source md5 2f3397a3..., stored 59649bf2...). They get an
    // EXPECTATION instead of a bare token: who, when, and (when known) how big.
    this.media = new Map(); // peer -> [{ kind, sentAtMs, sizeHint, at }]
    // Rows already attributed get a stable id, so a second look at the same row (an image
    // upgrade, a replay after restart) never has to spend another expectation.
    this.localIds = new Map(); // peer -> [{ localId, at }]
  }

  record(peer, text) {
    const list = this.entries.get(peer) || [];
    list.push({ text: String(text), at: this.now() });
    this.entries.set(peer, list.filter((e) => this.now() - e.at < this.ttlMs));
  }

  /**
   * Register a media send BEFORE it is dispatched.
   *
   * Registering first is what makes sentAtMs a usable lower bound: the row the client writes
   * cannot carry a creation time earlier than the moment we handed the path over (same clock),
   * and a row that does is not ours.
   */
  expectMedia(peer, { kind = 'image', sentAtMs = 0, sizeHint = '' } = {}) {
    const at = this.now();
    const list = this.media.get(peer) || [];
    list.push({
      kind: String(kind),
      sentAtMs: Number(sentAtMs) > 0 ? Number(sentAtMs) : at,
      sizeHint: String(sizeHint || ''),
      at,
    });
    this.media.set(peer, list.filter((e) => at - e.at < this.mediaTtlMs));
  }

  /** Drop the newest expectation of this kind - a send that failed must not swallow a row. */
  revokeMedia(peer, { kind = 'image' } = {}) {
    const list = this.media.get(peer);
    if (!list || !list.length) return false;
    const wanted = String(kind);
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].kind === wanted) {
        list.splice(i, 1);
        this.media.set(peer, list);
        return true;
      }
    }
    return false;
  }

  /**
   * Spend the expectation this outgoing media row belongs to, if there is one.
   *
   * Three gates, weakest to strongest: kind, then the ROW's creation time (it must fall inside
   * [sentAt - tolerance, sentAt + window]), then - for an ORIGINAL picture only - the size.
   * Preview rows are WeChat's thumbnail and are exempt from the size gate by construction.
   *
   * @returns {object|null} the matched expectation (truthy) or null.
   */
  consumeMedia(peer, { kind = 'image', atMs = 0, sizeHint = '', quality = '' } = {}) {
    const list = this.media.get(peer);
    if (!list || !list.length) return null;
    const now = this.now();
    const live = list.filter((e) => now - e.at < this.mediaTtlMs);
    const wanted = String(kind);
    const rowAt = Number(atMs) > 0 ? Number(atMs) : 0;
    const rowSize = String(sizeHint || '');
    const index = live.findIndex((entry) => {
      if (entry.kind !== wanted) return false;
      if (rowAt) {
        const earliest = entry.sentAtMs - this.mediaPastToleranceMs;
        const latest = entry.sentAtMs + this.mediaWindowMs;
        if (rowAt < earliest || rowAt > latest) return false;
      }
      if (String(quality) === 'original' && rowSize && entry.sizeHint && rowSize !== entry.sizeHint) {
        return false;
      }
      return true;
    });
    if (index < 0) {
      this.media.set(peer, live);
      return null;
    }
    const matched = live.splice(index, 1)[0];
    this.media.set(peer, live);
    return matched;
  }

  /** Remember a row id this bot produced, so re-reads of it stay attributed. */
  recordLocalId(peer, localId) {
    const value = String(localId ?? '').trim();
    if (!value) return;
    const list = this.localIds.get(peer) || [];
    list.push({ localId: value, at: this.now() });
    this.localIds.set(peer, list.filter((e) => this.now() - e.at < this.ttlMs));
  }

  /** Was this exact row produced by us? Exact across upgrades and replays. */
  matchesLocalId(peer, localId) {
    const value = String(localId ?? '').trim();
    if (!value) return false;
    const list = this.localIds.get(peer);
    if (!list || !list.length) return false;
    const now = this.now();
    const live = list.filter((e) => now - e.at < this.ttlMs);
    this.localIds.set(peer, live);
    return live.some((e) => e.localId === value);
  }

  /** Plain snapshot of the pending expectations, for the on-disk warm start. */
  exportMediaExpectations() {
    const now = this.now();
    const out = [];
    for (const [peer, list] of this.media.entries()) {
      for (const entry of list) {
        if (now - entry.at >= this.mediaTtlMs) continue;
        out.push({ peer, kind: entry.kind, sentAtMs: entry.sentAtMs, sizeHint: entry.sizeHint, at: entry.at });
      }
    }
    return out;
  }

  /** Restore expectations read from disk; expired entries are dropped, not trusted. */
  importMediaExpectations(entries) {
    const now = this.now();
    let loaded = 0;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const peer = String(entry?.peer || '').trim();
      if (!peer) continue;
      const at = Number(entry.at || 0) || now;
      if (now - at >= this.mediaTtlMs) continue;
      const list = this.media.get(peer) || [];
      list.push({
        kind: String(entry.kind || 'image'),
        sentAtMs: Number(entry.sentAtMs || 0) || at,
        sizeHint: String(entry.sizeHint || ''),
        at,
      });
      this.media.set(peer, list);
      loaded += 1;
    }
    return loaded;
  }

  /** True when this peer's current preview is something we recently sent. */
  matches(peer, preview) {
    const list = this.entries.get(peer);
    if (!list || !list.length) return false;
    const now = this.now();
    const live = list.filter((e) => now - e.at < this.ttlMs);
    this.entries.set(peer, live);
    const text = String(preview || '').trim();
    if (!text) return false;
    return live.some((e) => e.text === text || e.text.startsWith(text) || text.startsWith(e.text));
  }
}/**
 * One pass over the inbox.
 *
 * @param {object} options
 * @param {{pid:number,window_id:number}} [options.target]  defaults to the live WeChat window
 * @param {CuaSession} [options.session]
 * @param {object} [options.source]        a PreviewInboundSource (omit to build one)
 * @param {Array} [options.inbound]        explicit events instead of polling (tests, replays)
 * @param {Function} [options.decide]      (event) => {reply, reason} | null
 * @param {Function} [options.isOwnEcho]   (row) => boolean, suppress our own rows
 * @param {boolean} [options.dryRun]       decide and report, send nothing
 */
function runOnce({
  target = null,
  session = new CuaSession(),
  source = null,
  inbound = null,
  decide = echoDecider,
  isOwnEcho = null,
  ledger = null,
  dryRun = false,
} = {}) {
  const resolved = target || findWeChatWindow(session);
  const ownEcho = isOwnEcho || ((row) => Boolean(ledger && ledger.matches(row.peer, row.preview)));
  const events = inbound || (source || new PreviewInboundSource(resolved, { session })).poll({ isOwnEcho: ownEcho });
  const report = { target: resolved, events: [], sent: 0, failed: 0, skipped: 0 };

  for (const event of events) {
    const decision = decide(event);
    if (!decision || !decision.reply) {
      report.events.push({ event, action: "no-reply", reason: decision?.reason || "decider returned nothing" });
      report.skipped += 1;
      continue;
    }
    if (dryRun) {
      report.events.push({ event, action: "dry-run", wouldSend: decision.reply });
      continue;
    }
    const result = sendMessage(resolved, event.replyTarget, decision.reply, { session });
    if (result.ok && ledger) {
      // Record before the next poll so the row we just changed cannot be read
      // back as an inbound message.
      ledger.record(event.replyTarget, decision.reply);
    }
    report.events.push({
      event,
      action: result.ok ? "sent" : "send-failed",
      reply: decision.reply,
      verify: result.verify,
      // Keep the driver's own vocabulary. A failed send is diagnosed from
      // `refusal.code` / `escalation`, not from prose, so the report carries the
      // whole outcome rather than a summary that hides it.
      steps: result.steps.map((s) => ({
        step: s.step,
        ...(s.outcome || {}),
        ...(s.landed !== undefined ? { landed: s.landed } : {}),
        ...(s.cost ? { cost: s.cost } : {}),
        ...(s.route && !s.outcome ? { route: s.route } : {}),
      })),
    });
    if (result.ok) {
      report.sent += 1;
    } else {
      report.failed += 1;
    }
  }
  return report;
}

/**
 * Poll forever, one turn per inbound event.
 *
 * `onEvent` is called with each event before it is answered, so a caller can
 * observe or veto. Returning false from `decide` (or null) means "stay silent",
 * which is a legitimate decision for this product: the bot is allowed to say
 * nothing.
 */
function runLoop(options = {}) {
  const {
    pollMs = 3000,
    maxTurns = Infinity,
    onReport = null,
    stopFile = null,
    ...once
  } = options;
  const session = once.session || new CuaSession();
  const target = once.target || findWeChatWindow(session);
  const source = new PreviewInboundSource(target, { session, ...(once.sourceOptions || {}) });
  // Every production loop gets an echo ledger: it is the difference between a
  // bot and a self-conversation.
  const ledger = once.ledger || new SentLedger();
  let turns = 0;
  const startedAt = Date.now();

  while (turns < maxTurns) {
    if (stopFile) {
      try {
        require("node:fs").accessSync(stopFile);
        break;
      } catch { /* keep looping */ }
    }
    const report = runOnce({ ...once, session, target, source, ledger, inbound: null });
    turns += 1;
    if (report.events.length && typeof onReport === "function") {
      onReport(report);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
  }
  return { turns, elapsedMs: Date.now() - startedAt };
}

module.exports = { runOnce, runLoop, echoDecider, SentLedger };
