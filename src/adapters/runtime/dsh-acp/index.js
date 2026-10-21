"use strict";

/**
 * ACP runtime adapter: one DSH session per chat window, resumable across restarts.
 *
 * The sdk-surface adapter (`runtime/dsh`) mints a random session id per runtime
 * process, because `dsh-sdk-app` cannot re-attach to a session that a previous
 * process created. This adapter drives `dsh --profile acp` instead, which
 * advertises `sessionCapabilities {close, list, resume}`, so a conversation keeps
 * one session id for its whole life: the id is stored per window, `session/resume`
 * brings the log back after a restart, and the transcript survives.
 *
 * Two more differences are worth naming, because they change behaviour rather
 * than plumbing:
 *  - approvals arrive as an ACP *request* (`session/request_permission`) which this
 *    client must answer, so `respondApproval` finally has a real path (the sdk
 *    surface could only report `false`);
 *  - cancellation is `session/cancel`, which ends one turn instead of killing the
 *    whole workspace runtime and abandoning its other turns.
 */

const path = require("node:path");
const fs = require("node:fs");

const { AcpRpcClient } = require("./rpc-client");
const {
  AcpTurnMapper,
  buildPermissionResponse,
  mapPermissionDecision,
  mapPermissionRequest,
  selectPermissionOption,
} = require("./events");
const { SessionStore } = require("../codex/session-store");
const { buildOpeningTurnText, buildInstructionRefreshText, instructionVersionKey } = require("../shared-instructions");

/**
 * Re-inject a thread's instructions at most once per this many turns even when the file has not
 * changed: a long thread drifts once the opening block falls out of the model's context, and the
 * cost of the reminder is one prompt prefix.
 */
const INSTRUCTION_REINJECT_EVERY_TURNS = 20;
const { resolveDshBin, isSupportedImageMime, imageMimeForPath, resolveAcpModelPatchPath } = require("../dsh");
const {
  MODEL_CANARY_EXECUTION_POLICY,
} = require("../../../integrations/weflow-model-canary");

const RUNTIME_ID = "dsh-acp";
const TURN_START_TIMEOUT_MS = 120_000;
/** How long an approval request may wait for a human before it fails closed. */
const APPROVAL_TIMEOUT_MS = 10 * 60_000;
/**
 * ACP refuses a second `session/prompt` while one is in flight for the same
 * session. `withSessionLock` serialises this process, so a refusal here means the
 * busy turn belongs to somebody else: most often an orphan left by the previous
 * bridge process dying mid-turn, which nothing will ever finish.
 *
 * Measured 2026-10-20: the resumed session stayed busy, every WeChat message was
 * answered with `❌ Request failed Invalid params: a prompt is already in flight
 * for this session`, the pending-inbound queue retried on a backoff and the chat
 * was effectively mute for as long as the orphan lived. The turn must instead wait
 * the refusal out, and once the wait proves nobody is home, cancel the orphan and
 * take the session back.
 */
const PROMPT_BUSY_RETRY_BASE_MS = 2_000;
const PROMPT_BUSY_RETRY_MAX_MS = 30_000;
/** Total time one turn may spend waiting for a foreign in-flight turn. */
const PROMPT_BUSY_WAIT_MS = 10 * 60_000;
/** How long the session may stay busy before the turn is treated as an orphan. */
const PROMPT_BUSY_CANCEL_AFTER_MS = 60_000;

function isPromptInFlightError(error) {
  return /a prompt is already in flight/i.test(String(error?.message || ""));
}

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  });
}

/**
 * Submit one prompt, waiting out an in-flight turn owned by another client.
 *
 * A cancel is sent exactly once and only after the busy state has outlived any
 * plausible running turn: this process holds the session's prompt lock, so a
 * healthy sequential design can never observe its own turn as in flight here.
 */
async function promptWaitingForBusySession(record, sessionId, blocks) {
  const budget = record.promptBusyWait || {};
  const waitMs = positiveNumber(budget.waitMs, PROMPT_BUSY_WAIT_MS);
  const cancelAfterMs = positiveNumber(budget.cancelAfterMs, PROMPT_BUSY_CANCEL_AFTER_MS);
  const baseMs = positiveNumber(budget.baseMs, PROMPT_BUSY_RETRY_BASE_MS);
  const maxMs = positiveNumber(budget.maxMs, PROMPT_BUSY_RETRY_MAX_MS);
  const startedAtMs = Date.now();
  let attempt = 0;
  let cancelSent = false;
  for (;;) {
    try {
      return await record.client.prompt(sessionId, blocks);
    } catch (error) {
      if (!isPromptInFlightError(error)) {
        throw error;
      }
      attempt += 1;
      const nowMs = Date.now();
      const waitedMs = nowMs - startedAtMs;
      if (waitedMs >= waitMs) {
        console.error(
          `[cyberboss] dsh-acp session still busy after ${waitedMs}ms; giving up session=${sessionId}`
        );
        throw error;
      }
      if (!cancelSent
        && waitedMs >= cancelAfterMs
        && typeof record.client.notify === "function") {
        cancelSent = true;
        try {
          record.client.notify("session/cancel", { sessionId });
          console.warn(
            `[cyberboss] dsh-acp cancelled an orphan in-flight turn session=${sessionId} `
            + `afterMs=${waitedMs}`
          );
        } catch (cancelError) {
          console.error(
            `[cyberboss] dsh-acp orphan cancel failed session=${sessionId}: `
            + `${cancelError instanceof Error ? cancelError.message : String(cancelError)}`
          );
        }
      }
      if (attempt === 1) {
        console.warn(
          `[cyberboss] dsh-acp session busy; waiting for the in-flight turn session=${sessionId}`
        );
      }
      await sleep(Math.min(maxMs, baseMs * (2 ** Math.min(5, attempt - 1))));
    }
  }
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function resolveAttachmentLimitsPatchPath() {
  const candidate = path.join(__dirname, "..", "dsh", "attachment-limits.patch.yml");
  return fs.existsSync(candidate) ? candidate : "";
}

/**
 * Overlays handed to every ACP runtime this adapter spawns.
 *
 * A missing overlay is fatal rather than degraded (cordis resolves an insert name
 * relative to the profile directory and exits 5), so both paths are checked here
 * and pinned against the repository by tests.
 */
function resolvePatchPaths() {
  const candidates = [
    resolveAttachmentLimitsPatchPath(),
    resolveAcpModelPatchPath(),
  ];
  return candidates.filter((candidate) => candidate && fs.existsSync(candidate));
}

/**
 * Point one session at the configured provider/model when it still carries another.
 *
 * ACP stores the model **per session**, so a session created before the profile was
 * pinned to the image-capable model keeps the old one and every image turn fails
 * with `model "deepseek-v4-flash" does not declare image input` — even though the
 * connection now advertises `promptCapabilities.image: true` (measured 2026-09-30).
 * The option value is the JSON array `["<provider>","<model>"]` that ACP advertises.
 *
 * Best effort by design: an agent that offers no model option, or a value it does
 * not list, leaves the session as it is rather than failing the turn.
 */
async function alignSessionModel(record, sessionId, { model: configuredModel = "", provider: configuredProvider = "" } = {}) {
  const model = normalizeText(configuredModel);
  const provider = normalizeText(configuredProvider);
  if (!model || !provider) {
    return false;
  }
  const client = record?.client;
  if (typeof client?.getSessionConfigOptions !== "function"
    || typeof client?.setSessionConfigOption !== "function") {
    return false;
  }
  try {
    const options = client.getSessionConfigOptions(sessionId);
    const modelOption = (Array.isArray(options) ? options : []).find(
      (option) => normalizeText(option?.id) === "model" || normalizeText(option?.category) === "model",
    );
    if (!modelOption) {
      return false;
    }
    const wanted = JSON.stringify([provider, model]);
    if (normalizeText(modelOption.currentValue) === wanted) {
      return false;
    }
    const offered = collectSelectValues(modelOption);
    if (offered.length && !offered.includes(wanted)) {
      console.warn(
        `[cyberboss] dsh-acp session ${sessionId} model option does not offer ${wanted}; leaving it as ${modelOption.currentValue}`,
      );
      return false;
    }
    await client.setSessionConfigOption(sessionId, normalizeText(modelOption.id) || "model", wanted);
    console.log(`[cyberboss] dsh-acp session ${sessionId} model aligned to ${provider}/${model}`);
    return true;
  } catch (error) {
    console.warn(
      `[cyberboss] dsh-acp could not align the session model (${error?.message || error}); the turn continues on the session's own model`,
    );
    return false;
  }
}

function collectSelectValues(option) {
  const values = [];
  for (const entry of Array.isArray(option?.options) ? option.options : []) {
    if (Array.isArray(entry?.options)) {
      for (const nested of entry.options) {
        const value = normalizeText(nested?.value);
        if (value) values.push(value);
      }
      continue;
    }
    const value = normalizeText(entry?.value);
    if (value) values.push(value);
  }
  return values;
}

/**
 * The profile's own approval policy is read from this variable; `ask` is what makes
 * the agent send `session/request_permission` at all. An access mode of
 * `full-access` means the operator asked for no prompts, so it maps to `never`.
 */
function resolveAcpPermissionMode(config = {}) {
  const accessMode = normalizeText(config.codexAccessMode) || normalizeText(config.accessMode);
  return accessMode === "full-access" ? "danger-full-access" : "workspace-write";
}

function createDshAcpRuntimeAdapter(config = {}, deps = {}) {
  // Injectable so a test can drive the adapter's decisions without a runtime
  // process; production always spawns the real ACP client.
  const createClient = typeof deps.createClient === "function"
    ? deps.createClient
    : (options) => new AcpRpcClient(options);
  const sessionStore = new SessionStore({
    filePath: config.dshSessionsFile || config.sessionsFile,
    runtimeId: RUNTIME_ID,
  });
  const configuredModel = normalizeText(config.dshModel) || normalizeText(config.model);
  const configuredProvider = normalizeText(config.dshProvider) || normalizeText(config.modelProvider);
  const patchPaths = resolvePatchPaths();

  const eventListeners = new Set();
  const runtimes = new Map();
  let readyState = null;
  let closed = false;

  function emit(event) {
    for (const listener of eventListeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must not take the turn down with it.
      }
    }
  }

  function emitAll(events) {
    for (const event of events) {
      emit(event);
    }
  }

  function ensureRuntime(workspaceRoot) {
    const normalizedRoot = normalizeText(workspaceRoot) || config.workspaceRoot || process.cwd();
    try {
      fs.mkdirSync(normalizedRoot, { recursive: true });
    } catch (error) {
      console.warn(
        `[cyberboss] dsh-acp workspace root could not be created (${normalizedRoot}): ${error?.message || error}`,
      );
    }
    const existing = runtimes.get(normalizedRoot);
    if (existing && existing.client.isRunning()) {
      return existing;
    }
    if (existing) {
      existing.client.kill();
      runtimes.delete(normalizedRoot);
    }

    const client = createClient({
      dshBin: resolveDshBin(config),
      cwd: normalizedRoot,
      patchPaths,
      env: { DSH_PERMISSION_MODE: resolveAcpPermissionMode(config) },
      initializeTimeoutMs: config.dshInitializeTimeoutMs,
      requestTimeoutMs: config.dshRequestTimeoutMs,
      promptTimeoutMs: config.dshPromptTimeoutMs || undefined,
      logger: console,
    });
    const record = {
      workspaceRoot: normalizedRoot,
      client,
      /** sessionId -> {turnId, mapper} for the turn currently in flight. */
      activeTurnBySession: new Map(),
      /** sessionId -> sessions this process created or resumed. */
      liveSessions: new Set(),
      /** requestId -> resolver waiting for the human's decision. */
      pendingApprovals: new Map(),
      pendingToolCalls: new Map(),
      /** sessionId -> tail of that session's prompt chain (ACP allows one at a time). */
      promptChainBySession: new Map(),
      /**
       * sessionId -> {version, turnsSinceInjection}. The instruction block only travels in a
       * thread's opening turn, so a long-lived thread would otherwise keep the rules it was
       * born with (see instructionVersionKey in shared-instructions.js).
       */
      instructionMemo: new Map(),
      /** Budgets for waiting out a foreign in-flight turn (see promptWaitingForBusySession). */
      promptBusyWait: {
        baseMs: positiveNumber(config.dshPromptBusyRetryBaseMs, PROMPT_BUSY_RETRY_BASE_MS),
        maxMs: positiveNumber(config.dshPromptBusyRetryMaxMs, PROMPT_BUSY_RETRY_MAX_MS),
        waitMs: positiveNumber(config.dshPromptBusyWaitMs, PROMPT_BUSY_WAIT_MS),
        cancelAfterMs: positiveNumber(config.dshPromptBusyCancelAfterMs, PROMPT_BUSY_CANCEL_AFTER_MS),
      },
    };

    client.onNotification((method, params) => {
      if (method !== "session/update") {
        return;
      }
      const sessionId = normalizeText(params?.sessionId);
      const active = record.activeTurnBySession.get(sessionId);
      if (!active) {
        return;
      }
      emitAll(active.mapper.mapUpdate(params));
    });

    client.onRequest("session/request_permission", (params) => (
      handlePermissionRequest(record, params)
    ));

    client.onExit(() => {
      for (const [, pending] of record.pendingApprovals) {
        pending.resolve("");
      }
      record.pendingApprovals.clear();
      runtimes.delete(record.workspaceRoot);
    });

    runtimes.set(normalizedRoot, record);
    return record;
  }

  /**
   * Run one prompt per session at a time.
   *
   * ACP refuses a second concurrent prompt for the same session (`Invalid params:
   * a prompt is already in flight for this session`), and the app's retry loop
   * turns that refusal into "no reply at all" once the reply obligation times out.
   * Waiting behind the running turn keeps the answered order and delivers every
   * message instead of dropping the ones that arrived during a long task.
   */
  async function withSessionLock(record, sessionId, task) {
    const previous = record.promptChainBySession.get(sessionId) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const entry = previous.then(() => gate, () => gate);
    record.promptChainBySession.set(sessionId, entry);
    try {
      await previous.catch(() => {});
      return await task();
    } finally {
      release();
      if (record.promptChainBySession.get(sessionId) === entry) {
        record.promptChainBySession.delete(sessionId);
      }
    }
  }

  /**
   * Ask the human, then answer the agent.
   *
   * The answer must be an ACP option id, and a decision that never arrives must
   * fail closed: `buildPermissionResponse` returns `cancelled` rather than
   * pretending the operator allowed something.
   */
  async function handlePermissionRequest(record, params) {
    const sessionId = normalizeText(params?.sessionId);
    const requestId = `acp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const active = record.activeTurnBySession.get(sessionId);
    const turnId = active?.turnId || "";
    const event = mapPermissionRequest({ ...params, requestId }, {
      threadId: sessionId,
      turnId,
      pendingToolCalls: record.pendingToolCalls,
    });
    emit(event);

    const optionId = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        record.pendingApprovals.delete(requestId);
        resolve("");
      }, APPROVAL_TIMEOUT_MS);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      record.pendingApprovals.set(requestId, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        options: params?.options,
      });
    });

    emit(mapPermissionDecision({
      requestId,
      optionId,
      decision: optionId ? "allow" : "deny",
    }));
    return buildPermissionResponse({ optionId, decision: optionId ? "allow" : "deny" });
  }

  async function resolveSessionId(record, { bindingKey, workspaceRoot, conversationKey, sessionName }) {
    const stored = bindingKey && conversationKey
      ? sessionStore.getThreadIdForConversation(bindingKey, workspaceRoot, conversationKey)
      : "";
    if (stored && record.liveSessions.has(stored)) {
      // Already open in this process: neither resume nor create, just talk to it.
      // Resuming a live session would be refused (resume takes a persisted,
      // inactive one) and must never be mistaken for "no session".
      return { sessionId: stored, resumed: false, opening: false };
    }
    if (stored) {
      try {
        await record.client.resumeSession(stored, { cwd: workspaceRoot });
        record.liveSessions.add(stored);
        // Positive evidence matters here: a silent resume and a silent re-create
        // look identical in the transcript until someone notices the lost history.
        console.log(`[cyberboss] dsh-acp resumed session ${stored} for window ${conversationKey}`);
        return { sessionId: stored, resumed: true, opening: false };
      } catch (error) {
        console.warn(
          `[cyberboss] dsh-acp session ${stored} could not be resumed `
          + `(${error?.message || error}); opening a new one for this window`,
        );
      }
    }
    const sessionId = await record.client.newSession({ cwd: workspaceRoot });
    record.liveSessions.add(sessionId);
    if (bindingKey && conversationKey) {
      sessionStore.setThreadIdForConversation(bindingKey, workspaceRoot, conversationKey, sessionId, {
        model: configuredModel,
        modelProvider: configuredProvider,
        sessionName: normalizeText(sessionName),
      });
    }
    return { sessionId, resumed: false, opening: true };
  }

  return {
    describe() {
      return {
        id: RUNTIME_ID,
        kind: "runtime",
        endpoint: resolveDshBin(config) || "(spawn)",
        sessionsFile: config.dshSessionsFile || config.sessionsFile,
        model: configuredModel,
        modelProvider: configuredProvider,
        limitations: {
          streamingReplyDelta: false,
          // ACP cancels one turn instead of abandoning the workspace runtime.
          cancelTurn: "session-cancel",
          approvalRespond: true,
          compactThread: false,
        },
        approval: resolveAcpPermissionMode(config),
        protocol: "acp",
      };
    },
    onEvent(listener) {
      if (typeof listener !== "function") return () => {};
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    getSessionStore() {
      return sessionStore;
    },
    getTurnCapabilities() {
      // The ACP agent advertises whether the configured provider/model accepts
      // inline image prompts (`agentCapabilities.promptCapabilities.image`).
      // Claiming native image input unconditionally made every image turn fail
      // with "Invalid params: inline image prompts were not advertised by this
      // connection" (measured 2026-09-30). Report the advertised truth instead, so
      // a text-only model falls back to the vision-caption route.
      const record = runtimes.get(normalizeText(config.workspaceRoot) || process.cwd())
        || [...runtimes.values()][0]
        || null;
      return {
        nativeImageInput: Boolean(record?.client?.promptCapability?.("image")),
        toolImageRead: false,
      };
    },
    supportsExecutionPolicy(executionPolicy) {
      const requested = normalizeText(executionPolicy);
      if (!requested) return true;
      // The canary policy needs a runtime it cannot influence; ACP has no such
      // isolation mode, so the adapter refuses rather than pretend to enforce it.
      return requested !== MODEL_CANARY_EXECUTION_POLICY;
    },
    async initialize() {
      if (readyState || closed) return readyState;
      const runtime = ensureRuntime(config.workspaceRoot || process.cwd());
      const result = await runtime.client.initialize();
      readyState = {
        endpoint: resolveDshBin(config),
        protocol: "acp",
        models: configuredModel ? [{ id: configuredModel, provider: configuredProvider }] : [],
        serverInfo: result?.agentInfo || null,
        capabilities: result?.agentCapabilities || null,
      };
      return readyState;
    },
    async close() {
      closed = true;
      const records = [...runtimes.values()];
      runtimes.clear();
      for (const record of records) {
        for (const [, pending] of record.pendingApprovals) {
          pending.resolve("");
        }
        record.pendingApprovals.clear();
        await record.client.close();
      }
      eventListeners.clear();
      readyState = null;
    },
    async startFreshThreadDraft({ bindingKey, workspaceRoot, conversationKey } = {}) {
      // A fresh session is a `session/new` away, so forgetting the stored id is
      // the whole draft. It is recorded as empty rather than deleted, so the read
      // path cannot fall back to a legacy slot for the same workspace.
      if (bindingKey && workspaceRoot) {
        if (normalizeText(conversationKey)) {
          sessionStore.setThreadIdForConversation(bindingKey, workspaceRoot, conversationKey, "");
        } else {
          sessionStore.clearThreadIdForWorkspace(bindingKey, workspaceRoot);
        }
      }
      return { workspaceRoot };
    },
    async sendTurn({
      bindingKey,
      workspaceRoot,
      text,
      attachments = [],
      model = "",
      metadata = {},
    } = {}) {
      const record = ensureRuntime(workspaceRoot);
      await record.client.initialize();

      const conversationKey = normalizeText(metadata?.conversationKey);
      const sessionName = normalizeText(metadata?.sessionName);
      const { sessionId, resumed, opening } = await resolveSessionId(record, {
        bindingKey,
        workspaceRoot,
        conversationKey,
        sessionName,
      });
      await alignSessionModel(record, sessionId, {
        model: configuredModel,
        provider: configuredProvider,
      });

      const turnId = `acp-turn-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const mapper = new AcpTurnMapper({
        threadId: sessionId,
        turnId,
        pendingToolCalls: record.pendingToolCalls,
      });

      // Instructions travel in the opening turn only, so this thread may be running on rules
      // that were edited after it was born. Re-inject when the file's identity moves, and once
      // every INSTRUCTION_REINJECT_EVERY_TURNS turns so a long thread cannot drift back to its
      // generic priors (2026-10-19: "standalone link, no task -> silent" for a window the file
      // had explicitly excluded five days earlier).
      const instructionVersion = instructionVersionKey(config);
      const instructionMemo = record.instructionMemo.get(sessionId) || { version: "", turns: 0 };
      const reinjectInstructions = !opening
        && instructionVersion !== ""
        && (instructionMemo.version !== instructionVersion
          || instructionMemo.turns >= INSTRUCTION_REINJECT_EVERY_TURNS);
      const body = opening
        // A brand-new session has no history, so the persona travels in the
        // opening message - with the window's own name first, which is also what
        // makes the session recognizable in the client's list.
        ? (sessionName
          ? `${sessionName}\n\n${buildOpeningTurnText(config, text)}`
          : buildOpeningTurnText(config, text))
        : (reinjectInstructions ? buildOpeningTurnText(config, text) : text);
      record.instructionMemo.set(sessionId, {
        version: instructionVersion,
        turns: opening || reinjectInstructions ? 0 : instructionMemo.turns + 1,
      });
      if (reinjectInstructions) {
        console.log(
          `[cyberboss] dsh-acp re-injecting instructions session=${sessionId} `
          + `version=${instructionVersion} reason=`
          + (instructionMemo.version !== instructionVersion ? "file_changed" : "turn_cadence")
        );
      }
      const blocks = buildAcpContentBlocks({ text: body, attachments });
      if (blocks.length === 0) {
        throw new Error("dsh-acp turn requires text or an attachment");
      }

      try {
        // The turn is announced and registered only once it owns the session, so a
        // queued turn cannot steal the running turn's event routing.
        await withSessionLock(record, sessionId, async () => {
          record.activeTurnBySession.set(sessionId, { turnId, mapper });
          emit({ type: "runtime.turn.started", payload: { threadId: sessionId, turnId } });
          await promptWaitingForBusySession(record, sessionId, blocks);
        });
      } catch (error) {
        record.activeTurnBySession.delete(sessionId);
        emitAll(mapper.finish({ failed: true, reason: error?.message || String(error) }));
        throw error;
      }
      record.activeTurnBySession.delete(sessionId);
      emitAll(mapper.finish());
      return { threadId: sessionId, turnId, resumed };
    },
    async sendTextTurn(args = {}) {
      return this.sendTurn({ ...args, attachments: [] });
    },
    async cancelTurn({ threadId } = {}) {
      const normalizedThread = normalizeText(threadId);
      for (const record of [...runtimes.values()]) {
        const ownsThread = record.activeTurnBySession.has(normalizedThread)
          || record.liveSessions.has(normalizedThread);
        if (normalizedThread && !ownsThread) {
          continue;
        }
        if (normalizedThread && typeof record.client.notify === "function") {
          // Cancel the turn, not the runtime: other sessions in this workspace keep
          // their conversations.
          record.client.notify("session/cancel", { sessionId: normalizedThread });
          continue;
        }
        record.client.kill();
        runtimes.delete(record.workspaceRoot);
      }
      return { threadId: normalizedThread };
    },
    async respondApproval({ requestId, decision } = {}) {
      const normalizedRequestId = normalizeText(requestId);
      if (!normalizedRequestId) {
        return false;
      }
      for (const record of runtimes.values()) {
        const pending = record.pendingApprovals.get(normalizedRequestId);
        if (!pending) {
          continue;
        }
        record.pendingApprovals.delete(normalizedRequestId);
        const wanted = normalizeText(decision) === "allow" ? "allow" : "deny";
        pending.resolve(selectPermissionOption(pending.options, wanted));
        return true;
      }
      return false;
    },
    async resumeThread({ threadId, workspaceRoot, bindingKey, conversationKey } = {}) {
      const normalizedThread = normalizeText(threadId);
      if (!normalizedThread) {
        throw new Error("dsh-acp resumeThread requires a threadId");
      }
      if (bindingKey && workspaceRoot) {
        if (normalizeText(conversationKey)) {
          sessionStore.setThreadIdForConversation(
            bindingKey,
            workspaceRoot,
            conversationKey,
            normalizedThread,
            { model: configuredModel, modelProvider: configuredProvider },
          );
        } else {
          sessionStore.setThreadIdForWorkspace(bindingKey, workspaceRoot, normalizedThread, {
            model: configuredModel,
            modelProvider: configuredProvider,
          });
        }
      }
      const record = ensureRuntime(workspaceRoot);
      await record.client.initialize();
      return { threadId: normalizedThread };
    },
    async compactThread() {
      return { compacted: false, reason: "unsupported_by_dsh_acp" };
    },
    async refreshThreadInstructions({ workspaceRoot, bindingKey, text, conversationKey } = {}) {
      const body = normalizeText(text) || buildInstructionRefreshText(config);
      if (!body) return { refreshed: false };
      await this.sendTurn({
        bindingKey,
        workspaceRoot,
        text: body,
        attachments: [],
        metadata: { conversationKey },
      });
      return { refreshed: true };
    },
    async listTurnGeneratedImages() {
      return [];
    },
    createClient() {
      return ensureRuntime(config.workspaceRoot || process.cwd()).client;
    },
  };
}

/**
 * ACP prompt blocks.
 *
 * Mirrors the sdk surface's admission rules so the ACP path loses nothing: an
 * inline image becomes an `image` block, an image on disk is read and inlined
 * (the client offers the agent no filesystem surface, so the agent could not read
 * it itself), and anything else degrades to a text block naming the path rather
 * than disappearing from the turn.
 */
function buildAcpContentBlocks({ text = "", attachments = [], readFileSync = fs.readFileSync } = {}) {
  const blocks = [];
  const body = String(text || "");
  if (body.trim()) {
    blocks.push({ type: "text", text: body });
  }
  for (const attachment of Array.isArray(attachments) ? attachments : []) {
    const absolutePath = normalizeText(attachment?.absolutePath || attachment?.filePath);
    const declaredMime = normalizeText(attachment?.mimeType || attachment?.contentType).toLowerCase();
    const inlineData = normalizeText(attachment?.data || attachment?.base64);

    if (inlineData && isSupportedImageMime(declaredMime)) {
      blocks.push({ type: "image", data: inlineData, mimeType: declaredMime });
      continue;
    }
    if (!absolutePath) {
      continue;
    }
    const mime = isSupportedImageMime(declaredMime) ? declaredMime : imageMimeForPath(absolutePath);
    if (isSupportedImageMime(mime)) {
      let encoded = "";
      try {
        encoded = readFileSync(absolutePath).toString("base64");
      } catch (error) {
        // An unreadable image must not abort the turn: the text still has to reach
        // the model, and the failure has to be visible.
        console.error(
          `[cyberboss] dsh-acp could not read image attachment ${absolutePath}: ${error?.message || error}`,
        );
        continue;
      }
      if (encoded) {
        blocks.push({ type: "image", data: encoded, mimeType: mime });
        continue;
      }
    }
    blocks.push({ type: "text", text: `[attachment] ${absolutePath}` });
  }
  return blocks;
}

module.exports = {
  createDshAcpRuntimeAdapter,
  RUNTIME_ID,
  buildAcpContentBlocks,
  resolveAcpPermissionMode,
};
