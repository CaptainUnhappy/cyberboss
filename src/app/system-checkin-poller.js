const crypto = require("crypto");

const { resolveSelectedAccount } = require("../adapters/channel/weixin/account-store");
const { SessionStore } = require("../adapters/runtime/codex/session-store");
const { CheckinConfigStore, resolveDefaultCheckinRange } = require("../core/checkin-config-store");
const { resolvePreferredSenderId, resolvePreferredWorkspaceRoot } = require("../core/default-targets");
const { SystemMessageQueueStore } = require("../core/system-message-queue-store");

const INTERNAL_CHECKIN_TRIGGER_TEMPLATE = "%USER% comes to mind again.";

async function runSystemCheckinPoller(config) {
  const account = resolveSelectedAccount(config);
  const queue = new SystemMessageQueueStore({ filePath: config.systemMessageQueueFile });
  const checkinConfigStore = new CheckinConfigStore({ filePath: config.checkinConfigFile });
  const sessionStore = new SessionStore({ filePath: config.sessionsFile });
  const replyRoute = resolveCheckinReplyRoute();
  const target = resolvePollerTarget({ config, account, sessionStore, senderId: replyRoute.senderId });
  const defaultRange = resolveDefaultCheckinRange();
  let currentRange = checkinConfigStore.getRange(defaultRange);

  console.log(`[cyberboss] checkin poller ready user=${target.senderId} workspace=${target.workspaceRoot}`);
  // Without a route a check-in can only go out over the official bot channel, whose
  // reply window is opened by an inbound message — so a wake-up during a silent
  // stretch is composed, refused (`ret=-2 prepare failed`) and parked in the
  // deferred queue. With a route it goes out over whichever desktop writer this
  // deployment actually runs (CUA today, the WeFlow UIA bridge before it).
  console.log(
    `[cyberboss] checkin reply route ${replyRoute.chatId || "(official bot channel)"}`
    + ` provider=${replyRoute.provider || "system"}`
  );
  console.log(`[cyberboss] checkin interval range ${formatRangeMinutes(currentRange)}`);

  while (true) {
    currentRange = checkinConfigStore.getRange(defaultRange);
    const delayMs = pickRandomDelayMs(currentRange.minIntervalMs, currentRange.maxIntervalMs);
    const wakeAt = formatLocalTime(Date.now() + delayMs);
    console.log(`[cyberboss] next checkin in ${Math.round(delayMs / 60000)}m at ${wakeAt}`);
    await sleep(delayMs);

    if (queue.hasPendingForAccount(account.accountId)) {
      console.log("[cyberboss] checkin skipped: pending system message still in queue");
      continue;
    }

    const queued = queue.enqueue({
      id: crypto.randomUUID(),
      accountId: account.accountId,
      senderId: target.senderId,
      chatId: replyRoute.chatId,
      provider: replyRoute.provider,
      workspaceRoot: target.workspaceRoot,
      text: buildCheckinTrigger(config),
      createdAt: new Date().toISOString(),
    });
    console.log(`[cyberboss] checkin queued id=${queued.id}`);
  }
}

function resolvePollerTarget({ config, account, sessionStore, senderId: routedSenderId = "" }) {
  // A configured chat route IS the identity on this deployment: the desktop readers
  // (wechat-cua / weflow-uia) address conversations by display name, and
  // `resolveLocalInboxIdentity` uses that same name as the message's `senderId`. Using
  // anything else here would put the wake-up under a different binding than the live
  // conversation, so it would open a context-free side session instead of continuing
  // the chat it is supposed to continue.
  const senderId = normalizeText(routedSenderId) || resolvePreferredSenderId({
    config,
    accountId: account.accountId,
    explicitUser: process.env.CYBERBOSS_CHECKIN_USER_ID || "",
    sessionStore,
  });
  const workspaceRoot = resolvePreferredWorkspaceRoot({
    config,
    accountId: account.accountId,
    senderId,
    explicitWorkspace: process.env.CYBERBOSS_CHECKIN_WORKSPACE || "",
    sessionStore,
  });

  if (!senderId) {
    throw new Error("Cannot determine the WeChat user for the checkin poller. Set CYBERBOSS_CHECKIN_USER_ID or let the only active user talk to the bot once first.");
  }
  if (!workspaceRoot) {
    throw new Error("Cannot determine the workspace for the checkin poller. Set CYBERBOSS_WORKSPACE_ROOT first.");
  }

  return { senderId, workspaceRoot };
}

function pickRandomDelayMs(minIntervalMs, maxIntervalMs) {
  if (maxIntervalMs <= minIntervalMs) {
    return minIntervalMs;
  }
  return minIntervalMs + Math.floor(Math.random() * (maxIntervalMs - minIntervalMs + 1));
}

/**
 * Where a check-in's message is delivered.
 *
 * `CYBERBOSS_CHECKIN_CHAT` names a desktop chat (`weflow:<name>`, the shape
 * `resolveLocalInboxIdentity` gives every locally-read conversation). It buys three
 * things at once: the trigger leaves over the desktop writer, which needs no reply
 * window; the chat name becomes the trigger's `senderId`, so it shares the live
 * conversation's binding; and the conversation key becomes that chat, so the wake-up
 * continues the user's own session instead of opening a context-free side session.
 *
 * The writer is chosen from what this process actually runs — `wechat-cua` on the
 * RDP-free path, `weflow-uia` while the bridge is the writer — because they drive the
 * same window and only one of them exists at a time. Naming the retired one is how a
 * check-in ends up "sent" into nothing (measured 2026-10-08: ten `weflow-uia` replies
 * were retried eight times each on a deployment whose bridge no longer runs).
 *
 * Unset keeps the historical behaviour (official bot channel, `chatId = senderId`).
 * A value that is not a `weflow:` route is refused at startup rather than silently
 * falling back to the channel that cannot deliver it.
 */
function resolveCheckinReplyRoute(env = process.env) {
  const chatId = normalizeText(env?.CYBERBOSS_CHECKIN_CHAT);
  if (!chatId) {
    return { chatId: "", provider: "", senderId: "" };
  }
  if (!chatId.startsWith("weflow:")) {
    throw new Error(
      `CYBERBOSS_CHECKIN_CHAT must be a desktop chat route like weflow:柳毓琳 `
      + `(got: ${chatId}). Leave it unset to keep using the official bot channel.`
    );
  }
  const senderId = normalizeText(chatId.slice("weflow:".length));
  if (!senderId) {
    throw new Error(`CYBERBOSS_CHECKIN_CHAT is missing the chat name: ${chatId}`);
  }
  return {
    chatId,
    senderId,
    provider: readBool(env?.CYBERBOSS_ENABLE_WECHAT_CUA) ? "wechat-cua" : "weflow-uia",
  };
}

function readBool(value) {
  const normalized = normalizeText(value).toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatLocalTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value || "");
  }
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date).replace(/\//g, "-");
}

function formatRangeMinutes(range) {
  return `${Math.round(range.minIntervalMs / 60000)}m-${Math.round(range.maxIntervalMs / 60000)}m`;
}

function buildCheckinTrigger(config) {
  const userName = normalizeText(config?.userName) || "the user";
  return INTERNAL_CHECKIN_TRIGGER_TEMPLATE.replace("%USER%", userName);
}

module.exports = { resolveCheckinReplyRoute, runSystemCheckinPoller };
