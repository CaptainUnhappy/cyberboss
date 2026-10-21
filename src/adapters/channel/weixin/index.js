const crypto = require("crypto");
const { listWeixinAccounts, resolveSelectedAccount } = require("./account-store");
const { loadPersistedContextTokens, persistContextToken } = require("./context-token-store");
const { runLoginFlow } = require("./login");
const { getConfig, sendTyping } = require("./api");
const { getUpdates, sendText } = require("./api");
const { createInboundFilter } = require("./message-utils");
const { sendWeixinMediaFile } = require("./media-send");
const { loadSyncBuffer, saveSyncBuffer } = require("./sync-buffer-store");
const { loadWeixinConfig, saveWeixinConfig, DEFAULT_MIN_WEIXIN_CHUNK } = require("./config-store");
const { sendWeFlowUiaImage, sendWeFlowUiaText } = require("../../../integrations/weflow-outbound");
const { sendWeChatCuaText } = require("../../../integrations/wechat-cua/outbound");
const { sendWeChatBridgeText, sendWeChatBridgeFile, sendWeChatBridgeImage } = require("../../../integrations/wechat-bridge/outbound");
const { isRecipientId } = require("../../../integrations/wechat-bridge/client");
const { assertTargetAllowed } = require("../../../core/target-denylist");

const LONG_POLL_TIMEOUT_MS = 35_000;
const MAX_WEIXIN_CHUNK = 4000;
const SEND_MESSAGE_CHUNK_INTERVAL_MS = 350;
const WEIXIN_MAX_DELIVERY_MESSAGES = 10;

function createWeixinChannelAdapter(config, { weflowMessageLedger = null } = {}) {
  let selectedAccount = null;
  let contextTokenCache = null;
  const inboundFilter = createInboundFilter();
  let minWeixinChunk = loadWeixinConfig(config).minChunkChars;

  function ensureAccount() {
    if (!selectedAccount) {
      selectedAccount = resolveSelectedAccount(config);
      contextTokenCache = loadPersistedContextTokens(config, selectedAccount.accountId);
    }
    return selectedAccount;
  }

  function ensureContextTokenCache() {
    if (!contextTokenCache) {
      const account = ensureAccount();
      contextTokenCache = loadPersistedContextTokens(config, account.accountId);
    }
    return contextTokenCache;
  }

  function rememberContextToken(userId, contextToken) {
    const account = ensureAccount();
    const normalizedUserId = typeof userId === "string" ? userId.trim() : "";
    const normalizedToken = typeof contextToken === "string" ? contextToken.trim() : "";
    if (!normalizedUserId || !normalizedToken) {
      return "";
    }
    contextTokenCache = persistContextToken(config, account.accountId, normalizedUserId, normalizedToken);
    return normalizedToken;
  }

  function resolveContextToken(userId, explicitToken = "") {
    const normalizedExplicitToken = typeof explicitToken === "string" ? explicitToken.trim() : "";
    if (normalizedExplicitToken) {
      return normalizedExplicitToken;
    }
    const normalizedUserId = typeof userId === "string" ? userId.trim() : "";
    if (!normalizedUserId) {
      return "";
    }
    return ensureContextTokenCache()[normalizedUserId] || "";
  }

  async function sendTextChunks({
    userId,
    text,
    contextToken = "",
    preserveBlock = false,
    omitContextToken = false,
    provider = "",
    messageKind = "",
    idempotencyKey = "",
    weflowContact = "",
    weflowTalker = "",
    weflowExactContact = false,
    requireDesktopIdleSeconds = 0,
    desktopInputLease = null,
  }) {
    const account = ensureAccount();
    const resolvedToken = omitContextToken ? "" : resolveContextToken(userId, contextToken);
    const content = String(text || "");
    if (!content.trim()) {
      return undefined;
    }
    // The ONE gate every outbound send passes through: the CUA writer, the injected bridge,
    // the legacy UIA path and the official API all sit below this line. A denied target
    // (`CYBERBOSS_WECHAT_DENY_TARGETS`, see core/target-denylist.js) is refused before any of
    // them gets a chance to re-address the message - nothing is typed, clicked or written.
    // 2026-10-16: this is what keeps a fallback (e.g. `BRIDGE_BAD_RECIPIENT -> Cua`) from
    // quietly operating an account the operator took out of the service.
    assertTargetAllowed({
      target: [userId, weflowTalker, weflowContact, weflowExactContact ? weflowContact : ""],
      denylist: config?.wechatDenyTargets,
      what: "send to",
    });
    // Backend selection: CYBERBOSS_WECHAT_SEND_BACKEND=bridge makes the injected bridge the
    // driver for every DESKTOP send (no composer, no window activation). The choice is about
    // *how* we talk to the local client, not *what* is being sent, so the desktop providers
    // ("wechat-cua" / "wechat-db" / "weflow-uia") are re-routed as well - several callers pass
    // them explicitly (inbound acks from the db inbox, the check-in poller) and would otherwise
    // keep driving the UI. Any other provider is left exactly as the caller requested.
    //
    // `weflow-uia` is in that set for the post-2026-10-16 shape: with CUA switched off, every
    // local writer decision falls back to `weflow-uia` (inbound-turn's resolveReplyProvider,
    // app.js's localProvider) - but the WeFlow UIA bridge is retired, so leaving it out sent
    // those replies at a dead RPC endpoint instead of the bridge that actually writes.
    const requestedBackend = String(process.env.CYBERBOSS_WECHAT_SEND_BACKEND || "").trim().toLowerCase();
    const bridgeBackend = requestedBackend === "bridge";
    const desktopProvider = provider === "wechat-cua" || provider === "wechat-db"
      || provider === "weflow-uia" || provider === "";
    const effectiveProvider = bridgeBackend && desktopProvider ? "wechat-bridge" : provider;
    const sendChunks = buildWeixinDeliveryChunks({
      text: content,
      preserveBlock,
      minChunk: minWeixinChunk,
    });
    let lastResult;
    for (let index = 0; index < sendChunks.length; index += 1) {
      const deliveryChunk = sendChunks[index] || "Completed.";
      const chunkIdempotencyKey = idempotencyKey
        ? (sendChunks.length === 1 ? idempotencyKey : `${idempotencyKey}:chunk:${index + 1}`)
        : "";
      if (effectiveProvider === "wechat-cua" || effectiveProvider === "wechat-db") {
        // RDP-free path: Cua drives this session's WeChat client directly. It
        // returns the same vocabulary as the bridge (dispatched / verified /
        // localId), so the ledger and the stream layer below do not need to know
        // which driver answered.
        //
        // `wechat-db` is the database READER for the same client, and its replies
        // still go out through Cua. Naming it here matters: an unrecognised
        // provider falls through to the official iLink API and is addressed with a
        // display name, which is how a complete CUA turn once went nowhere
        // (measured 2026-10-01, `sendMessage ret=-3 errmsg=invalid arguments`).
        lastResult = await sendWeChatCuaText(config, {
          text: deliveryChunk,
          talker: weflowTalker || weflowContact || userId,
          contact: weflowContact,
          // A caller that knows the conversation's exact LABEL hands it over instead of
          // relying on the label-keyed `CYBERBOSS_CUA_CHAT_BY_TALKER` map: that map is
          // keyed by label, so a wxid talker cannot be resolved through it. Keeping the
          // wxid as `talker` is what preserves ledger attribution of the reply echo -
          // sending the label as the talker made the observed row unattributable and
          // starved the canary's `reply-observed` receipt (measured 2026-10-09).
          chatLabel: weflowExactContact ? weflowContact : "",
          messageKind,
          idempotencyKey: chunkIdempotencyKey,
          messageLedger: weflowMessageLedger,
        });
      } else if (effectiveProvider === "wechat-bridge") {
        // In-process send through the injected bridge (tools/jqr/wx_hook_bridge): the message
        // leaves the client without a composer, keyboard or window activation, so it works while
        // the client is minimised and never touches the foreground. Same result vocabulary and
        // the same ledger echo as the Cua branch above.
        //
        // Two fallbacks, deliberately different:
        //  - BRIDGE_BAD_RECIPIENT (a display label, not a wxid): ALWAYS hand the message to Cua,
        //    which navigates by the visible conversation name. The bridge addresses sessions by
        //    the key the client stores, so a label can resolve to a different conversation -
        //    measured 2026-10-13, a label-addressed send landed in a chat the phone showed as a
        //    different contact entirely ("微信用户"). Never let that happen.
        //  - BRIDGE_UNAVAILABLE (worker not injected / dead): throws unless the operator opted in
        //    with CYBERBOSS_WECHAT_BRIDGE_FALLBACK_CUA=1, because a silent Cua fallback would
        //    quietly reintroduce window handling.
        try {
          lastResult = await sendWeChatBridgeText(config, {
            text: deliveryChunk,
            talker: weflowTalker || weflowContact || userId,
            contact: weflowContact,
            chatLabel: weflowExactContact ? weflowContact : "",
            messageKind,
            idempotencyKey: chunkIdempotencyKey,
            messageLedger: weflowMessageLedger,
          });
        } catch (error) {
          const fallbackAllowed = String(process.env.CYBERBOSS_WECHAT_BRIDGE_FALLBACK_CUA || "") === "1";
          const labelAddressed = error?.code === "BRIDGE_BAD_RECIPIENT";
          if (!labelAddressed && !(fallbackAllowed && error?.code === "BRIDGE_UNAVAILABLE")) {
            throw error;
          }
          console.log(
            `[cyberboss] bridge skipped (${error?.code || "error"}) -> cua driver`
              + ` recipient=${JSON.stringify(String(weflowTalker || weflowContact || userId || ""))}`
          );
          lastResult = await sendWeChatCuaText(config, {
            text: deliveryChunk,
            talker: weflowTalker || weflowContact || userId,
            contact: weflowContact,
            chatLabel: weflowExactContact ? weflowContact : "",
            messageKind,
            idempotencyKey: chunkIdempotencyKey,
            messageLedger: weflowMessageLedger,
          });
        }
      } else if (effectiveProvider === "weflow-uia") {
        lastResult = await sendWeFlowUiaText(config, {
          text: deliveryChunk,
          timeoutMs: messageKind === "inbound_ack" ? 5_000 : 0,
          messageKind,
          idempotencyKey: chunkIdempotencyKey,
          messageLedger: weflowMessageLedger,
          contact: weflowContact,
          talker: weflowTalker,
          exactContact: weflowExactContact,
          requireDesktopIdleSeconds,
          desktopInputLease,
        });
      } else {
        lastResult = await sendNativeWeixinTextWithLedger({
          config,
          messageLedger: weflowMessageLedger,
          userId,
          text: deliveryChunk,
          messageKind,
          sendImpl: () => sendText({
            baseUrl: account.baseUrl,
            token: account.token,
            toUserId: userId,
            text: deliveryChunk,
            contextToken: resolvedToken,
            clientId: `cb-${crypto.randomUUID()}`,
          }),
        });
      }
      if (index < sendChunks.length - 1) {
        await sleep(SEND_MESSAGE_CHUNK_INTERVAL_MS);
      }
    }
    return lastResult;
  }

  return {
    describe() {
      return {
        id: "weixin",
        kind: "channel",
        stateDir: config.stateDir,
        baseUrl: config.weixinBaseUrl,
        accountsDir: config.accountsDir,
        syncBufferDir: config.syncBufferDir,
      };
    },
    async login() {
      await runLoginFlow(config);
    },
    printAccounts() {
      const accounts = listWeixinAccounts(config);
      if (!accounts.length) {
        console.log("No saved WeChat account found. Run `npm run login` first.");
        return;
      }
      console.log("Saved accounts:");
      for (const account of accounts) {
        console.log(`- ${account.accountId}`);
        console.log(`  userId: ${account.userId || "(unknown)"}`);
        console.log(`  baseUrl: ${account.baseUrl || config.weixinBaseUrl}`);
        console.log(`  savedAt: ${account.savedAt || "(unknown)"}`);
      }
    },
    resolveAccount() {
      return ensureAccount();
    },
    getKnownContextTokens() {
      return { ...ensureContextTokenCache() };
    },
    loadSyncBuffer() {
      const account = ensureAccount();
      return loadSyncBuffer(config, account.accountId);
    },
    saveSyncBuffer(buffer) {
      const account = ensureAccount();
      saveSyncBuffer(config, account.accountId, buffer);
    },
    rememberContextToken,
    async getUpdates({ syncBuffer = "", timeoutMs = LONG_POLL_TIMEOUT_MS } = {}) {
      const account = ensureAccount();
      const response = await getUpdates({
        baseUrl: account.baseUrl,
        token: account.token,
        getUpdatesBuf: syncBuffer,
        timeoutMs,
      });
      const newBuf = typeof response?.get_updates_buf === "string" ? response.get_updates_buf.trim() : "";
      if (newBuf && newBuf !== syncBuffer) {
        this.saveSyncBuffer(newBuf);
      }
      const messages = Array.isArray(response?.msgs) ? response.msgs : [];
      for (const message of messages) {
        const userId = typeof message?.from_user_id === "string" ? message.from_user_id.trim() : "";
        const contextToken = typeof message?.context_token === "string" ? message.context_token.trim() : "";
        if (userId && contextToken) {
          rememberContextToken(userId, contextToken);
        }
      }
      return response;
    },
    normalizeIncomingMessage(message) {
      const account = ensureAccount();
      return inboundFilter.normalize(message, config, account.accountId);
    },
    async sendText({
      userId,
      text,
      contextToken = "",
      preserveBlock = false,
      omitContextToken = false,
      provider = "",
      messageKind = "",
      idempotencyKey = "",
      weflowContact = "",
      weflowTalker = "",
      weflowExactContact = false,
      requireDesktopIdleSeconds = 0,
      desktopInputLease = null,
    }) {
      return sendTextChunks({
        userId,
        text,
        contextToken,
        preserveBlock,
        omitContextToken,
        provider,
        messageKind,
        idempotencyKey,
        weflowContact,
        weflowTalker,
        weflowExactContact,
        requireDesktopIdleSeconds,
        desktopInputLease,
      });
    },
    async sendTyping({ userId, status = 1, contextToken = "" }) {
      const account = ensureAccount();
      const resolvedToken = resolveContextToken(userId, contextToken);
      if (!resolvedToken) {
        return;
      }
      const configResponse = await getConfig({
        baseUrl: account.baseUrl,
        token: account.token,
        ilinkUserId: userId,
        contextToken: resolvedToken,
      }).catch(() => null);
      const typingTicket = typeof configResponse?.typing_ticket === "string"
        ? configResponse.typing_ticket.trim()
        : "";
      if (!typingTicket) {
        return;
      }
      await sendTyping({
        baseUrl: account.baseUrl,
        token: account.token,
        body: {
          ilink_user_id: userId,
          typing_ticket: typingTicket,
          status,
        },
      });
    },
    async sendFile({
      userId,
      filePath,
      contextToken = "",
      provider = "",
      messageKind = "",
      idempotencyKey = "",
      sha256 = "",
    }) {
      // Personal-account files. Until now the only upload path was the iLink CDN, which cannot
      // address a `wxid_…` conversation at all - a file for the operator's own chat simply had
      // nowhere to go. With the injected bridge selected as the send backend, an id-shaped
      // recipient goes through the client's own send routine (`/api/sendFileMsg`), which writes
      // the same appmsg a manual "send file" does and needs no window, composer or foreground.
      //
      // Pictures take their own endpoint (/api/sendImagesMsg): the client renders a real
      // picture bubble with the original bytes, while a file send would deliver the image as an
      // attachment the recipient has to open. Anything that is not an id (an …@im.wechat peer,
      // a display label) keeps its existing path - the bridge cannot address it and would throw
      // BRIDGE_BAD_RECIPIENT.
      // Same deny gate the text path passes: a file is an operation on a target too.
      assertTargetAllowed({ target: userId, denylist: config?.wechatDenyTargets, what: "send to" });
      const bridgeFileBackend = String(process.env.CYBERBOSS_WECHAT_SEND_BACKEND || "").trim().toLowerCase() === "bridge";
      if (bridgeFileBackend && isRecipientId(userId)) {
        const sendThroughBridge = isImageDelivery(messageKind, filePath)
          ? sendWeChatBridgeImage
          : sendWeChatBridgeFile;
        return sendThroughBridge(config, {
          filePath,
          talker: userId,
          messageKind,
          idempotencyKey,
          messageLedger: weflowMessageLedger,
        });
      }
      if (provider === "weflow-uia") {
        return sendWeFlowUiaImage(config, {
          filePath,
          sha256,
          idempotencyKey,
          messageKind,
          contentKind: "image",
          messageLedger: weflowMessageLedger,
        });
      }
      const account = ensureAccount();
      const resolvedToken = resolveContextToken(userId, contextToken);
      return sendWeixinMediaFile({
        filePath,
        to: userId,
        contextToken: resolvedToken,
        baseUrl: account.baseUrl,
        token: account.token,
        cdnBaseUrl: config.weixinCdnBaseUrl,
      });
    },
    setMinChunkChars(value) {
      const parsed = Number.parseInt(String(value), 10);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= MAX_WEIXIN_CHUNK) {
        minWeixinChunk = parsed;
        saveWeixinConfig(config, { minChunkChars: minWeixinChunk });
      }
      return minWeixinChunk;
    },
    getMinChunkChars() {
      return minWeixinChunk;
    },
  };
}

function splitUtf8(text, maxRunes) {
  const runes = Array.from(String(text || ""));
  if (!runes.length || runes.length <= maxRunes) {
    return [String(text || "")];
  }
  const chunks = [];
  while (runes.length) {
    chunks.push(runes.splice(0, maxRunes).join(""));
  }
  return chunks;
}

function normalizeWeixinReplyText(text) {
  return trimOuterBlankLines(normalizeLineEndings(text));
}

function finalizeWeixinDeliveryChunk(text) {
  const normalized = normalizeLineEndings(text);
  if (!normalized.trim()) {
    return "";
  }
  return trimOuterBlankLines(stripChunkTailChineseFullStops(normalized));
}

function stripChunkTailChineseFullStops(text) {
  return String(text || "").replace(/(^|[^。])。(?=(?:\s*["'"”’）)\]\u300d\u300f\u3011》])*\s*$)/u, "$1");
}

function chunkReplyText(text, limit = 3500) {
  const normalized = normalizeWeixinReplyText(text);
  if (!normalized.trim()) {
    return [];
  }

  const chunks = [];
  let remaining = normalized;
  while (remaining.length > limit) {
    const minBoundary = Math.floor(limit * 0.4);
    const cut = findLastPreferredBoundary(remaining, limit, minBoundary) || limit;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks.filter(Boolean);
}

function chunkReplyTextForWeixin(text, minChunk = DEFAULT_MIN_WEIXIN_CHUNK) {
  const normalized = normalizeWeixinReplyText(text);
  if (!normalized.trim()) {
    return [];
  }

  const boundaries = collectStreamingBoundaries(normalized);
  if (!boundaries.length) {
    return chunkReplyText(normalized, MAX_WEIXIN_CHUNK);
  }

  const units = splitTextAtBoundaries(normalized, boundaries);
  if (!units.length) {
    return chunkReplyText(normalized, MAX_WEIXIN_CHUNK);
  }

  const unitsWithinLimit = [];
  for (const unit of units) {
    if (unit.length <= MAX_WEIXIN_CHUNK) {
      unitsWithinLimit.push(unit);
      continue;
    }
    unitsWithinLimit.push(...chunkReplyText(unit, MAX_WEIXIN_CHUNK));
  }
  return coalesceNaturalChunks(
    unitsWithinLimit.filter(Boolean),
    MAX_WEIXIN_CHUNK,
    normalizeChunkTarget(minChunk, DEFAULT_MIN_WEIXIN_CHUNK),
  );
}

async function sendNativeWeixinTextWithLedger({
  config,
  messageLedger,
  userId,
  text,
  messageKind = "",
  sendImpl,
}) {
  const talker = String(config?.weflowInboxChat || "").trim();
  const expectedUserId = String(config?.weflowInboxReplyUserId || "").trim();
  const normalizedUserId = String(userId || "").trim();
  const shouldTrack = Boolean(
    messageLedger
    && talker
    && normalizedUserId
    && (!expectedUserId || expectedUserId === normalizedUserId)
  );
  let planned = null;
  if (shouldTrack) {
    planned = await messageLedger.planOutbound({
      talker,
      text,
      messageKind: messageKind ? `native_${messageKind}` : "native_reply",
      expectedDirection: "incoming",
    });
    await messageLedger.markSending(planned?.id || planned?.operationId || planned);
  }
  try {
    return await sendImpl();
  } catch (error) {
    if (planned) {
      try {
        await messageLedger.markFailed(planned?.id || planned?.operationId || planned, {
          uncertain: true,
          error,
        });
      } catch {}
    }
    throw error;
  }
}

/**
 * Outbound text chunks. Progress is a normal bubble now: `messageKind` still
 * travels with the payload for the ledger and the reply-obligation rules, but it
 * no longer decorates the text with a prefix.
 */
function buildWeixinDeliveryChunks({ text, preserveBlock = false, minChunk = DEFAULT_MIN_WEIXIN_CHUNK } = {}) {
  const normalizedContent = normalizeWeixinReplyText(text);
  const contentLimit = MAX_WEIXIN_CHUNK;
  const textChunks = preserveBlock ? null : chunkReplyTextForWeixin(normalizedContent, minChunk);
  const rawChunks = preserveBlock
    ? splitUtf8(normalizedContent || "Completed.", contentLimit)
    : packChunksForWeixinDelivery(
      textChunks?.length ? textChunks : ["Completed."],
      WEIXIN_MAX_DELIVERY_MESSAGES,
      contentLimit
    );
  return rawChunks.map((chunk) => finalizeWeixinDeliveryChunk(chunk) || "Completed.");
}

function coalesceNaturalChunks(chunks, maxLength, targetLength) {
  if (!chunks.length) {
    return [];
  }
  const merged = [];
  let buffer = "";
  for (const sourceChunk of chunks) {
    for (const chunk of splitUtf8(sourceChunk, maxLength)) {
      const joined = buffer ? `${buffer}${chunk}` : chunk;
      if (buffer && joined.length > maxLength) {
        merged.push(buffer);
        buffer = chunk;
      } else {
        buffer = joined;
      }
      if (buffer.length >= targetLength) {
        merged.push(buffer);
        buffer = "";
      }
    }
  }
  if (buffer) {
    const previous = merged[merged.length - 1] || "";
    if (previous && previous.length + buffer.length <= maxLength) {
      merged[merged.length - 1] = `${previous}${buffer}`;
    } else {
      merged.push(buffer);
    }
  }
  return merged;
}

function normalizeChunkTarget(value, fallback) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= MAX_WEIXIN_CHUNK
    ? parsed
    : fallback;
}

function mergeShortChunks(chunks, maxLength, minLength) {
  if (!chunks.length) {
    return chunks;
  }
  const merged = [];
  let buffer = chunks[0];
  for (let index = 1; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    const isShort = buffer.length < minLength && chunk.length < minLength;
    const joined = `${buffer}${chunk}`;
    if (isShort && joined.length <= maxLength) {
      buffer = joined;
    } else {
      merged.push(buffer);
      buffer = chunk;
    }
  }
  merged.push(buffer);
  return merged;
}

function packChunksForWeixinDelivery(chunks, maxMessages = 10, maxChunkChars = 4000) {
  const normalizedChunks = Array.isArray(chunks)
    ? chunks.map((chunk) => normalizeLineEndings(chunk)).filter((chunk) => chunk.trim())
    : [];
  if (!normalizedChunks.length) {
    return [];
  }

  // Greedily fill each bubble up to the documented channel limit while
  // preserving the separators already attached to natural text units.
  const grouped = [];
  let current = "";
  for (const sourceChunk of normalizedChunks) {
    for (const chunk of splitUtf8(sourceChunk, maxChunkChars)) {
      const joined = current ? `${current}${chunk}` : chunk;
      if (current && joined.length > maxChunkChars) {
        grouped.push(current);
        current = chunk;
        continue;
      }
      current = joined;
    }
  }
  if (current) {
    grouped.push(current);
  }
  // maxMessages is a soft target. Content is never discarded when a very long
  // reply inherently needs more bubbles than the target allows.
  void maxMessages;
  return grouped.map((item) => normalizeLineEndings(item) || "Completed.");
}

function splitTextAtBoundaries(text, boundaries) {
  const units = [];
  let start = 0;
  for (const boundary of boundaries) {
    if (boundary <= start) {
      continue;
    }
    const unit = text.slice(start, boundary);
    if (unit.trim()) {
      units.push(unit);
    }
    start = boundary;
  }
  const tail = text.slice(start);
  if (tail.trim()) {
    units.push(tail);
  }
  return units;
}

function findLastPreferredBoundary(text, maxBoundary = text.length, minBoundary = 0) {
  const boundaries = collectStreamingBoundaries(text);
  for (let index = boundaries.length - 1; index >= 0; index -= 1) {
    const boundary = boundaries[index];
    if (boundary > maxBoundary) {
      continue;
    }
    if (boundary > minBoundary) {
      return boundary;
    }
    break;
  }
  return 0;
}

function collectStreamingBoundaries(text) {
  const boundaries = new Set();

  const regex = /\n\s*\n+/g;
  let match = regex.exec(text);
  while (match) {
    boundaries.add(match.index + match[0].length);
    match = regex.exec(text);
  }

  const listRegex = /\n(?:(?:[-*])\s+|(?:\d+\.)\s+)/g;
  match = listRegex.exec(text);
  while (match) {
    boundaries.add(match.index + 1);
    match = listRegex.exec(text);
  }

  for (let index = 0; index < text.length; index += 1) {
    const endOfPunctuation = findBoundaryPunctuationEnd(text, index);
    if (!endOfPunctuation) {
      continue;
    }

    let end = endOfPunctuation;
    while (end < text.length && /["'"”’）)\]\u300d\u300f\u3011》]/u.test(text[end])) {
      end += 1;
    }
    while (end < text.length && /[\t \n]/.test(text[end])) {
      end += 1;
    }
    boundaries.add(end);
    index = endOfPunctuation - 1;
  }

  return Array.from(boundaries).sort((left, right) => left - right);
}

function findBoundaryPunctuationEnd(text, index) {
  const char = text[index];
  if (/[\u3002\uff01\uff1f!?]/u.test(char)) {
    return consumeRepeatedChar(text, index, char);
  }
  if (char === ".") {
    const end = consumeRepeatedChar(text, index, ".");
    return end - index >= 3 ? end : 0;
  }
  if (char === "…") {
    return consumeRepeatedChar(text, index, "…");
  }
  return 0;
}

function consumeRepeatedChar(text, index, char) {
  let end = index + 1;
  while (end < text.length && text[end] === char) {
    end += 1;
  }
  return end;
}

function trimOuterBlankLines(text) {
  return String(text || "")
    .replace(/^\s*\n+/g, "")
    .replace(/\n+\s*$/g, "");
}

function normalizeLineEndings(text) {
  return String(text || "").replace(/\r\n/g, "\n");
}

const IMAGE_FILE_EXT = /\.(?:jpe?g|png|gif|webp|bmp|heic)$/i;

/**
 * Is this `sendFile` call really a picture?
 *
 * `generated_image` is the reply lifecycle's own marker; the extension check covers callers that
 * pass a plain path (the star guide, an operator-supplied picture). Kept next to the routing
 * decision so "why did this image go out as a file" is answerable in one place.
 */
function isImageDelivery(messageKind, filePath) {
  const kind = String(messageKind || "").trim().toLowerCase();
  if (kind === "generated_image" || kind === "image") return true;
  return IMAGE_FILE_EXT.test(String(filePath || "").trim());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  createWeixinChannelAdapter,
  sendNativeWeixinTextWithLedger,
  splitUtf8,
  normalizeWeixinReplyText,
  finalizeWeixinDeliveryChunk,
  buildWeixinDeliveryChunks,
  stripChunkTailChineseFullStops,
  chunkReplyText,
  chunkReplyTextForWeixin,
  coalesceNaturalChunks,
  mergeShortChunks,
  packChunksForWeixinDelivery,
  splitTextAtBoundaries,
  findLastPreferredBoundary,
  collectStreamingBoundaries,
  findBoundaryPunctuationEnd,
  trimOuterBlankLines,
  isImageDelivery,
};
