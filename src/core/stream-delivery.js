const crypto = require("crypto");
const { sanitizeProtocolLeakText } = require("../adapters/runtime/codex/protocol-leak-monitor");
const { buildReplyDeliveryIdempotencyKey } = require("./reply-obligation-store");
const { normalizeDeliveryLocalId } = require("./delivery-local-id");
const { MODEL_CANARY_DELIVERY_POLICY } = require("../integrations/weflow-model-canary");
const {
  buildOpeningProgressText,
  pickOngoingProgressText,
  normalizeTurnIntent,
} = require("./turn-intent");

const CURRENT_REPLY_HEADER = "===== 本轮模型回复 =====";
const MAX_MEDIA_DELIVERY_ATTEMPTS = 2;
/**
 * What to say when a turn promised work and then decided to stay silent.
 *
 * The opening bubble ("好的，我来看一下这个视频") is sent before the model has decided anything,
 * so a `{"action":"silent"}` final answer leaves the promise dangling: measured 2026-10-19 in
 * the 美女 window, the chat ended on that promise with no summary. Silence is still allowed -
 * it just must not be the last word after the bot has spoken.
 */
const PROMISED_SILENT_CLOSING_TEXT = "这条我先收着，要总结或分析的话说一声。";
/**
 * Progress is deliberately not a status feed any more.
 *
 * The operator asked for the in-between messages to read like normal WeChat
 * replies from someone who is doing the work, not like `【进度】 正在执行 tool`.
 * Model-authored commentary is the primary source; tool events are only a
 * fallback, and the fallback speaks in plain Chinese action phrases.
 *
 * Cadence is still bounded so a long turn cannot flood the chat: nothing inside
 * the first ten seconds after 处理中, no fallback closer than twenty seconds to
 * the previous one, and at most eight progress bubbles per turn. Hitting the cap
 * only silences progress; the final answer is never affected.
 */
const TURN_PROGRESS_QUIET_MS = 10_000;
const TOOL_PROGRESS_THROTTLE_MS = 20_000;
// A commentary bubble already said what this step is doing; a tool-derived line
// right behind it would be the same sentence twice in two voices.
const PROGRESS_AFTER_COMMENTARY_QUIET_MS = 10_000;
const MAX_PROGRESS_MESSAGES_PER_TURN = 8;
const MAX_PROGRESS_SEGMENTS_PER_REPLY = 2;
const PROGRESS_SEGMENT_MAX_CHARS = 160;
const PROGRESS_DETAIL_MAX_CHARS = 36;
// How long after 处理中 the intent-level opening waits. Short enough that it is
// the first thing after the acknowledgement, long enough that a model which
// writes its own opening first wins and this one is skipped.
const OPENING_PROGRESS_DELAY_MS = 2_500;

class StreamDelivery {
  constructor({
    channelAdapter,
    sessionStore,
    runtimeId = "",
    onDeferredSystemReply,
    onReplyDeliveryStarted,
    onReplyDeliveryVerified,
    onReplyDeliveryDeferred,
    onReplyDeliveryFailed,
    onReplyTurnCompleted,
    onReplyTurnFailed,
    onReplyExplicitSilent,
    onReplyPromisedSilent,
    onModelCanaryEvent,
    systemReplyRetryScheduleMs,
    sameTokenRetryDelayMs,
    openingProgressDelayMs,
  }) {
    this.channelAdapter = channelAdapter;
    this.sessionStore = sessionStore;
    this.runtimeId = normalizeRuntimeId(runtimeId);
    this.systemReplyPolicy = createSystemReplyPolicy(this.runtimeId);
    this.onDeferredSystemReply = typeof onDeferredSystemReply === "function" ? onDeferredSystemReply : null;
    this.onReplyDeliveryStarted = normalizeCallback(onReplyDeliveryStarted);
    this.onReplyDeliveryVerified = normalizeCallback(onReplyDeliveryVerified);
    this.onReplyDeliveryDeferred = normalizeCallback(onReplyDeliveryDeferred);
    this.onReplyDeliveryFailed = normalizeCallback(onReplyDeliveryFailed);
    this.onReplyTurnCompleted = normalizeCallback(onReplyTurnCompleted);
    this.onReplyTurnFailed = normalizeCallback(onReplyTurnFailed);
    this.onReplyExplicitSilent = normalizeCallback(onReplyExplicitSilent);
    this.onReplyPromisedSilent = normalizeCallback(onReplyPromisedSilent);
    this.onModelCanaryEvent = normalizeCallback(onModelCanaryEvent);
    this.systemReplyRetryScheduleMs = Array.isArray(systemReplyRetryScheduleMs) && systemReplyRetryScheduleMs.length
      ? systemReplyRetryScheduleMs.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value >= 0)
      : [1_500, 2_500, 4_000, 6_000];
    this.sameTokenRetryDelayMs = Number.isFinite(sameTokenRetryDelayMs) && sameTokenRetryDelayMs >= 0
      ? sameTokenRetryDelayMs
      : 800;
    this.openingProgressDelayMs = Number.isFinite(Number(openingProgressDelayMs))
      && Number(openingProgressDelayMs) >= 0
      ? Number(openingProgressDelayMs)
      : OPENING_PROGRESS_DELAY_MS;
    this.replyTargetByBindingKey = new Map();
    this.replyTargetByTurnKey = new Map();
    this.replyTargetQueueByThreadId = new Map();
    this.deferredReplyPrefixByBindingKey = new Map();
    this.stateByRunKey = new Map();
    this.runSequence = 0;
  }

  setReplyTarget(bindingKey, target) {
    const normalizedTarget = normalizeReplyTarget(target);
    if (!bindingKey || !normalizedTarget) {
      return;
    }
    this.replyTargetByBindingKey.set(bindingKey, normalizedTarget);
  }

  queueReplyTargetForThread(threadId, target) {
    const normalizedThreadId = normalizeText(threadId);
    const normalizedTarget = normalizeReplyTarget(target);
    if (!normalizedThreadId || !normalizedTarget) {
      return;
    }
    const queue = this.replyTargetQueueByThreadId.get(normalizedThreadId) || [];
    queue.push(normalizedTarget);
    this.replyTargetQueueByThreadId.set(normalizedThreadId, queue);
    this.bindQueuedReplyTargetsToActiveThreadRuns(normalizedThreadId);
  }

  bindReplyTargetForTurn({ threadId = "", turnId = "", target = null } = {}) {
    const normalizedThreadId = normalizeText(threadId);
    const normalizedTurnId = normalizeText(turnId);
    const normalizedTarget = normalizeReplyTarget(target);
    if (!normalizedThreadId || !normalizedTurnId || !normalizedTarget) {
      this.queueReplyTargetForThread(normalizedThreadId, target);
      return;
    }

    const runKey = buildRunKey(normalizedThreadId, normalizedTurnId);
    this.replyTargetByTurnKey.set(runKey, normalizedTarget);
    const activeState = this.stateByRunKey.get(runKey);
    if (activeState) {
      this.applyThreadReplyTarget(activeState, normalizedTarget);
    }
  }

  setDeferredReplyPrefix(bindingKey, text) {
    const normalizedBindingKey = normalizeText(bindingKey);
    const normalizedText = trimOuterBlankLines(normalizeLineEndings(text));
    if (!normalizedBindingKey || !normalizedText) {
      return;
    }
    this.deferredReplyPrefixByBindingKey.set(normalizedBindingKey, normalizedText);
  }

  resolveReplyTargetForRun({ threadId = "", turnId = "" } = {}) {
    const normalizedThreadId = normalizeText(threadId);
    const normalizedTurnId = normalizeText(turnId);
    if (!normalizedThreadId) {
      return null;
    }
    const linked = this.sessionStore.findBindingForThreadId(normalizedThreadId);

    const runKey = buildRunKey(normalizedThreadId, normalizedTurnId);
    const state = this.stateByRunKey.get(runKey);
    if (state?.replyTarget) {
      return constrainReplyTargetForBinding(state.replyTarget, linked);
    }

    const exactTurnTarget = this.replyTargetByTurnKey.get(runKey);
    if (exactTurnTarget) {
      return constrainReplyTargetForBinding(exactTurnTarget, linked);
    }

    const queuedTargets = this.replyTargetQueueByThreadId.get(normalizedThreadId);
    if (Array.isArray(queuedTargets) && queuedTargets.length > 0) {
      return constrainReplyTargetForBinding(queuedTargets[0], linked);
    }

    if (!linked?.bindingKey) {
      return null;
    }
    return constrainReplyTargetForBinding(this.replyTargetByBindingKey.get(linked.bindingKey), linked);
  }

  async handleRuntimeEvent(event) {
    const threadId = normalizeText(event?.payload?.threadId);
    const turnId = normalizeText(event?.payload?.turnId);
    if (!threadId) {
      return;
    }

    switch (event.type) {
      case "runtime.turn.started": {
        const state = this.ensureRunState(threadId, turnId);
        state.turnId = turnId || state.turnId;
        // The 处理中 acknowledgement goes out just before the runtime handoff, so
        // the turn start is the anchor for the progress quiet window.
        state.turnStartedAtMs = Number(state.turnStartedAtMs) || Date.now();
        this.attachReplyTarget(state);
        this.scheduleOpeningProgress(state);
        return;
      }
      case "runtime.tool.started": {
        const state = this.ensureRunState(threadId, turnId);
        this.attachReplyTarget(state);
        await this.publishToolProgress(state, event.payload);
        return;
      }
      case "runtime.reply.delta": {
        const state = this.ensureRunState(threadId, turnId);
        this.upsertItem(state, {
          itemId: normalizeText(event.payload.itemId) || `item-${state.itemOrder.length + 1}`,
          text: normalizeLineEndings(event.payload.text),
          completed: false,
          phase: normalizeMessagePhase(event.payload.phase),
        });
        return;
      }
      case "runtime.reply.completed": {
        const state = this.ensureRunState(threadId, turnId);
        const phase = normalizeMessagePhase(event.payload.phase);
        const text = normalizeLineEndings(event.payload.text);
        if (phase === "commentary" && !isModelCanaryReplyTarget(state.replyTarget)) {
          this.publishCommentaryProgress(state, {
            itemId: normalizeText(event.payload.itemId) || `item-${state.itemOrder.length + 1}`,
            text,
          });
          await this.flush(state, { force: false });
          return;
        }
        this.upsertItem(state, {
          itemId: normalizeText(event.payload.itemId) || `item-${state.itemOrder.length + 1}`,
          text,
          completed: true,
          phase,
        });
        if (!isModelCanaryReplyTarget(state.replyTarget)) {
          await this.flush(state, { force: false });
        }
        return;
      }
      case "runtime.media.completed": {
        const state = this.ensureRunState(threadId, turnId);
        this.upsertMediaItem(state, {
          itemId: normalizeText(event.payload.itemId) || `media-${state.itemOrder.length + 1}`,
          kind: normalizeText(event.payload.kind) || "file",
          filePath: normalizeText(event.payload.filePath),
          mimeType: normalizeText(event.payload.mimeType),
          sha256: normalizeText(event.payload.sha256),
          idempotencyKey: normalizeText(event.payload.idempotencyKey),
        });
        if (!isModelCanaryReplyTarget(state.replyTarget)) {
          await this.flush(state, { force: false });
        }
        return;
      }
      case "runtime.turn.completed": {
        const state = this.ensureRunState(threadId, turnId);
        state.turnId = turnId || state.turnId;
        state.turnEnding = true;
        this.cancelOpeningProgress(state);
        this.captureTurnCompletionText(state, event.payload.text);
        if (isModelCanaryReplyTarget(state.replyTarget)) {
          await this.flushModelCanary(state);
        } else {
          await this.flush(state, { force: true });
          await this.invokeReplyLifecycle(this.onReplyTurnCompleted, state, {
            hadFinalReply: state.finalReplyCandidateObserved,
            completedAt: normalizeText(event?.payload?.completedAt),
          });
        }
        this.disposeRunState(state.runKey);
        return;
      }
      case "runtime.turn.failed": {
        const runKey = buildRunKey(threadId, turnId);
        const state = this.stateByRunKey.get(runKey) || {
          runKey,
          threadId,
          turnId,
          replyTarget: this.resolveReplyTargetForRun({ threadId, turnId }),
        };
        state.turnEnding = true;
        this.cancelOpeningProgress(state);
        if (isModelCanaryReplyTarget(state.replyTarget)) {
          await this.invokeModelCanaryEvent(state, { type: "turn_failed" });
        } else {
          await this.invokeReplyLifecycle(this.onReplyTurnFailed, state, {
            error: event?.payload?.error || event?.payload?.text || "runtime turn failed",
            failedAt: normalizeText(event?.payload?.failedAt),
          });
        }
        this.disposeRunState(runKey);
        return;
      }
      default:
        return;
    }
  }

  ensureRunState(threadId, turnId = "") {
    const runKey = buildRunKey(threadId, turnId);
    const existing = this.stateByRunKey.get(runKey);
    if (existing) {
      return existing;
    }

    const created = {
      runKey,
      threadId,
      bindingKey: "",
      replyTarget: null,
      deferredReplyPrefix: "",
      turnId: normalizeText(turnId),
      itemOrder: [],
      items: new Map(),
      sentItemIds: new Set(),
      sendChain: Promise.resolve(),
      flushPromise: null,
      sequence: this.runSequence += 1,
      threadReplyTargetAttached: false,
      finalReplyCandidateObserved: false,
      // Progress budget and cadence. Counted when a bubble is queued, not when
      // it is acknowledged, so a failed progress send still consumes its slot.
      progressCount: 0,
      progressTexts: new Set(),
      lastProgressText: "",
      lastCommentaryAtMs: 0,
      lastToolProgressAtMs: 0,
      openingTimer: null,
      intentOngoingIndex: 0,
      turnEnding: false,
      /** This turn already closed its own silent ending with one short line. */
      silentCloseSent: false,
    };
    this.stateByRunKey.set(runKey, created);
    this.attachReplyTarget(created);
    return created;
  }

  /**
   * Schedule the intent-level opening ("好的，我来看一下这个视频").
   *
   * It is deliberately delayed a couple of seconds: a model that writes its own
   * opening first should own the chat, and the timer is skipped when any progress
   * has already gone out. The timer is cleared on turn end and when commentary
   * wins, so it can never outlive its run.
   */
  scheduleOpeningProgress(state) {
    if (!state || state.openingTimer) {
      return;
    }
    this.attachReplyTarget(state);
    const target = state.replyTarget;
    if (!target
      || target.deliveryPolicy === "silent"
      || isModelCanaryReplyTarget(target)
      || !normalizeTurnIntent(target.turnIntent)
      || state.finalReplyCandidateObserved
      || state.turnEnding
      || (Number(state.progressCount) || 0) > 0) {
      return;
    }
    state.openingTimer = setTimeout(() => {
      this.emitOpeningProgress(state.runKey).catch((error) => {
        console.error(
          `[cyberboss] opening progress failed thread=${state.threadId}: ${error?.message || error}`
        );
      });
    }, this.openingProgressDelayMs);
    state.openingTimer.unref?.();
  }

  cancelOpeningProgress(state) {
    if (!state?.openingTimer) {
      return;
    }
    clearTimeout(state.openingTimer);
    state.openingTimer = null;
  }

  async emitOpeningProgress(runKey) {
    const state = this.stateByRunKey.get(normalizeText(runKey));
    if (!state) {
      return;
    }
    state.openingTimer = null;
    if (state.finalReplyCandidateObserved
      || state.turnEnding
      || (Number(state.progressCount) || 0) > 0) {
      return;
    }
    this.attachReplyTarget(state);
    const target = state.replyTarget;
    if (!target || target.deliveryPolicy === "silent" || isModelCanaryReplyTarget(target)) {
      return;
    }
    const text = buildOpeningProgressText(target.turnIntent);
    if (!text) {
      return;
    }
    const dedupeKey = normalizeProgressDedupeKey(text);
    if (!dedupeKey || state.progressTexts.has(dedupeKey) || state.lastProgressText === dedupeKey) {
      return;
    }

    state.progressTexts.add(dedupeKey);
    state.lastProgressText = dedupeKey;
    // The opening counts as this turn's first process bubble, so the next
    // tool-derived fallback waits a full throttle window instead of landing
    // right behind it.
    state.lastToolProgressAtMs = Date.now();
    state.progressCount = (Number(state.progressCount) || 0) + 1;
    state.intentOngoingIndex = 0;
    this.upsertItem(state, {
      itemId: "turn-opening",
      text,
      completed: true,
      phase: "commentary",
    });
    await this.flush(state, { force: false });
  }

  /**
   * Model-authored interim text is what a person would actually send: "我先看下
   * 现在的结构", "测试跑完了，还差一处". Split it into at most two bubbles, clip
   * each to a sentence-sized line, and never let it look like a tool log.
   */
  publishCommentaryProgress(state, { itemId, text }) {
    if (!state || (Number(state.progressCount) || 0) >= MAX_PROGRESS_MESSAGES_PER_TURN) {
      return;
    }
    const baseItemId = normalizeText(itemId) || `progress-${state.itemOrder.length + 1}`;
    const available = MAX_PROGRESS_MESSAGES_PER_TURN - (Number(state.progressCount) || 0);
    // A model that copied the old fallback ("我先跑一条命令") is answered with
    // the task-level opening instead; the user should never see the internal
    // step even when the model volunteers it.
    const intentOpening = buildOpeningProgressText(state.replyTarget?.turnIntent);
    const sourceText = intentOpening
      && /^(?:我先(?:跑|执行|运行)|正在执行|正在运行)/u.test(normalizeProgressNarration(text))
      ? intentOpening
      : text;
    const segments = splitProgressSegments(sourceText)
      .slice(0, Math.min(available, MAX_PROGRESS_SEGMENTS_PER_REPLY));
    if (!segments.length) {
      return;
    }

    // The model's own words are the opening now; the deterministic one would be
    // the same step said twice.
    this.cancelOpeningProgress(state);
    state.lastCommentaryAtMs = Date.now();
    segments.forEach((segment, index) => {
      const dedupeKey = normalizeProgressDedupeKey(segment);
      if (!dedupeKey || state.progressTexts.has(dedupeKey) || state.lastProgressText === dedupeKey) {
        return;
      }
      state.progressTexts.add(dedupeKey);
      state.lastProgressText = dedupeKey;
      // More than one segment in the same step is one thought per bubble; the
      // original item id stays on the first so idempotency and debugging line up.
      const segmentItemId = segments.length === 1
        ? baseItemId
        : `${baseItemId}#p${index + 1}`;
      state.progressCount = (Number(state.progressCount) || 0) + 1;
      this.upsertItem(state, {
        itemId: segmentItemId,
        text: segment,
        completed: true,
        // `commentary` still means "progress" to the delivery layer, which is
        // what keeps it from closing the reply obligation.
        phase: "commentary",
      });
    });
  }

  /**
   * Fallback progress for a runtime whose model went straight to a tool call.
   * Bounded on three axes so a long turn cannot become a status feed: quiet
   * window after 处理中, minimum gap between fallbacks, and a per-turn cap.
   */
  async publishToolProgress(state, payload) {
    if (!state || (Number(state.progressCount) || 0) >= MAX_PROGRESS_MESSAGES_PER_TURN) {
      return;
    }
    const nowMs = Date.now();
    const turnStartedAtMs = Number(state.turnStartedAtMs) || 0;
    if (turnStartedAtMs && nowMs - turnStartedAtMs < TURN_PROGRESS_QUIET_MS) {
      return;
    }
    if (nowMs - (Number(state.lastCommentaryAtMs) || 0) < PROGRESS_AFTER_COMMENTARY_QUIET_MS) {
      return;
    }
    if (nowMs - (Number(state.lastToolProgressAtMs) || 0) < TOOL_PROGRESS_THROTTLE_MS) {
      return;
    }

    const currentCount = Number(state.progressCount) || 0;
    const intent = normalizeTurnIntent(state.replyTarget?.turnIntent);
    // Speak at the task level first: "还在看这个视频" is what the user asked
    // about; "在改文件" describes an implementation detail they never asked to
    // follow. Only when the intent has no line left does the tool fallback show.
    const intentText = intent
      ? (currentCount === 0
        ? buildOpeningProgressText(intent)
        : pickOngoingProgressText(intent, Number(state.intentOngoingIndex) || 0))
      : "";
    const progressText = intentText || buildToolProgressText(payload, { first: currentCount === 0 });
    if (!progressText) {
      return;
    }
    if (intentText) {
      state.intentOngoingIndex = currentCount === 0
        ? 0
        : (Number(state.intentOngoingIndex) || 0) + 1;
    }
    const dedupeKey = normalizeProgressDedupeKey(progressText);
    if (!dedupeKey || state.progressTexts.has(dedupeKey) || state.lastProgressText === dedupeKey) {
      return;
    }

    state.progressTexts.add(dedupeKey);
    state.lastProgressText = dedupeKey;
    state.lastToolProgressAtMs = nowMs;
    state.progressCount = (Number(state.progressCount) || 0) + 1;
    this.upsertItem(state, {
      itemId: `tool-progress-${normalizeText(payload?.itemId) || state.itemOrder.length + 1}`,
      text: progressText,
      completed: true,
      phase: "commentary",
    });
    await this.flush(state, { force: false });
  }

  attachReplyTarget(state) {
    if (!state.threadReplyTargetAttached && state.turnId) {
      const exactTurnTarget = this.replyTargetByTurnKey.get(buildRunKey(state.threadId, state.turnId)) || null;
      if (exactTurnTarget) {
        this.applyThreadReplyTarget(state, exactTurnTarget);
      }
    }
    if (!state.threadReplyTargetAttached) {
      const threadTarget = this.consumeQueuedReplyTarget(state.threadId);
      if (threadTarget) {
        this.applyThreadReplyTarget(state, threadTarget);
      }
    }
    const linked = this.sessionStore.findBindingForThreadId(state.threadId);
    if (!linked?.bindingKey) {
      return;
    }
    state.bindingKey = linked.bindingKey;
    if (isModelCanaryBinding(linked) && !isModelCanaryReplyTarget(state.replyTarget)) {
      state.replyTarget = null;
      return;
    }
    if (!state.replyTarget) {
      const target = this.replyTargetByBindingKey.get(linked.bindingKey);
      state.replyTarget = target;
    }
    if (!state.deferredReplyPrefix) {
      const prefix = this.deferredReplyPrefixByBindingKey.get(linked.bindingKey) || "";
      if (prefix) {
        state.deferredReplyPrefix = prefix;
        this.deferredReplyPrefixByBindingKey.delete(linked.bindingKey);
      }
    }
  }

  captureTurnCompletionText(state, text) {
    const normalized = trimOuterBlankLines(normalizeLineEndings(text));
    if (!normalized || state.itemOrder.length > 0) {
      return;
    }
    this.upsertItem(state, {
      itemId: `result-${state.turnId || state.threadId}`,
      text: normalized,
      completed: true,
    });
  }

  upsertItem(state, { itemId, text, completed, phase = "" }) {
    if (!text) {
      return;
    }
    if (!state.items.has(itemId)) {
      state.itemOrder.push(itemId);
      state.items.set(itemId, {
        kind: "text",
        currentText: "",
        completedText: "",
        completed: false,
        phase: "",
      });
    }

    const current = state.items.get(itemId);
    const normalizedPhase = normalizeMessagePhase(phase);
    if (normalizedPhase) {
      current.phase = normalizedPhase;
    }
    if (completed) {
      current.currentText = text;
      current.completedText = text;
      current.completed = true;
      return;
    }

    current.currentText = appendStreamingText(current.currentText, text);
  }

  upsertMediaItem(state, { itemId, kind, filePath, mimeType = "", sha256 = "", idempotencyKey = "" }) {
    if (!itemId || !filePath) {
      return;
    }
    if (!state.items.has(itemId)) {
      state.itemOrder.push(itemId);
    }
    const existing = state.items.get(itemId);
    state.items.set(itemId, {
      kind: "media",
      mediaKind: kind,
      filePath,
      mimeType,
      sha256,
      idempotencyKey,
      completed: true,
      deliveryAttempts: Number.isFinite(Number(existing?.deliveryAttempts))
        ? Number(existing.deliveryAttempts)
        : 0,
    });
  }

  setItemText(state, itemId, text, completed) {
    if (!text) {
      return;
    }
    if (!state.items.has(itemId)) {
      state.itemOrder.push(itemId);
      state.items.set(itemId, {
        kind: "text",
        currentText: "",
        completedText: "",
        completed: false,
        phase: "",
      });
    }

    const current = state.items.get(itemId);
    current.currentText = text;
    if (completed) {
      current.completedText = text;
    }
    current.completed = Boolean(completed);
  }

  async flush(state, { force }) {
    const previous = state.flushPromise || Promise.resolve();
    const current = previous
      .catch(() => {})
      .then(() => this.flushNow(state, { force }));
    const tracked = current.finally(() => {
      const latestState = this.stateByRunKey.get(state.runKey);
      if (latestState && latestState.flushPromise === tracked) {
        latestState.flushPromise = null;
      }
    });
    state.flushPromise = tracked;
    await tracked;
  }

  async flushNow(state, { force }) {
    if (!state.replyTarget) {
      return;
    }

    // Model probes have a separate terminal-only delivery path. Never let a
    // delta, commentary item, generated file, or raw model answer reach the
    // ordinary reply formatter.
    if (isModelCanaryReplyTarget(state.replyTarget)) {
      return;
    }

    if (state.replyTarget.deliveryPolicy === "silent") {
      this.restoreDeferredReplyPrefix(state);
      this.markAllItemsSent(state);
      console.log(`[cyberboss] suppressed background reply thread=${state.threadId}`);
      return;
    }

    // A reply window is a constraint of the official bot channel only. The
    // personal-account bridge can put the leftover batch on the wire whenever it
    // likes, so there it goes out as its own message and the reply that follows
    // stays a plain reply - no "===== 本轮模型回复 =====" glue (operator's rule,
    // 2026-09-30: 这条通道可以主动多发). Every other route keeps the prefix-merge
    // shape it was built for.
    if (state.deferredReplyPrefix && isDesktopReplyTarget(state.replyTarget)) {
      await this.sendDeferredPrefixAsOwnMessage(state);
    }

    if (state.replyTarget.provider === "system") {
      await this.flushSystemReply(state, { force });
      return;
    }

    const pendingDeliveries = collectPendingReplyDeliveries(state, { force });
    if (!pendingDeliveries.length) {
      return;
    }

    state.sendChain = state.sendChain.then(async () => {
      let shouldSendMediaFailureNotice = false;
      for (let index = 0; index < pendingDeliveries.length; index += 1) {
        const delivery = pendingDeliveries[index];
        const prependDeferredPrefix = Boolean(state.deferredReplyPrefix) && delivery.kind !== "media";
        try {
          await this.sendReplyDelivery(state, delivery, {
            prependDeferredPrefix,
          });
        } catch (error) {
          if (delivery.kind !== "media") {
            throw error;
          }
          const mediaItem = state.items.get(delivery.itemId);
          if (mediaItem) {
            mediaItem.deliveryAttempts = (Number(mediaItem.deliveryAttempts) || 0) + 1;
          }
          const attempts = Number(mediaItem?.deliveryAttempts) || 1;
          console.error(
            `[cyberboss] generated image send attempt failed thread=${state.threadId} item=${delivery.itemId} attempt=${attempts}: ${error.message}`
          );
          if (attempts >= MAX_MEDIA_DELIVERY_ATTEMPTS) {
            state.sentItemIds.add(delivery.itemId);
            shouldSendMediaFailureNotice = true;
          }
          continue;
        }
        state.sentItemIds.add(delivery.itemId);
        if (prependDeferredPrefix) {
          state.deferredReplyPrefix = "";
        }
      }
      if (shouldSendMediaFailureNotice) {
        await this.sendMediaFailureNotice(state);
      }
    }).catch((error) => {
      console.error(`[cyberboss] failed to deliver reply thread=${state.threadId}: ${error.message}`);
    });

    await state.sendChain;
  }

  async flushModelCanary(state) {
    if (!state?.replyTarget || !isModelCanaryReplyTarget(state.replyTarget)) {
      return;
    }
    const assistantFinal = resolveModelCanaryFinalText(state);
    if (!assistantFinal) {
      await this.invokeModelCanaryEvent(state, { type: "turn_completed_without_final" });
      this.markAllItemsSent(state);
      return;
    }

    const completed = await this.invokeModelCanaryEvent(state, {
      type: "model_completed",
      assistantFinalSha256: crypto.createHash("sha256").update(assistantFinal, "utf8").digest("hex"),
      assistantFinalLength: [...assistantFinal].length,
      assistantFinalBytes: Buffer.byteLength(assistantFinal, "utf8"),
    });
    if (completed?.accepted !== true) {
      this.markAllItemsSent(state);
      return;
    }
    const claim = await this.invokeModelCanaryEvent(state, { type: "claim_reply_dispatch" });
    if (claim?.claimed !== true) {
      this.markAllItemsSent(state);
      return;
    }

    const target = state.replyTarget;
    const payload = {
      userId: target.userId,
      text: target.canonicalText,
      contextToken: target.contextToken,
      preserveBlock: true,
      provider: "weflow-uia",
      messageKind: target.messageKind,
      idempotencyKey: target.idempotencyKey,
      weflowContact: target.weflowContact,
      weflowTalker: target.weflowTalker,
      weflowExactContact: true,
      desktopInputLease: target.desktopInputLease,
    };
    try {
      const sendResult = await this.channelAdapter.sendText(payload);
      await this.invokeModelCanaryEvent(state, {
        type: "reply_dispatched",
        sendResult,
      });
    } catch (error) {
      await this.invokeModelCanaryEvent(state, {
        type: "reply_delivery_failed",
        error,
      });
    }
    this.markAllItemsSent(state);
  }

  async flushSystemReply(state, { force }) {
    if (!force) {
      return;
    }

    const replyText = buildReplyText(state, { completedOnly: false });
    const resolved = resolveSystemReplyDelivery(replyText, this.systemReplyPolicy);
    if (resolved.kind === "silent") {
      this.markAllItemsSent(state);
      console.log(
        `[cyberboss] suppressed system reply thread=${state.threadId} action=silent preview=${JSON.stringify(replyText.slice(0, 120))}`
      );
      return;
    }

    if (resolved.kind !== "send_message") {
      console.error(
        `[cyberboss] invalid system reply thread=${state.threadId} reason=${resolved.reason} preview=${JSON.stringify(replyText.slice(0, 160))}`
      );
      return;
    }

    state.sendChain = state.sendChain.then(async () => {
      await this.sendSystemReply(state, resolved.message);
      this.markAllItemsSent(state);
    }).catch((error) => {
      console.error(`[cyberboss] failed to deliver system reply thread=${state.threadId}: ${error.message}`);
    });

    await state.sendChain;
  }

  /**
   * Close a turn that has already spoken but ends with no reply.
   *
   * The opening/progress bubble is a promise ("好的，我来看一下这个视频"), and the model can still
   * answer `{"action":"silent"}` afterwards - the promise must not be the last word. Only turns
   * that spoke are closed: a plain silent collection (ack only, nothing promised) keeps its
   * current semantics.
   *
   * @returns {Promise<boolean>} true when a closing line was delivered
   */
  async closePromisedSilentTurn(state) {
    if (!state || state.silentCloseSent) {
      return false;
    }
    if ((Number(state.progressCount) || 0) <= 0) {
      return false;
    }
    if (!state.replyTarget || state.replyTarget.deliveryPolicy === "silent") {
      return false;
    }
    state.silentCloseSent = true;
    let closingDelivered = true;
    try {
      // Deliberately outside the obligation bookkeeping: the obligation records this as its
      // own outcome (`promised_silent`) and must not be overwritten by a `verified` delivery
      // of the closing line - the content the user asked for never arrived.
      await this.sendSystemReply(state, PROMISED_SILENT_CLOSING_TEXT);
    } catch (error) {
      closingDelivered = false;
      console.error(
        `[cyberboss] promised-silent closing line failed thread=${state.threadId}: ${error?.message || error}`
      );
    }
    console.log(
      `[cyberboss] closed a promised-but-silent turn thread=${state.threadId} `
      + `progress=${state.progressCount} delivered=${closingDelivered} text=${JSON.stringify(PROMISED_SILENT_CLOSING_TEXT)}`
    );
    await this.invokeReplyLifecycle(this.onReplyPromisedSilent, state, { closingDelivered });
    return true;
  }

  async sendReplyDelivery(state, delivery, { prependDeferredPrefix = false } = {}) {
    if (!delivery || !state.replyTarget) {
      return;
    }
    const isProgress = delivery.messageKind === "progress";

    if (delivery.kind === "silent") {
      if (!isProgress) {
        state.finalReplyCandidateObserved = true;
        if (await this.closePromisedSilentTurn(state)) {
          return;
        }
        await this.invokeReplyLifecycle(this.onReplyExplicitSilent, state, {
          itemId: delivery.itemId,
        });
      }
      return;
    }

    if (delivery.kind === "invalid_action") {
      console.error(
        `[cyberboss] invalid structured action item thread=${state.threadId} reason=${delivery.reason} preview=${JSON.stringify((delivery.sourceText || "").slice(0, 160))}`
      );
      if (!isProgress) {
        state.finalReplyCandidateObserved = true;
        await this.invokeReplyLifecycle(this.onReplyDeliveryFailed, state, {
          error: new Error(`invalid structured action: ${delivery.reason || "unknown reason"}`),
          deliveryUncertain: false,
        });
      }
      return;
    }

    if (delivery.kind === "media") {
      const obligationId = normalizeText(state.replyTarget.replyObligationId);
      const idempotencyKey = obligationId
        ? buildReplyDeliveryIdempotencyKey(obligationId, delivery.itemId)
        : delivery.idempotencyKey;
      const payload = {
        userId: state.replyTarget.userId,
        filePath: delivery.filePath,
        contextToken: state.replyTarget.contextToken,
        messageKind: "generated_image",
        idempotencyKey,
        sha256: delivery.sha256,
      };
      if (state.replyTarget.provider) {
        payload.provider = state.replyTarget.provider;
      }
      if (!obligationId) {
        await this.channelAdapter.sendFile(payload);
        return;
      }

      state.finalReplyCandidateObserved = true;
      try {
        await this.invokeReplyLifecycle(this.onReplyDeliveryStarted, state, {
          itemId: delivery.itemId,
          text: "",
          messageKind: "generated_image",
          idempotencyKey,
          sha256: delivery.sha256,
        }, { propagate: true });
      } catch (error) {
        error.deliveryUncertain = false;
        await this.invokeReplyLifecycle(this.onReplyDeliveryFailed, state, {
          error,
          deliveryUncertain: false,
        });
        return;
      }

      try {
        const result = await this.channelAdapter.sendFile(payload);
        const localId = normalizeDeliveryLocalId(result?.localId);
        // The injected bridge confirms the send from inside the client but cannot report the
        // message-store id (/api/sendFileMsg and /api/sendImagesMsg answer with code/msg only),
        // so a bridge "verified" without a local id IS the strongest proof that driver can give.
        // Every other writer still has to produce the row id.
        const bridgeVerified = result?.verified === true
          && normalizeText(result?.provider) === "wechat-bridge";
        if ((result?.verified === true && localId) || bridgeVerified) {
          await this.invokeReplyLifecycle(this.onReplyDeliveryVerified, state, {
            localId,
            verifiedAt: normalizeText(result?.verifiedAt),
          });
        } else {
          await this.invokeReplyLifecycle(this.onReplyDeliveryFailed, state, {
            error: new Error("WeFlow UIA media send did not return a verified local id"),
            deliveryUncertain: result?.uncertain !== false,
          });
        }
      } catch (error) {
        await this.invokeReplyLifecycle(this.onReplyDeliveryFailed, state, {
          error,
          deliveryUncertain: error?.deliveryUncertain,
        });
      }
      return;
    }

    const baseText = delivery.kind === "action" ? delivery.message : delivery.text;
    if (!baseText) {
      return;
    }

    if (!isProgress) {
      state.finalReplyCandidateObserved = true;
    }

    const payload = {
      userId: state.replyTarget.userId,
      text: prependDeferredPrefix ? buildEffectiveReplyText(state.deferredReplyPrefix, baseText) : baseText,
      contextToken: state.replyTarget.contextToken,
    };
    if (delivery.messageKind) {
      payload.messageKind = delivery.messageKind;
    }
    applyWeFlowReplyRoute(payload, state.replyTarget);
    if (prependDeferredPrefix) {
      payload.preserveBlock = true;
    }
    const obligationId = isProgress ? "" : normalizeText(state.replyTarget.replyObligationId);
    const idempotencyKey = obligationId
      ? buildReplyDeliveryIdempotencyKey(obligationId, delivery.itemId)
      : "";
    if (idempotencyKey) {
      payload.idempotencyKey = idempotencyKey;
    }
    if (obligationId) {
      try {
        await this.invokeReplyLifecycle(this.onReplyDeliveryStarted, state, {
          itemId: delivery.itemId,
          text: payload.text,
          messageKind: delivery.messageKind || "plain_reply",
          idempotencyKey,
        }, { propagate: true });
      } catch (error) {
        error.deliveryUncertain = false;
        const deferred = await this.deferSystemReply(state, payload.text, error, "plain_reply");
        if (deferred) {
          await this.invokeReplyLifecycle(this.onReplyDeliveryDeferred, state, { error });
          return;
        }
        await this.invokeReplyLifecycle(this.onReplyDeliveryFailed, state, {
          error,
          deliveryUncertain: false,
        });
        return;
      }
    }

    try {
      const outcome = await this.sendTextWithRetry(state, payload, { kind: "plain_reply" });
      if (!obligationId) {
        return;
      }
      if (outcome.status === "deferred") {
        await this.invokeReplyLifecycle(this.onReplyDeliveryDeferred, state, {
          error: outcome.error,
        });
        return;
      }
      const localId = normalizeDeliveryLocalId(outcome.result?.localId);
      if (outcome.status === "sent" && outcome.result?.verified === true && localId) {
        try {
          await this.invokeReplyLifecycle(this.onReplyDeliveryVerified, state, {
            localId,
            verifiedAt: normalizeText(outcome.result?.verifiedAt),
          }, { propagate: true });
        } catch (error) {
          // The outbound call already returned a verified local id. A failed
          // lifecycle write is therefore uncertain from the stream's point of
          // view and must never cause a duplicate retry/defer.
          error.deliveryUncertain = true;
          throw error;
        }
        return;
      }
      // `dispatched: true` is the desktop channel's own delivery evidence: the composer
      // let the text go, which for CUA means the message is in the chat. The preview
      // row that `verified` is computed from is a CONFIDENCE signal, not the verdict -
      // measured 2026-10-09 on the live channel, a long reply was typed, sent, emptied
      // the composer and showed up in WeChat's own database, while the preview check
      // said "not confirmed". Recording that as an uncertain FAILURE was wrong twice
      // over: the obligation store listed a delivered reply as terminal-failed (the
      // operator reads that as "the bot did not send"), and nothing would ever retry a
      // reply the user had already received. So: dispatch wins; the missing
      // confirmation is said out loud instead.
      if (outcome.status === "sent" && outcome.result?.dispatched === true) {
        if (outcome.result?.verified !== true) {
          console.warn(
            `[cyberboss] reply dispatched but the preview row did not confirm it; recorded as delivered `
            + `thread=${state.threadId} user=${payload.userId}`
          );
        }
        try {
          await this.invokeReplyLifecycle(this.onReplyDeliveryVerified, state, {
            localId,
            verifiedAt: normalizeText(outcome.result?.verifiedAt),
          }, { propagate: true });
        } catch (error) {
          error.deliveryUncertain = true;
          throw error;
        }
        return;
      }
      const resultWasCertainlyNotDispatched = outcome.result?.uncertain === false
        && outcome.result?.verified !== true;
      const dispatchFailure = new Error("the desktop send did not dispatch and nothing was typed");
      // The flag is what `deferSystemReply` reads to decide that retrying later cannot
      // duplicate anything; without it the deferral below silently returns false.
      if (resultWasCertainlyNotDispatched) {
        dispatchFailure.deliveryUncertain = false;
      }
      // A CERTAIN "not dispatched" result has to take the same route as a thrown certain
      // failure: defer first, record second. Measured 2026-10-02 (twice, on the live
      // channel): a send that came back `dispatched:false` was only RECORDED as failed -
      // the reply never entered the deferred queue, and the user got neither the reply
      // nor any log line saying so. The catch branch below has deferred since the first
      // fix; this branch, which is how the CUA client reports a failed send, had not.
      if (resultWasCertainlyNotDispatched) {
        const deferred = await this.deferSystemReply(state, payload.text, dispatchFailure, "plain_reply");
        if (deferred) {
          await this.invokeReplyLifecycle(this.onReplyDeliveryDeferred, state, { error: dispatchFailure });
          return;
        }
      }
      await this.invokeReplyLifecycle(this.onReplyDeliveryFailed, state, {
        error: dispatchFailure,
        deliveryUncertain: !resultWasCertainlyNotDispatched,
      });
    } catch (error) {
      // Defer BEFORE recording a failure. A send that certainly did not go out (the
      // driver refused, nothing was typed) can be retried later without any risk of
      // duplicating it - and deferring is the only path that keeps the reply alive.
      // Measured 2026-10-02 on the CUA channel: without this call the failure was
      // merely recorded (obligation branch) or logged (throw branch) and the user
      // never got an answer, while every individual guard downstream looked correct.
      const deferred = await this.deferSystemReply(state, payload.text, error, "plain_reply");
      if (deferred) {
        await this.invokeReplyLifecycle(this.onReplyDeliveryDeferred, state, { error });
        return;
      }
      if (obligationId) {
        await this.invokeReplyLifecycle(this.onReplyDeliveryFailed, state, {
          error,
          deliveryUncertain: error?.deliveryUncertain,
        });
        return;
      }
      throw error;
    }
  }

  /**
   * Put the drained leftover batch on the wire as one standalone message.
   *
   * Called only for routes that can send outside a reply window. `sendTextWithRetry`
   * is the same call the normal reply makes, so a failure re-queues the batch with
   * its own retry armed (nothing is lost); if even that fails the prefix is put back
   * so the next flush can still carry it in front of a reply.
   */
  async sendDeferredPrefixAsOwnMessage(state) {
    const text = state.deferredReplyPrefix;
    if (!text) {
      return;
    }
    state.deferredReplyPrefix = "";
    const target = state.replyTarget;
    const payload = {
      userId: target.userId,
      text,
      contextToken: target.contextToken,
      preserveBlock: true,
    };
    applyWeFlowReplyRoute(payload, target);
    try {
      const outcome = await this.sendTextWithRetry(state, payload, { kind: "plain_reply" });
      if (outcome?.status === "sent") {
        console.log(
          `[cyberboss] deferred leftover sent on its own thread=${state.threadId} user=${target.userId}`
        );
        return;
      }
      console.warn(
        `[cyberboss] deferred leftover back in the queue thread=${state.threadId} status=${outcome?.status || "unknown"}`
      );
    } catch (error) {
      state.deferredReplyPrefix = text;
      console.error(
        `[cyberboss] deferred leftover could not be sent thread=${state.threadId}: ${error.message}`
      );
    }
  }

  async sendSystemReply(state, text) {
    const initialTarget = state.replyTarget;
    const payload = {
      userId: initialTarget.userId,
      text,
      contextToken: initialTarget.contextToken,
    };
    applyWeFlowReplyRoute(payload, initialTarget);
    await this.sendTextWithRetry(state, payload, { kind: "system_reply" });
  }

  async sendTextWithRetry(state, payload, { kind }) {
    const initialTarget = state.replyTarget;
    let latestError = null;
    try {
      const result = await this.channelAdapter.sendText(payload);
      return { status: "sent", result };
    } catch (error) {
      latestError = error;
      const retryTarget = this.resolveRetriableReplyTarget(initialTarget, error);
      if (retryTarget) {
        console.warn(
          `[cyberboss] system reply retrying with refreshed context token thread=${state.threadId} user=${retryTarget.userId}`
        );
        try {
          const retryPayload = this.buildRetryPayload(payload, retryTarget);
          const result = await this.channelAdapter.sendText(retryPayload);
          this.rememberSuccessfulReplyTarget(state, retryTarget);
          return { status: "sent", result };
        } catch (retryError) {
          latestError = retryError;
        }
      }
    }

    const contextlessTarget = this.resolveContextlessReplyTarget(initialTarget, latestError);
    if (contextlessTarget) {
      console.warn(
        `[cyberboss] system reply retrying without context token thread=${state.threadId} user=${contextlessTarget.userId}`
      );
      try {
        const retryPayload = this.buildRetryPayload(payload, contextlessTarget);
        retryPayload.omitContextToken = true;
        const result = await this.channelAdapter.sendText(retryPayload);
        this.rememberSuccessfulReplyTarget(state, contextlessTarget);
        return { status: "sent", result };
      } catch (retryError) {
        latestError = retryError;
      }
    }

    if (payload.messageKind === "progress") {
      console.warn(
        `[cyberboss] dropped stale progress reply thread=${state.threadId} user=${initialTarget?.userId || ""}`
      );
      return { status: "dropped_progress", error: latestError };
    }

    const deferred = await this.deferSystemReply(state, payload.text, latestError, kind);
    if (deferred) {
      return { status: "deferred", error: latestError };
    }
    throw latestError;
  }

  async sendMediaFailureNotice(state) {
    const target = state.replyTarget;
    if (!target?.userId) {
      return;
    }
    const payload = {
      userId: target.userId,
      text: "❌ 图片已经生成，但发送到微信失败；原图已保留，可稍后补发。",
      contextToken: target.contextToken,
    };
    applyWeFlowReplyRoute(payload, target);
    await this.channelAdapter.sendText(payload);
  }

  buildRetryPayload(payload, target) {
    const retryPayload = {
      userId: target.userId,
      text: payload.text,
      contextToken: target.contextToken,
    };
    if (payload.preserveBlock) {
      retryPayload.preserveBlock = true;
    }
    if (payload.provider) {
      retryPayload.provider = payload.provider;
    }
    if (payload.messageKind) {
      retryPayload.messageKind = payload.messageKind;
    }
    if (payload.idempotencyKey) {
      retryPayload.idempotencyKey = payload.idempotencyKey;
    }
    applyWeFlowReplyRoute(retryPayload, payload);
    return retryPayload;
  }

  rememberSuccessfulReplyTarget(state, target) {
    // A refreshed/retry target describes a new route, not a new task; keep the
    // turn intent so later progress bubbles still talk about the same work.
    const carryIntent = normalizeTurnIntent(target?.turnIntent)
      || normalizeTurnIntent(state.replyTarget?.turnIntent);
    const normalized = normalizeReplyTarget({ ...target, turnIntent: carryIntent });
    state.replyTarget = normalized;
    if (state.bindingKey) {
      this.replyTargetByBindingKey.set(state.bindingKey, normalized);
    }
  }

  async deferSystemReply(state, text, error, kind = "plain_reply") {
    if (typeof this.onDeferredSystemReply !== "function") {
      return false;
    }
    const target = state?.replyTarget || {};
    // "Certainly not dispatched" is what makes deferring safe: the message never
    // left, so retrying later cannot duplicate it. This used to be gated on the
    // WeFlow UIA bridge alone, so a CUA send that failed for a known reason (window
    // minimized, driver down - both report deliveryUncertain === false) was NOT
    // deferred: the reply was dropped instead of retried. Both desktop providers
    // behave identically here, so both count.
    const desktopProvider = target.provider === "weflow-uia" || target.provider === "wechat-cua";
    const isCertainDesktopSendFailure = desktopProvider && error?.deliveryUncertain === false;
    if (!isSystemReplyContextFailure(error) && !isCertainDesktopSendFailure) {
      return false;
    }
    if (!target.userId || !text) {
      return false;
    }
    try {
      await this.onDeferredSystemReply({
        threadId: state.threadId,
        userId: target.userId,
        text,
        error,
        kind,
        // A retry later has no fresh inbound to rebuild the route from, so the entry
        // itself must carry it: without these the flush can only address the official
        // channel and the WeFlow bridge stays unreachable (measured 2026-09-22: eight
        // replies queued for days because the sender ids never matched).
        provider: target.provider || "",
        contextToken: target.contextToken || "",
        weflowContact: target.weflowContact || "",
        weflowTalker: target.weflowTalker || "",
        weflowExactContact: target.weflowExactContact === true,
      });
      console.warn(
        `[cyberboss] deferred system reply until the next inbound message thread=${state.threadId} user=${target.userId}`
      );
      return true;
    } catch (deferError) {
      console.error(`[cyberboss] failed to defer system reply thread=${state.threadId}: ${deferError.message}`);
      return false;
    }
  }

  async invokeReplyLifecycle(callback, state, payload = {}, { propagate = false } = {}) {
    const obligationId = normalizeText(state?.replyTarget?.replyObligationId);
    if (!obligationId || typeof callback !== "function") {
      return false;
    }
    try {
      await callback({
        replyObligationId: obligationId,
        threadId: normalizeText(state?.threadId),
        turnId: normalizeText(state?.turnId),
        ...payload,
      });
      return true;
    } catch (error) {
      if (propagate) throw error;
      console.error(
        `[cyberboss] reply obligation lifecycle write failed id=${obligationId}: ${error.message}`
      );
      return false;
    }
  }

  async invokeModelCanaryEvent(state, payload = {}) {
    if (!isModelCanaryReplyTarget(state?.replyTarget)
      || typeof this.onModelCanaryEvent !== "function") {
      return { accepted: false, reason: "model_canary_callback_missing" };
    }
    try {
      return await this.onModelCanaryEvent({
        ...payload,
        target: normalizeReplyTarget(state.replyTarget),
        threadId: normalizeText(state.threadId),
        turnId: normalizeText(state.turnId),
      });
    } catch (error) {
      console.error(
        `[cyberboss] model canary lifecycle failed runId=${state.replyTarget.modelCanaryRunId || "(unknown)"}: ${error.message}`
      );
      return { accepted: false, reason: "model_canary_lifecycle_failed" };
    }
  }

  resolveRetriableReplyTarget(currentTarget, error) {
    if (!isSystemReplyContextFailure(error)) {
      return null;
    }
    if (!currentTarget?.userId) {
      return null;
    }
    if (typeof this.channelAdapter.getKnownContextTokens !== "function") {
      return null;
    }
    const tokens = this.channelAdapter.getKnownContextTokens();
    const refreshedContextToken = normalizeText(tokens?.[currentTarget.userId]);
    if (!refreshedContextToken || refreshedContextToken === currentTarget.contextToken) {
      return null;
    }
    return normalizeReplyTarget({
      userId: currentTarget.userId,
      contextToken: refreshedContextToken,
      provider: currentTarget.provider,
      deliveryPolicy: currentTarget.deliveryPolicy,
      replyObligationId: currentTarget.replyObligationId,
    });
  }

  resolveContextlessReplyTarget(currentTarget, error) {
    if (!isSystemReplyContextFailure(error) || !currentTarget?.userId) {
      return null;
    }
    return normalizeReplyTarget({
      userId: currentTarget.userId,
      contextToken: "",
      provider: currentTarget.provider,
      deliveryPolicy: currentTarget.deliveryPolicy,
      replyObligationId: currentTarget.replyObligationId,
    });
  }

  disposeRunState(runKey) {
    const normalizedRunKey = normalizeText(runKey);
    if (!normalizedRunKey) {
      return;
    }
    const state = this.stateByRunKey.get(normalizedRunKey);
    this.cancelOpeningProgress(state);
    this.replyTargetByTurnKey.delete(normalizedRunKey);
    this.stateByRunKey.delete(normalizedRunKey);
  }

  bindQueuedReplyTargetsToActiveThreadRuns(threadId) {
    const queue = this.replyTargetQueueByThreadId.get(threadId);
    if (!Array.isArray(queue) || !queue.length) {
      return;
    }
    const states = [...this.stateByRunKey.values()]
      .filter((state) => state.threadId === threadId && !state.threadReplyTargetAttached)
      .sort((left, right) => left.sequence - right.sequence);
    for (const state of states) {
      const nextTarget = queue.shift();
      if (!nextTarget) {
        break;
      }
      this.applyThreadReplyTarget(state, nextTarget);
    }
    if (queue.length) {
      this.replyTargetQueueByThreadId.set(threadId, queue);
      return;
    }
    this.replyTargetQueueByThreadId.delete(threadId);
  }

  consumeQueuedReplyTarget(threadId) {
    const queue = this.replyTargetQueueByThreadId.get(threadId);
    if (!Array.isArray(queue) || !queue.length) {
      return null;
    }
    const target = queue.shift() || null;
    if (queue.length) {
      this.replyTargetQueueByThreadId.set(threadId, queue);
    } else {
      this.replyTargetQueueByThreadId.delete(threadId);
    }
    return target;
  }

  applyThreadReplyTarget(state, target) {
    state.replyTarget = normalizeReplyTarget(target);
    state.threadReplyTargetAttached = true;
  }

  restoreDeferredReplyPrefix(state) {
    if (!state?.bindingKey || !state.deferredReplyPrefix) {
      return;
    }
    if (!this.deferredReplyPrefixByBindingKey.has(state.bindingKey)) {
      this.deferredReplyPrefixByBindingKey.set(state.bindingKey, state.deferredReplyPrefix);
    }
    state.deferredReplyPrefix = "";
  }

  markAllItemsSent(state) {
    for (const itemId of state.itemOrder) {
      state.sentItemIds.add(itemId);
    }
  }
}

function buildRunKey(threadId, turnId = "") {
  const normalizedThreadId = normalizeText(threadId);
  const normalizedTurnId = normalizeText(turnId);
  return normalizedTurnId
    ? `${normalizedThreadId}:${normalizedTurnId}`
    : `${normalizedThreadId}:pending`;
}

function buildReplyText(state, { completedOnly }) {
  const parts = [];
  for (const itemId of state.itemOrder) {
    const item = state.items.get(itemId);
    if (!item) {
      continue;
    }

    const sourceText = completedOnly
      ? (item.completed ? item.completedText : "")
      : (item.completed ? item.completedText : item.currentText);
    const normalized = trimOuterBlankLines(sourceText);
    if (normalized) {
      parts.push(normalized);
    }
  }
  return parts.join("\n\n");
}

function collectPendingReplyDeliveries(state, { force }) {
  const pending = [];
  for (const itemId of state.itemOrder) {
    if (state.sentItemIds.has(itemId)) {
      continue;
    }
    const item = state.items.get(itemId);
    if (!item) {
      continue;
    }
    if (item.kind === "media") {
      if (item.completed && item.filePath) {
        pending.push({
          itemId,
          kind: "media",
          mediaKind: item.mediaKind,
          filePath: item.filePath,
          mimeType: item.mimeType,
          sha256: item.sha256,
          idempotencyKey: item.idempotencyKey,
        });
      }
      continue;
    }
    const sourceText = resolvePlainReplySourceText(item, force);
    if (!sourceText) {
      continue;
    }
    const structuredAction = classifyReplyItemSourceText(sourceText);
    const messageKind = normalizeMessagePhase(item.phase) === "commentary" ? "progress" : "";
    if (structuredAction) {
      pending.push(buildActionDelivery(itemId, sourceText, structuredAction, messageKind));
      continue;
    }
    const plainText = markdownToPlainText(sourceText);
    const sanitizedText = sanitizeReplyText(plainText);
    if (!sanitizedText) {
      continue;
    }
    pending.push({ itemId, kind: "plain", text: sanitizedText, messageKind });
  }
  return pending;
}

function resolvePlainReplySourceText(item, force) {
  if (!item || typeof item !== "object") {
    return "";
  }
  if (item.completed) {
    return trimOuterBlankLines(item.completedText || item.currentText || "");
  }
  if (!force) {
    return "";
  }
  return trimOuterBlankLines(item.currentText || "");
}

function buildEffectiveReplyText(deferredPrefix, replyText) {
  const prefix = trimOuterBlankLines(normalizeLineEndings(deferredPrefix));
  const body = trimOuterBlankLines(normalizeLineEndings(replyText));
  if (prefix && body) {
    return `${prefix}\n\n${CURRENT_REPLY_HEADER}\n${body}`;
  }
  return prefix || body;
}

function markdownToPlainText(text) {
  let result = normalizeLineEndings(text);
  result = result.replace(/```([^\n]*)\n?([\s\S]*?)```/g, (_, language, code) => {
    const label = String(language || "").trim();
    const body = indentBlock(String(code || ""));
    return label ? `\n${label}:\n${body}\n` : `\nCode:\n${body}\n`;
  });
  result = result.replace(/```([^\n]*)\n?([\s\S]*)$/g, (_, language, code) => {
    const label = String(language || "").trim();
    const body = indentBlock(String(code || ""));
    return label ? `\n${label}:\n${body}\n` : `\nCode:\n${body}\n`;
  });
  result = result.replace(/!\[[^\]]*]\([^)]*\)/g, "");
  result = result.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  result = result.replace(/`([^`]+)`/g, "$1");
  result = result.replace(/^#{1,6}\s*(.+)$/gm, "$1");
  result = result.replace(/\*\*([^*]+)\*\*/g, "$1");
  result = result.replace(/\*([^*]+)\*/g, "$1");
  result = result.replace(/^>\s?/gm, "> ");
  result = result.replace(/^\|[\s:|-]+\|$/gm, "");
  result = result.replace(/^\|(.+)\|$/gm, (_, inner) =>
    String(inner || "").split("|").map((cell) => cell.trim()).join("  ")
  );
  // Keep up to two blank lines (3 newlines). Collapsing to a single blank line made
  // multi-paragraph replies read as one wall of text in WeChat.
  result = result.replace(/\n{4,}/g, "\n\n\n");
  return trimOuterBlankLines(result);
}

function appendStreamingText(current, next) {
  const base = String(current || "");
  const incoming = String(next || "");
  if (!incoming) {
    return base;
  }
  if (!base) {
    return incoming;
  }
  if (base.endsWith(incoming)) {
    return base;
  }
  if (incoming.startsWith(base)) {
    return incoming;
  }

  const maxOverlap = Math.min(base.length, incoming.length);
  for (let size = maxOverlap; size > 0; size -= 1) {
    if (base.slice(-size) === incoming.slice(0, size)) {
      return `${base}${incoming.slice(size)}`;
    }
  }

  return `${base}${incoming}`;
}

function indentBlock(text) {
  const normalized = trimOuterBlankLines(normalizeLineEndings(text));
  if (!normalized) {
    return "";
  }
  return normalized.split("\n").map((line) => `    ${line}`).join("\n");
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeCallback(value) {
  return typeof value === "function" ? value : null;
}

function normalizePositiveIntegerText(value) {
  const text = typeof value === "string" || typeof value === "number"
    ? String(value).trim()
    : "";
  try {
    return /^\d+$/.test(text) && BigInt(text) > 0n ? BigInt(text).toString() : "";
  } catch {
    return "";
  }
}

/**
 * The desktop route (a UI-driven personal account), as opposed to the official bot
 * channel. What matters here is not which driver runs it but a property they share:
 * it needs no reply window, which is what decides whether a leftover batch can be
 * sent as a message of its own.
 *
 * This used to name the WeFlow UIA bridge alone. When the channel moved to Cua the
 * predicate stopped matching the provider that was actually in use, so a deferred
 * prefix was never attached on the new path (the same migration miss as the reply
 * route, the inbound ack and the deferral gate - this is the fourth).
 */
function isDesktopReplyTarget(target) {
  const provider = normalizeText(target?.provider);
  return provider === "weflow-uia" || provider === "wechat-cua" || provider === "wechat-db";
}

/**
 * Providers this delivery path knows how to route to, besides the default.
 *
 * A missing `provider` on a payload means "the official iLink channel", so any
 * other channel has to be named explicitly. Only `weflow-uia` used to be copied:
 * a `wechat-cua` target therefore reached `channelAdapter.sendText` with no
 * provider, fell through to the official API, and was addressed with a WeChat
 * DISPLAY NAME as the recipient - `sendMessage ret=-3 errmsg=invalid arguments`.
 * The turn had run, the answer existed, and it went nowhere (measured 2026-10-01,
 * the first complete CUA turn).
 */
const REPLY_ROUTE_PROVIDERS = new Set(["weflow-uia", "wechat-cua", "wechat-db"]);

function applyWeFlowReplyRoute(payload, target) {
  const provider = normalizeText(target?.provider);
  if (REPLY_ROUTE_PROVIDERS.has(provider)) {
    payload.provider = provider;
  }
  for (const key of ["weflowContact", "weflowTalker"]) {
    const value = normalizeText(target?.[key]);
    if (value) {
      payload[key] = value;
    }
  }
  if (target?.weflowExactContact === true) {
    payload.weflowExactContact = true;
  }
  return payload;
}

function normalizeReplyTarget(target) {
  if (!target?.userId) {
    return null;
  }
  const normalized = {
    userId: String(target.userId).trim(),
    contextToken: normalizeText(target.contextToken),
    provider: normalizeText(target.provider),
  };
  const deliveryPolicy = normalizeText(target.deliveryPolicy);
  if (deliveryPolicy) {
    normalized.deliveryPolicy = deliveryPolicy;
  }
  const replyObligationId = normalizeText(target.replyObligationId);
  if (replyObligationId) {
    normalized.replyObligationId = replyObligationId;
  }
  const turnIntent = normalizeTurnIntent(target.turnIntent);
  if (turnIntent) {
    normalized.turnIntent = turnIntent;
  }
  for (const key of [
    "modelCanaryRunId",
    "modelCanaryNonce",
    "modelCanaryObligationFingerprint",
    "modelCanaryExecutionPolicy",
    "weflowContact",
    "weflowTalker",
    "messageKind",
    "idempotencyKey",
    "canonicalText",
  ]) {
    const value = normalizeText(target[key]);
    if (value) normalized[key] = value;
  }
  if (target.weflowExactContact === true) normalized.weflowExactContact = true;
  const desktopInputLease = normalizeDesktopInputLease(target.desktopInputLease);
  if (desktopInputLease) normalized.desktopInputLease = desktopInputLease;
  const requireDesktopIdleSeconds = normalizePositiveInteger(target.requireDesktopIdleSeconds);
  if (requireDesktopIdleSeconds) normalized.requireDesktopIdleSeconds = requireDesktopIdleSeconds;
  return normalized;
}

function normalizeDesktopInputLease(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return {
    version: Number(raw.version),
    mode: normalizeText(raw.mode),
    runId: normalizeText(raw.runId).toLowerCase(),
    nonce: normalizeText(raw.nonce).toLowerCase(),
    targetFingerprint: normalizeText(raw.targetFingerprint).toLowerCase(),
    replyIdempotencyKey: normalizeText(raw.replyIdempotencyKey),
    expiresAt: normalizeText(raw.expiresAt),
    token: normalizeText(raw.token).toLowerCase(),
  };
}

function constrainReplyTargetForBinding(target, linked) {
  const normalized = normalizeReplyTarget(target);
  if (isModelCanaryBinding(linked) && !isModelCanaryReplyTarget(normalized)) {
    return null;
  }
  return normalized;
}

function isModelCanaryBinding(linked) {
  return normalizeText(linked?.senderId).startsWith("cyberboss-model-canary:");
}

function isModelCanaryReplyTarget(target) {
  return target?.deliveryPolicy === MODEL_CANARY_DELIVERY_POLICY;
}

function normalizePositiveInteger(value) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : 0;
}

function resolveModelCanaryFinalText(state) {
  const items = (Array.isArray(state?.itemOrder) ? state.itemOrder : [])
    .map((itemId) => state.items?.get?.(itemId))
    .filter((item) => item?.kind !== "media" && item?.completed === true);
  const explicitFinal = items
    .filter((item) => normalizeMessagePhase(item.phase) === "final_answer")
    .map((item) => trimOuterBlankLines(item.completedText || item.currentText))
    .filter(Boolean);
  if (explicitFinal.length) return explicitFinal.join("\n\n");
  return items
    .filter((item) => normalizeMessagePhase(item.phase) !== "commentary")
    .map((item) => trimOuterBlankLines(item.completedText || item.currentText))
    .filter(Boolean)
    .join("\n\n");
}

function normalizeLineEndings(value) {
  return String(value || "").replace(/\r\n/g, "\n");
}

function trimOuterBlankLines(text) {
  return String(text || "")
    .replace(/^\s*\n+/g, "")
    .replace(/\n+\s*$/g, "");
}

function sanitizeReplyText(plainReplyText) {
  const normalized = normalizeLineEndings(String(plainReplyText || ""));
  if (!normalized) {
    return "";
  }
  const protocolSanitized = sanitizeProtocolLeakText(normalized);
  return trimOuterBlankLines(protocolSanitized.text || "");
}

function resolveSystemReplyDelivery(replyText, policy = createSystemReplyPolicy("")) {
  const normalized = normalizeLineEndings(String(replyText || "")).trim();
  if (!normalized) {
    return { kind: "invalid", reason: "final reply is empty" };
  }

  const source = normalizeSystemReplySource(normalized);
  if (source.requiresStructuredAction || source.text.startsWith("{")) {
    return resolveSystemReplyAction(source.text);
  }

  if (!policy.allowPlainTextSendMessage) {
    return { kind: "invalid", reason: "final reply is not a JSON object" };
  }

  return resolvePlainTextSystemReply(source.text, policy);
}

function resolveSystemReplyAction(candidate) {
  const parsed = tryParseJson(candidate);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    return { kind: "invalid", reason: "final reply is not a JSON object" };
  }

  const action = normalizeSystemActionName(parsed.action || parsed.cyberboss_action);
  if (action === "silent") {
    return { kind: "silent" };
  }
  if (action !== "send_message") {
    return { kind: "invalid", reason: "unsupported action" };
  }

  const message = sanitizeProtocolLeakText(normalizeLineEndings(String(parsed.message || parsed.text || ""))).text.trim();
  if (!message) {
    return { kind: "invalid", reason: "send_message requires a non-empty message" };
  }

  return { kind: "send_message", message };
}

function normalizeSystemReplySource(replyText) {
  const normalized = normalizeLineEndings(String(replyText || "")).trim();
  const unfenced = unwrapJsonCodeFence(normalized);
  if (unfenced) {
    return {
      text: unfenced.replace(/^json\s*:\s*/i, "").trim(),
      requiresStructuredAction: true,
    };
  }
  const strippedJsonPrefix = normalized.replace(/^json\s*:\s*/i, "").trim();
  return {
    text: strippedJsonPrefix,
    requiresStructuredAction: strippedJsonPrefix !== normalized,
  };
}

function resolvePlainTextSystemReply(replyText, policy) {
  const message = sanitizePlainTextSystemReply(replyText, policy);
  if (!message) {
    return { kind: "invalid", reason: "plain text system reply is unsafe" };
  }
  return { kind: "send_message", message };
}

function sanitizePlainTextSystemReply(replyText, policy) {
  const normalized = trimOuterBlankLines(normalizeLineEndings(replyText));
  if (!normalized) {
    return "";
  }
  if (normalized.length > policy.maxPlainTextLength) {
    return "";
  }
  if (normalized.split("\n").length > policy.maxPlainTextLines) {
    return "";
  }
  if (containsPlainTextSystemHazard(normalized)) {
    return "";
  }
  return sanitizeReplyText(normalized);
}

function containsPlainTextSystemHazard(text) {
  const normalized = normalizeLineEndings(String(text || "")).trim();
  if (!normalized) {
    return true;
  }
  return /```/.test(normalized)
    || /^\s*[\[{]/.test(normalized)
    || /(?:^|\n)\s*(?:analysis|commentary|final)\s+to=/i.test(normalized)
    || /\b(?:tool_use|tool_result|function_call|mcp__|exec_command|apply_patch|read_mcp_resource)\b/i.test(normalized)
    || /(?:^|\n)\s*(?:\{|\[).*"(?:action|cyberboss_action|tool|toolName|tool_name)"\s*:/i.test(normalized);
}

function createSystemReplyPolicy(runtimeId) {
  const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
  /*
   * System/check-in turns are intentionally stricter than normal WeChat replies.
   * The stable protocol is one JSON action object: {"action":"silent"} or
   * {"action":"send_message","message":"..."}. JSON may be wrapped in a pure
   * ```json fence or prefixed with "json:" because those are presentation
   * wrappers around the same object, not alternate meanings.
   *
   * Codex must stay JSON-only: its streaming item protocol has historically been
   * able to expose tool/protocol fragments as assistant text, so plain system
   * text is not trusted. Claude Code is different in this bridge: tool use,
   * thinking, and assistant text are non-deliverable events, and WeChat receives
   * only the final result event. For claudecode only, a short natural final text
   * with no code fence, JSON/action fragment, tool marker, or protocol marker is
   * treated as send_message so random check-ins do not disappear when the model
   * forgets the JSON wrapper.
   */
  return {
    runtimeId: normalizedRuntimeId,
    allowPlainTextSendMessage: normalizedRuntimeId === "claudecode",
    maxPlainTextLength: 280,
    maxPlainTextLines: 3,
  };
}

function classifyReplyItemSourceText(replyText) {
  const normalized = normalizeLineEndings(String(replyText || "")).trim();
  if (!normalized) {
    return null;
  }
  const unfenced = unwrapJsonCodeFence(normalized) || normalized;
  const stripped = unfenced.replace(/^json\s*:\s*/i, "").trim();
  const candidate = extractSystemActionJsonCandidate(stripped) || (stripped.startsWith("{") ? stripped : "");
  if (!candidate) {
    return null;
  }
  if (candidate !== stripped) {
    return null;
  }
  return resolveSystemReplyAction(candidate);
}

function unwrapJsonCodeFence(text) {
  const match = String(text || "").trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? String(match[1] || "").trim() : "";
}

function buildActionDelivery(itemId, sourceText, action, messageKind = "") {
  if (!action || typeof action !== "object") {
    return null;
  }
  if (action.kind === "silent") {
    return { itemId, kind: "silent", sourceText, messageKind };
  }
  if (action.kind === "send_message") {
    return { itemId, kind: "action", sourceText, message: action.message, messageKind };
  }
  return {
    itemId,
    kind: "invalid_action",
    sourceText,
    reason: action.reason || "invalid structured action",
    messageKind,
  };
}

function buildDeliveryPreviewText(delivery) {
  if (!delivery || typeof delivery !== "object") {
    return "";
  }
  if (delivery.kind === "action") {
    return delivery.message || "";
  }
  if (delivery.kind === "plain") {
    return delivery.text || "";
  }
  return "";
}

function normalizeSystemActionName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
}

// Tools that are quick read-only inspection rather than work worth narrating.
// Announcing every "read" turned one question into four chat messages.
const QUIET_TOOL_TYPES = new Set([
  "read",
  "grep",
  "glob",
  "list",
  "ls",
  "cat",
  "search_files",
  "view",
  "inspect",
  "read_file",
  "list_dir",
  "list_files",
  "ops_inspect_local_file",
  "ops_glob",
  "ops_grep",
]);

const PROGRESS_TOOL_RULES = [
  {
    pattern: /send[_-]?file|upload|attach|channel[_-]?send[_-]?file/,
    ongoing: "在发文件",
    first: "我先把文件发你",
  },
  { pattern: /sticker|emoji/, ongoing: "在找表情", first: "我先找个表情" },
  { pattern: /memory|remember|forget|diary|journal/, ongoing: "在记一下", first: "我先记一下" },
  { pattern: /timeline|schedule|reminder|checkin/, ongoing: "在整理时间线", first: "我先整理一下时间线" },
  { pattern: /web[_-]?search|search[_-]?web|search/, ongoing: "在查资料", first: "我先查一下资料" },
  { pattern: /web[_-]?fetch|fetch|open[_-]?url|browser|playwright|http/, ongoing: "在打开链接", first: "我先打开这个链接" },
  { pattern: /apply[_-]?patch|edit|write|create[_-]?file|patch|replace/, ongoing: "在改文件", first: "我先改一处文件" },
  {
    pattern: /apk|dex|smali|frida|ida|radare|r2|seep|ghidra|objdump|strings|decompil|reverse|binary|elf|macho|sample|malware/,
    ongoing: "在分析文件",
    first: "我先看一下这个文件",
  },
  { pattern: /image|vision|ocr|video|audio|transcri|media/, ongoing: "在看素材", first: "我先看一下素材" },
  {
    pattern: /pwsh|powershell|bash|shell|terminal|exec|command|run[_-]?code|ops_bash|process|cmd/,
    ongoing: "在跑一条命令",
    first: "我先跑一条命令",
    allowDetail: true,
  },
];

const TEST_COMMAND_RE = /(?:^|\s)(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|node\s+--test\b|pytest\b|jest\b|vitest\b|go\s+test\b|cargo\s+test\b/i;
const GIT_INSPECT_RE = /(?:^|\s)git\s+(?:status|diff|log|show)\b/i;
const INSTALL_COMMAND_RE = /(?:^|\s)(?:npm|pnpm|yarn)\s+(?:install|add|i)\b/i;

/**
 * Turn one tool event into a sentence a person would send, or null when the
 * call is routine inspection that does not deserve a bubble.
 */
function resolveToolActivity(payload) {
  const toolType = normalizeText(payload?.toolType);
  const toolKey = normalizeToolKey(toolType);
  const command = normalizeText(payload?.command);
  if (!toolKey && !pickChineseDescription(payload?.toolDescription)) {
    return null;
  }
  if (toolKey && QUIET_TOOL_TYPES.has(toolKey)) {
    return null;
  }

  if (TEST_COMMAND_RE.test(command)) {
    return { ongoing: "在跑测试", first: "我先跑一下测试", allowDetail: false };
  }
  if (INSTALL_COMMAND_RE.test(command)) {
    return { ongoing: "在装依赖", first: "我先装一下依赖", allowDetail: false };
  }
  if (GIT_INSPECT_RE.test(command)) {
    return { ongoing: "在看一下改动", first: "我先看一下现在的改动", allowDetail: false };
  }
  for (const rule of PROGRESS_TOOL_RULES) {
    if (rule.pattern.test(toolKey)) {
      return {
        ongoing: rule.ongoing,
        first: rule.first,
        allowDetail: rule.allowDetail === true,
      };
    }
  }

  const description = pickChineseDescription(payload?.toolDescription);
  if (description) {
    return {
      ongoing: description.startsWith("在") ? description : "在" + description,
      first: description.startsWith("先") ? description : "我先" + description,
      allowDetail: false,
    };
  }
  return null;
}

function buildToolProgressText(payload, { first = false } = {}) {
  const activity = resolveToolActivity(payload);
  if (!activity) {
    return "";
  }
  const base = first ? activity.first : activity.ongoing;
  if (!activity.allowDetail) {
    return base;
  }
  const detail = pickReadableCommand(payload) || pickChineseDescription(payload?.toolDescription);
  return detail ? base + "：" + detail : base;
}

function normalizeToolKey(value) {
  return normalizeText(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function pickChineseDescription(value) {
  const text = normalizeText(value).replace(/\s+/gu, " ");
  if (!text || !/[\u4e00-\u9fff]/u.test(text)) {
    return "";
  }
  // A description is model-authored prose, but it can still carry a path or a
  // URL. Progress is not the place for internal locations.
  if (/[\\/]|[A-Za-z]:|https?:/i.test(text)) {
    return "";
  }
  return clipProgressSegment(text, 40);
}

/**
 * A short command is useful context ("npm test", "git status"); a long one is
 * the wall of text this change exists to remove. Anything with paths, shell
 * operators, or code punctuation is treated as internal and omitted.
 */
function pickReadableCommand(payload) {
  const toolType = normalizeText(payload?.toolType);
  let command = normalizeText(payload?.command).replace(/\s+/gu, " ").trim();
  if (!command) {
    return "";
  }
  const prefix = toolType + ":";
  if (toolType && command.toLowerCase().startsWith(prefix.toLowerCase())) {
    command = command.slice(prefix.length).trim();
  }
  if (!command || command.toLowerCase() === toolType.toLowerCase()) {
    return "";
  }
  if ([...command].length > PROGRESS_DETAIL_MAX_CHARS) {
    return "";
  }
  if (/[\n\r{}\x60$|;&<>]/.test(command)) {
    return "";
  }
  if (/[\\/]/.test(command)) {
    return "";
  }
  if (/[=()[\]]/.test(command)) {
    return "";
  }
  if (command.split(/\s+/).length > 4) {
    return "";
  }
  return command;
}

/** Strip a prefix the model may have copied from the old implementation. */
function normalizeProgressNarration(text) {
  return normalizeLineEndings(String(text || ""))
    .replace(/^\s*【\s*进度\s*】\s*/u, "")
    .replace(/^\s*\[\s*进度\s*\]\s*/u, "")
    .replace(/^\s*进度\s*[：:]\s*/u, "")
    .trim();
}

/**
 * One bubble should carry one thought. Blank-line paragraphs are separate
 * bubbles (at most two); single line breaks become spaces so a paragraph stays
 * one readable line.
 */
function splitProgressSegments(text) {
  const normalized = normalizeProgressNarration(text);
  const fence = String.fromCharCode(96, 96, 96);
  if (!normalized || normalized.includes(fence)) {
    return [];
  }
  const paragraphs = normalized
    .split(/\n{2,}/u)
    .map((paragraph) => paragraph.replace(/\s*\n+\s*/gu, " ").trim())
    .filter(Boolean);
  if (!paragraphs.length) {
    return [];
  }
  const segments = paragraphs.length <= MAX_PROGRESS_SEGMENTS_PER_REPLY
    ? paragraphs
    : [
      paragraphs.slice(0, MAX_PROGRESS_SEGMENTS_PER_REPLY - 1).join(" "),
      paragraphs.slice(MAX_PROGRESS_SEGMENTS_PER_REPLY - 1).join(" "),
    ];
  return segments.map((segment) => clipProgressSegment(segment)).filter(Boolean);
}

function clipProgressSegment(value, maxChars = PROGRESS_SEGMENT_MAX_CHARS) {
  const text = String(value || "").replace(/\s+/gu, " ").trim();
  if (!text) {
    return "";
  }
  const chars = [...text];
  if (chars.length <= maxChars) {
    return text;
  }
  const head = chars.slice(0, maxChars).join("");
  const boundary = Math.max(
    head.lastIndexOf("。"),
    head.lastIndexOf("！"),
    head.lastIndexOf("？"),
    head.lastIndexOf("；"),
    head.lastIndexOf("，")
  );
  const clipped = boundary >= Math.floor(maxChars * 0.6) ? head.slice(0, boundary + 1) : head;
  return clipped + "…";
}

function normalizeProgressDedupeKey(text) {
  return String(text || "")
    .replace(/\s+/gu, "")
    // The first bubble of a turn says "我先…", later ones say "在…". Both
    // describe the same activity, so the prefix must not defeat dedupe.
    .replace(/^(?:我先|在)/u, "")
    .replace(/[。！？，、；：…]/gu, "")
    .toLowerCase()
    .slice(0, 200);
}

function normalizeMessagePhase(value) {
  const normalized = normalizeText(value).toLowerCase();
  return normalized === "commentary" || normalized === "final_answer"
    ? normalized
    : "";
}

function normalizeRuntimeId(value) {
  return String(value || "").trim().toLowerCase();
}

function tryParseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function extractSystemActionJsonCandidate(text) {
  const normalized = normalizeLineEndings(String(text || "")).trim();
  if (!normalized || !normalized.endsWith("}")) {
    return "";
  }
  if (normalized.startsWith("{")) {
    return normalized;
  }
  for (let index = normalized.lastIndexOf("{"); index >= 0; index = normalized.lastIndexOf("{", index - 1)) {
    const candidate = normalized.slice(index).trim();
    if (!candidate.startsWith("{") || !candidate.endsWith("}")) {
      continue;
    }
    const parsed = tryParseJson(candidate);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
      continue;
    }
    if ("action" in parsed || "cyberboss_action" in parsed) {
      return candidate;
    }
  }
  return "";
}

function isSystemReplyContextFailure(error) {
  const message = String(error?.message || "");
  const ret = normalizeNumericErrorCode(error?.ret);
  const errcode = normalizeNumericErrorCode(error?.errcode);
  return ret === -2
    || errcode === -2
    || message.includes("sendMessage ret=-2")
    || message.includes("errcode=-2");
}

function normalizeNumericErrorCode(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

module.exports = { StreamDelivery };
