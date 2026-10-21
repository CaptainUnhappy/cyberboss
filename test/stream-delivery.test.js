const test = require("node:test");
const assert = require("node:assert/strict");

const { StreamDelivery } = require("../src/core/stream-delivery");

const DEFERRED_REPLY_NOTICE = "上轮有一条回复当时没能发出去，现在补上。";
const DEFERRED_PLAIN_REPLY_HEADER = "===== 上轮对话遗留内容 =====";
const DEFERRED_SYSTEM_REPLY_HEADER = "===== 期间模型主动联系 =====";
const CURRENT_REPLY_HEADER = "===== 本轮模型回复 =====";

function createHarness({
  sendText,
  sendFile,
  getKnownContextTokens,
  runtimeId = "",
  ...streamOptions
} = {}) {
  const sent = [];
  const channelAdapter = {
    async sendText(payload) {
      if (typeof sendText === "function") {
        return sendText(payload, sent);
      }
      sent.push(payload);
      return undefined;
    },
    async sendFile(payload) {
      if (typeof sendFile === "function") {
        return sendFile(payload, sent);
      }
      sent.push(payload);
      return undefined;
    },
    getKnownContextTokens() {
      if (typeof getKnownContextTokens === "function") {
        return getKnownContextTokens();
      }
      return {};
    },
  };

  const bindingByThreadId = new Map();
  const sessionStore = {
    findBindingForThreadId(threadId) {
      return bindingByThreadId.get(threadId) || null;
    },
  };

  const streamDelivery = new StreamDelivery({
    channelAdapter,
    sessionStore,
    runtimeId,
    ...streamOptions,
  });
  return { sent, streamDelivery, bindingByThreadId };
}

async function runCompletedTurn(streamDelivery, { threadId, turnId, itemId, text }) {
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId, turnId },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: { threadId, turnId, itemId, text },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId, turnId },
  });
}

async function runCompletedTurnWithResultOnly(streamDelivery, { threadId, turnId, text }) {
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId, turnId },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId, turnId, text },
  });
}

test("system silent JSON is suppressed", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-1", {
    userId: "user-1",
    contextToken: "ctx-1",
    provider: "system",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    text: "{\"action\":\"silent\"}",
  });

  assert.deepEqual(sent, []);
});

test("plain weixin turns may use the silent action for receipt-only material", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-weixin-silent", {
    userId: "user-weixin",
    contextToken: "ctx-weixin",
    provider: "weixin",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-weixin-silent",
    turnId: "turn-weixin-silent",
    itemId: "item-weixin-silent",
    text: "{\"action\":\"silent\"}",
  });

  assert.deepEqual(sent, []);
});

test("a silent delivery target suppresses commentary and final replies", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-reminder", {
    userId: "user-reminder",
    contextToken: "ctx-reminder",
    provider: "weflow-uia",
    deliveryPolicy: "silent",
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-reminder", turnId: "turn-reminder" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-reminder",
      turnId: "turn-reminder",
      itemId: "progress-reminder",
      text: "正在设置提醒",
      phase: "commentary",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-reminder",
      turnId: "turn-reminder",
      itemId: "final-reminder",
      text: "提醒已设置",
      phase: "final_answer",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-reminder", turnId: "turn-reminder" },
  });

  assert.deepEqual(sent, []);
});

test("system send_message JSON sends only the message text", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-2", {
    userId: "user-2",
    contextToken: "ctx-2",
    provider: "system",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-2",
    turnId: "turn-2",
    itemId: "item-2",
    text: "{\"action\":\"send_message\",\"message\":\"在呢\"}",
  });

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    userId: "user-2",
    text: "在呢",
    contextToken: "ctx-2",
  });
});

test("system send_message JSON may be wrapped in a json fence", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-2f", {
    userId: "user-2f",
    contextToken: "ctx-2f",
    provider: "system",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-2f",
    turnId: "turn-2f",
    itemId: "item-2f",
    text: "```json\n{\"action\":\"send_message\",\"message\":\"我来看看你。\"}\n```",
  });

  assert.deepEqual(sent, [{
    userId: "user-2f",
    text: "我来看看你。",
    contextToken: "ctx-2f",
  }]);
});

test("codex system reply rejects plain text", async () => {
  const { sent, streamDelivery } = createHarness({ runtimeId: "codex" });
  streamDelivery.queueReplyTargetForThread("thread-2c", {
    userId: "user-2c",
    contextToken: "ctx-2c",
    provider: "system",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-2c",
    turnId: "turn-2c",
    itemId: "item-2c",
    text: "在呢，过来摸一下你的状态。",
  });

  assert.deepEqual(sent, []);
});

test("claudecode system reply can send short safe plain text", async () => {
  const { sent, streamDelivery } = createHarness({ runtimeId: "claudecode" });
  streamDelivery.queueReplyTargetForThread("thread-2cc", {
    userId: "user-2cc",
    contextToken: "ctx-2cc",
    provider: "system",
  });

  await runCompletedTurnWithResultOnly(streamDelivery, {
    threadId: "thread-2cc",
    turnId: "turn-2cc",
    text: "我想起你了，现在还在刚才那件事上吗？",
  });

  assert.deepEqual(sent, [{
    userId: "user-2cc",
    text: "我想起你了，现在还在刚才那件事上吗？",
    contextToken: "ctx-2cc",
  }]);
});

test("claudecode system plain text still rejects code and protocol fragments", async () => {
  const { sent, streamDelivery } = createHarness({ runtimeId: "claudecode" });
  streamDelivery.queueReplyTargetForThread("thread-2unsafe-a", {
    userId: "user-2unsafe",
    contextToken: "ctx-2unsafe",
    provider: "system",
  });
  streamDelivery.queueReplyTargetForThread("thread-2unsafe-b", {
    userId: "user-2unsafe",
    contextToken: "ctx-2unsafe",
    provider: "system",
  });

  await runCompletedTurnWithResultOnly(streamDelivery, {
    threadId: "thread-2unsafe-a",
    turnId: "turn-2unsafe-a",
    text: "```js\nconsole.log('hi')\n```",
  });
  await runCompletedTurnWithResultOnly(streamDelivery, {
    threadId: "thread-2unsafe-b",
    turnId: "turn-2unsafe-b",
    text: "好的。analysis to=functions.exec_command code?",
  });

  assert.deepEqual(sent, []);
});

test("explicit turn target binding overrides the binding-level fallback", async () => {
  const { sent, streamDelivery, bindingByThreadId } = createHarness();
  bindingByThreadId.set("thread-2b", { bindingKey: "binding-2b" });
  streamDelivery.setReplyTarget("binding-2b", {
    userId: "user-2b",
    contextToken: "ctx-weixin",
    provider: "weixin",
  });
  streamDelivery.bindReplyTargetForTurn({
    threadId: "thread-2b",
    turnId: "turn-2b",
    target: {
      userId: "user-2b",
      contextToken: "ctx-system",
      provider: "system",
    },
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-2b",
    turnId: "turn-2b",
    itemId: "item-2b",
    text: "{\"action\":\"send_message\",\"message\":\"只发系统消息\"}",
  });

  assert.deepEqual(sent, [{
    userId: "user-2b",
    text: "只发系统消息",
    contextToken: "ctx-system",
  }]);
});

test("thread-level system target overrides an already attached binding target", async () => {
  const { sent, streamDelivery, bindingByThreadId } = createHarness();
  bindingByThreadId.set("thread-3", { bindingKey: "binding-3" });
  streamDelivery.setReplyTarget("binding-3", {
    userId: "user-3",
    contextToken: "ctx-weixin",
    provider: "weixin",
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-3", turnId: "turn-3" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-3",
      turnId: "turn-3",
      itemId: "item-3",
      text: "{\"action\":\"silent\"}",
    },
  });

  streamDelivery.queueReplyTargetForThread("thread-3", {
    userId: "user-3",
    contextToken: "ctx-system",
    provider: "system",
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-3", turnId: "turn-3" },
  });

  assert.deepEqual(sent, []);
});

test("thread-level targets are consumed in turn order instead of overwriting active runs", async () => {
  const { sent, streamDelivery, bindingByThreadId } = createHarness();
  bindingByThreadId.set("thread-3b", { bindingKey: "binding-3b" });
  streamDelivery.setReplyTarget("binding-3b", {
    userId: "user-3b",
    contextToken: "ctx-binding",
    provider: "weixin",
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-3b", turnId: "turn-a" },
  });
  streamDelivery.queueReplyTargetForThread("thread-3b", {
    userId: "user-3b",
    contextToken: "ctx-system",
    provider: "system",
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-3b", turnId: "turn-b" },
  });
  streamDelivery.queueReplyTargetForThread("thread-3b", {
    userId: "user-3b",
    contextToken: "ctx-weixin",
    provider: "weixin",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-3b",
    turnId: "turn-a",
    itemId: "item-a",
    text: "{\"action\":\"send_message\",\"message\":\"先发系统消息\"}",
  });
  await runCompletedTurn(streamDelivery, {
    threadId: "thread-3b",
    turnId: "turn-b",
    itemId: "item-b",
    text: "再发普通消息",
  });

  assert.deepEqual(sent, [
    {
      userId: "user-3b",
      text: "先发系统消息",
      contextToken: "ctx-system",
    },
    {
      userId: "user-3b",
      text: "再发普通消息",
      contextToken: "ctx-weixin",
    },
  ]);
});

test("turn.completed result text is delivered when no reply items were emitted", async () => {
  const { sent, streamDelivery, bindingByThreadId } = createHarness();
  bindingByThreadId.set("thread-result", { bindingKey: "binding-result" });
  streamDelivery.setReplyTarget("binding-result", {
    userId: "user-result",
    contextToken: "ctx-result",
    provider: "weixin",
  });

  await runCompletedTurnWithResultOnly(streamDelivery, {
    threadId: "thread-result",
    turnId: "turn-result",
    text: "工具执行完了，这是最终回复",
  });

  assert.deepEqual(sent, [{
    userId: "user-result",
    text: "工具执行完了，这是最终回复",
    contextToken: "ctx-result",
  }]);
});

test("plain weixin reply still strips protocol leak text", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-4", {
    userId: "user-4",
    contextToken: "ctx-4",
    provider: "weixin",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-4",
    turnId: "turn-4",
    itemId: "item-4",
    text: "好的。analysis to=functions.exec_command code?",
  });

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    userId: "user-4",
    text: "好的。",
    contextToken: "ctx-4",
  });
});

test("plain weixin reply does not leak a standalone structured action payload", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-4c", {
    userId: "user-4c",
    contextToken: "ctx-4c",
    provider: "weixin",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-4c",
    turnId: "turn-4c",
    itemId: "item-4c",
    text: "json:{\"action\":\"send_message\",\"message\":\"我接得住。\"}",
  });

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    userId: "user-4c",
    text: "我接得住。",
    contextToken: "ctx-4c",
  });
});

test("plain weixin reply sends finalized item text even if earlier streaming text was different", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-4b", {
    userId: "user-4b",
    contextToken: "ctx-4b",
    provider: "weixin",
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-4b", turnId: "turn-4b" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.delta",
    payload: { threadId: "thread-4b", turnId: "turn-4b", itemId: "item-4b", text: "先写很长的一版" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: { threadId: "thread-4b", turnId: "turn-4b", itemId: "item-4b", text: "改短了" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-4b", turnId: "turn-4b" },
  });

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    userId: "user-4b",
    text: "改短了",
    contextToken: "ctx-4b",
  });
});

test("commentary carries progress metadata while reply text remains unprefixed", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-progress", {
    userId: "user-progress",
    contextToken: "ctx-progress",
    provider: "weflow-uia",
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-progress", turnId: "turn-progress" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-progress",
      turnId: "turn-progress",
      itemId: "item-progress",
      text: "正在检查项目",
      phase: "commentary",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-progress",
      turnId: "turn-progress",
      itemId: "item-final",
      text: "检查完成",
      phase: "final_answer",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-progress", turnId: "turn-progress" },
  });

  assert.deepEqual(sent, [{
    userId: "user-progress",
    text: "正在检查项目",
    contextToken: "ctx-progress",
    messageKind: "progress",
    provider: "weflow-uia",
  }, {
    userId: "user-progress",
    text: "检查完成",
    contextToken: "ctx-progress",
    provider: "weflow-uia",
  }]);
  assert.doesNotMatch(sent[0].text, /【进度】/u);
});

test("expired progress is dropped after context retries instead of entering deferred delivery", async () => {
  const attempts = [];
  const deferred = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload) {
      attempts.push(payload);
      const error = new Error("sendMessage ret=-2 errcode= errmsg=");
      error.ret = -2;
      throw error;
    },
    getKnownContextTokens() {
      return { "user-progress-expired": "ctx-progress-expired" };
    },
  });
  streamDelivery.onDeferredSystemReply = async (payload) => {
    deferred.push(payload);
  };
  streamDelivery.queueReplyTargetForThread("thread-progress-expired", {
    userId: "user-progress-expired",
    contextToken: "ctx-progress-expired",
    provider: "weixin",
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-progress-expired", turnId: "turn-progress-expired" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-progress-expired",
      turnId: "turn-progress-expired",
      itemId: "item-progress-expired",
      text: "still working",
      phase: "commentary",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-progress-expired", turnId: "turn-progress-expired" },
  });

  assert.deepEqual(sent, []);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].messageKind, "progress");
  assert.equal(attempts[1].omitContextToken, true);
  assert.deepEqual(deferred, []);
});

test("system send_message retries with the latest context token on ret=-2", async () => {
  const attempts = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload, successful) {
      attempts.push(payload);
      if (attempts.length === 1) {
        const error = new Error("sendMessage ret=-2 errcode= errmsg=");
        error.ret = -2;
        throw error;
      }
      successful.push(payload);
    },
    getKnownContextTokens() {
      return { "user-5": "ctx-fresh" };
    },
  });
  streamDelivery.queueReplyTargetForThread("thread-5", {
    userId: "user-5",
    contextToken: "ctx-stale",
    provider: "system",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-5",
    turnId: "turn-5",
    itemId: "item-5",
    text: "{\"action\":\"send_message\",\"message\":\"回来啦\"}",
  });

  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], {
    userId: "user-5",
    text: "回来啦",
    contextToken: "ctx-stale",
  });
  assert.deepEqual(attempts[1], {
    userId: "user-5",
    text: "回来啦",
    contextToken: "ctx-fresh",
  });
  assert.deepEqual(sent, [{
    userId: "user-5",
    text: "回来啦",
    contextToken: "ctx-fresh",
  }]);
});

test("WeFlow UIA reply target is forwarded as the exclusive outbound provider", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-weflow-uia", {
    userId: "user-weflow-uia",
    contextToken: "ctx-weflow-uia",
    provider: "weflow-uia",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-weflow-uia",
    turnId: "turn-weflow-uia",
    itemId: "item-weflow-uia",
    text: "single route",
  });

  assert.deepEqual(sent, [{
    userId: "user-weflow-uia",
    text: "single route",
    contextToken: "ctx-weflow-uia",
    provider: "weflow-uia",
  }]);
});

test("WeFlow UIA reply carries the per-chat contact and talker of its target", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-weflow-per-chat", {
    userId: "wxid_azzy",
    contextToken: "",
    provider: "weflow-uia",
    weflowContact: "wxid_azzy",
    weflowTalker: "wxid_azzy",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-weflow-per-chat",
    turnId: "turn-weflow-per-chat",
    itemId: "item-weflow-per-chat",
    text: "per chat route",
  });

  assert.deepEqual(sent, [{
    userId: "wxid_azzy",
    text: "per chat route",
    contextToken: "",
    provider: "weflow-uia",
    weflowContact: "wxid_azzy",
    weflowTalker: "wxid_azzy",
  }]);
});

test("certain WeFlow UIA pre-dispatch failure durably defers one plain reply", async () => {
  const attempts = [];
  const deferred = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload) {
      attempts.push(payload);
      const error = new Error("WeFlow UIA exact target was not confirmed");
      error.code = "TARGET_NOT_CONFIRMED";
      error.deliveryUncertain = false;
      throw error;
    },
  });
  streamDelivery.onDeferredSystemReply = async (payload) => {
    deferred.push(payload);
  };
  streamDelivery.queueReplyTargetForThread("thread-weflow-certain-failure", {
    userId: "user-weflow-certain-failure",
    contextToken: "ctx-weflow-certain-failure",
    provider: "weflow-uia",
  });

  await assert.doesNotReject(() => runCompletedTurnWithResultOnly(streamDelivery, {
    threadId: "thread-weflow-certain-failure",
    turnId: "turn-weflow-certain-failure",
    text: "最终回复需要可靠补发",
  }));

  assert.deepEqual(sent, []);
  assert.equal(attempts.length, 1);
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0].threadId, "thread-weflow-certain-failure");
  assert.equal(deferred[0].userId, "user-weflow-certain-failure");
  assert.equal(deferred[0].text, "最终回复需要可靠补发");
  assert.equal(deferred[0].kind, "plain_reply");
});

test("uncertain WeFlow UIA failure is not deferred", async () => {
  const attempts = [];
  const deferred = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload) {
      attempts.push(payload);
      const error = new Error("WeFlow UIA dispatch result is uncertain");
      error.deliveryUncertain = true;
      throw error;
    },
  });
  streamDelivery.onDeferredSystemReply = async (payload) => {
    deferred.push(payload);
  };
  streamDelivery.queueReplyTargetForThread("thread-weflow-uncertain-failure", {
    userId: "user-weflow-uncertain-failure",
    contextToken: "ctx-weflow-uncertain-failure",
    provider: "weflow-uia",
  });

  await runCompletedTurnWithResultOnly(streamDelivery, {
    threadId: "thread-weflow-uncertain-failure",
    turnId: "turn-weflow-uncertain-failure",
    text: "不要重复投递",
  });

  assert.deepEqual(sent, []);
  assert.equal(attempts.length, 1);
  assert.deepEqual(deferred, []);
});

test("WeChat CUA reply target is forwarded as the exclusive outbound provider", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-cua-route", {
    userId: "文件传输助手",
    contextToken: "",
    provider: "wechat-cua",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-cua-route",
    turnId: "turn-cua-route",
    itemId: "item-cua-route",
    text: "cua route",
  });

  assert.deepEqual(sent, [{
    userId: "文件传输助手",
    text: "cua route",
    contextToken: "",
    provider: "wechat-cua",
  }]);
});

test("certain WeChat CUA failure defers the reply and keeps its CUA route", async () => {
  const attempts = [];
  const deferred = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload) {
      attempts.push(payload);
      const error = new Error(
        '"文件传输助手" is not the open conversation and foreground switching is disabled '
        + "(CYBERBOSS_WECHAT_CUA_NO_FOREGROUND_SWITCH); the reply should be deferred rather "
        + "than stealing the foreground"
      );
      error.deliveryUncertain = false;
      throw error;
    },
  });
  streamDelivery.onDeferredSystemReply = async (payload) => {
    deferred.push(payload);
  };
  streamDelivery.queueReplyTargetForThread("thread-cua-certain-failure", {
    userId: "文件传输助手",
    contextToken: "",
    provider: "wechat-cua",
  });

  await assert.doesNotReject(() => runCompletedTurnWithResultOnly(streamDelivery, {
    threadId: "thread-cua-certain-failure",
    turnId: "turn-cua-certain-failure",
    text: "补发验证",
  }));

  assert.deepEqual(sent, []);
  assert.equal(attempts.length, 1);
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0].threadId, "thread-cua-certain-failure");
  assert.equal(deferred[0].userId, "文件传输助手");
  assert.equal(deferred[0].text, "补发验证");
  assert.equal(deferred[0].kind, "plain_reply");
  // Without the provider the retry addresses the official iLink channel instead,
  // which is the failure mode measured on 2026-10-02 (`sendMessage ret=-3`).
  assert.equal(deferred[0].provider, "wechat-cua");
});

test("uncertain WeChat CUA failure is never deferred", async () => {
  const attempts = [];
  const deferred = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload) {
      attempts.push(payload);
      const error = new Error("cua-driver: session has ended");
      error.deliveryUncertain = true;
      throw error;
    },
  });
  streamDelivery.onDeferredSystemReply = async (payload) => {
    deferred.push(payload);
  };
  streamDelivery.queueReplyTargetForThread("thread-cua-uncertain-failure", {
    userId: "文件传输助手",
    contextToken: "",
    provider: "wechat-cua",
  });

  await runCompletedTurnWithResultOnly(streamDelivery, {
    threadId: "thread-cua-uncertain-failure",
    turnId: "turn-cua-uncertain-failure",
    text: "不要重复投递",
  });

  assert.deepEqual(sent, []);
  assert.equal(attempts.length, 1);
  assert.deepEqual(deferred, []);
});

test("a dispatched but unconfirmed CUA reply is recorded as delivered, not failed", async () => {
  // Measured live on 2026-10-09: a long reply was typed, sent, emptied WeChat's
  // composer and showed up in WeChat's own database, while the preview row that
  // `verified` is computed from never confirmed it. Recording that as an uncertain
  // FAILURE listed a delivered reply as terminal-failed (the operator reads that as
  // "the bot did not send") and left it out of every retry path.
  const lifecycle = [];
  const deferred = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload) {
      sent.push(payload);
      // The desktop provider's own dispatch evidence: the composer let the text go.
      // The id is the CUA shape (a content hash), not a number: a digits-only
      // normalizer used to empty it, which is why the obligation was stored without it.
      return { dispatched: true, verified: false, localId: "a1b2c3d4e5f60718", verificationError: "preview row did not carry the text" };
    },
    async onReplyDeliveryVerified(payload) { lifecycle.push(["verified", payload]); },
    async onReplyDeliveryFailed(payload) { lifecycle.push(["failed", payload]); },
  });
  streamDelivery.onDeferredSystemReply = async (payload) => {
    deferred.push(payload);
  };
  streamDelivery.queueReplyTargetForThread("thread-cua-unverified", {
    userId: "柳毓琳",
    contextToken: "",
    provider: "wechat-cua",
    replyObligationId: `reply-obligation:${"f".repeat(64)}`,
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-cua-unverified", turnId: "turn-cua-unverified" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-cua-unverified",
      turnId: "turn-cua-unverified",
      itemId: "final-unverified",
      text: "一条很长的回复",
      phase: "final_answer",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-cua-unverified", turnId: "turn-cua-unverified" },
  });

  assert.equal(sent.length, 1, "the reply was sent exactly once");
  assert.deepEqual(deferred, [], "a delivered reply is never deferred");
  assert.deepEqual(lifecycle.map(([kind]) => kind), ["verified"], "dispatch wins over the preview check");
  assert.equal(lifecycle[0][1].localId, "a1b2c3d4e5f60718", "the CUA content-derived id reaches the obligation");
});

test("a CUA result that never dispatched is still a failure, not a delivery", async () => {
  // The other half of the guard: `dispatched:false` must not be washed into
  // "delivered" by the change above.
  const lifecycle = [];
  const { streamDelivery } = createHarness({
    async sendText() {
      return { dispatched: false, verified: false, localId: "", uncertain: true, verificationError: "nothing left the composer" };
    },
    async onReplyDeliveryVerified(payload) { lifecycle.push(["verified", payload]); },
    async onReplyDeliveryFailed(payload) { lifecycle.push(["failed", payload]); },
  });
  streamDelivery.onDeferredSystemReply = async () => {};
  streamDelivery.queueReplyTargetForThread("thread-cua-not-dispatched", {
    userId: "柳毓琳",
    contextToken: "",
    provider: "wechat-cua",
    replyObligationId: `reply-obligation:${"0".repeat(64)}`,
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-cua-not-dispatched", turnId: "turn-cua-not-dispatched" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-cua-not-dispatched",
      turnId: "turn-cua-not-dispatched",
      itemId: "final-not-dispatched",
      text: "没发出去",
      phase: "final_answer",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-cua-not-dispatched", turnId: "turn-cua-not-dispatched" },
  });

  assert.deepEqual(lifecycle.map(([kind]) => kind), ["failed"]);
});

test("a certain not-dispatched RESULT is deferred, not just recorded", async () => {
  // Measured live on 2026-10-02, twice: the CUA client reports a failed send as a
  // RESULT (`dispatched:false`, `uncertain:false`), not as a throw. That branch only
  // recorded the failure, so the reply never entered the deferred queue and the user
  // got nothing - while the throw branch had deferred since the first fix.
  const deferred = [];
  const { sent, streamDelivery } = createHarness({
    async sendText() {
      return { dispatched: false, verified: false, localId: "", uncertain: false, verificationError: "text stayed in the composer" };
    },
  });
  streamDelivery.onDeferredSystemReply = async (payload) => {
    deferred.push(payload);
  };
  streamDelivery.queueReplyTargetForThread("thread-cua-certain-result", {
    userId: "柳毓琳",
    contextToken: "",
    provider: "wechat-cua",
    // A tracked reply is the production shape for a desktop reply: without an obligation
    // the stream treats the turn as fire-and-forget and never reaches the branch.
    replyObligationId: `reply-obligation:${"e".repeat(64)}`,
  });
  streamDelivery.onReplyDeliveryDeferred = async () => {};

  await runCompletedTurnWithResultOnly(streamDelivery, {
    threadId: "thread-cua-certain-result",
    turnId: "turn-cua-certain-result",
    text: "这条必须补发",
  });

  assert.deepEqual(sent, []);
  assert.equal(deferred.length, 1, "a certain not-dispatched result must be deferred");
  assert.equal(deferred[0].text, "这条必须补发");
  assert.equal(deferred[0].provider, "wechat-cua");
});

test("an UNCONFIRMED send result stays uncertain and is never deferred", async () => {
  // The other half: if the client cannot prove nothing left (the composer is empty and
  // no row appeared), re-sending later could duplicate a message the user already got.
  const deferred = [];
  const { streamDelivery } = createHarness({
    async sendText() {
      return { dispatched: false, verified: false, localId: "", uncertain: true, verificationError: "no preview row" };
    },
  });
  streamDelivery.onDeferredSystemReply = async (payload) => {
    deferred.push(payload);
  };
  streamDelivery.queueReplyTargetForThread("thread-cua-uncertain-result", {
    userId: "柳毓琳",
    contextToken: "",
    provider: "wechat-cua",
  });

  await runCompletedTurnWithResultOnly(streamDelivery, {
    threadId: "thread-cua-uncertain-result",
    turnId: "turn-cua-uncertain-result",
    text: "不要重复投递",
  });

  assert.deepEqual(deferred, []);
});

test("system send_message retries explicitly without context after a stale-token failure", async () => {
  const attempts = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload, successful) {
      attempts.push(payload);
      if (attempts.length === 1) {
        throw new Error("sendMessage ret=-2 errcode= errmsg=");
      }
      successful.push(payload);
    },
    getKnownContextTokens() {
      return { "user-contextless": "ctx-stale" };
    },
  });
  streamDelivery.queueReplyTargetForThread("thread-contextless", {
    userId: "user-contextless",
    contextToken: "ctx-stale",
    provider: "system",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-contextless",
    turnId: "turn-contextless",
    itemId: "item-contextless",
    text: "{\"action\":\"send_message\",\"message\":\"主动消息\"}",
  });

  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].contextToken, "");
  assert.equal(attempts[1].omitContextToken, true);
  assert.deepEqual(sent, [attempts[1]]);
});

test("system targets remain deliverable when no context token is cached", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-no-context", {
    userId: "user-no-context",
    contextToken: "",
    provider: "system",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-no-context",
    turnId: "turn-no-context",
    itemId: "item-no-context",
    text: "{\"action\":\"send_message\",\"message\":\"按时提醒你\"}",
  });

  assert.deepEqual(sent, [{
    userId: "user-no-context",
    text: "按时提醒你",
    contextToken: "",
  }]);
});

test("system send_message is deferred after retry exhaustion", async () => {
  const deferred = [];
  const attempts = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload) {
      attempts.push(payload);
      const error = new Error("sendMessage ret=-2 errcode= errmsg=");
      error.ret = -2;
      throw error;
    },
    getKnownContextTokens() {
      return { "user-6": "ctx-stale" };
    },
  });
  streamDelivery.onDeferredSystemReply = async (payload) => {
    deferred.push(payload);
  };
  streamDelivery.queueReplyTargetForThread("thread-6", {
    userId: "user-6",
    contextToken: "ctx-stale",
    provider: "system",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-6",
    turnId: "turn-6",
    itemId: "item-6",
    text: "{\"action\":\"send_message\",\"message\":\"等等我\"}",
  });

  assert.deepEqual(sent, []);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].omitContextToken, true);
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0].threadId, "thread-6");
  assert.equal(deferred[0].userId, "user-6");
  assert.equal(deferred[0].text, "等等我");
  assert.equal(deferred[0].kind, "system_reply");
});

test("plain reply prepends deferred prefix to the next reply", async () => {
  const { sent, streamDelivery, bindingByThreadId } = createHarness();
  bindingByThreadId.set("thread-7", { bindingKey: "binding-7" });
  streamDelivery.setReplyTarget("binding-7", {
    userId: "user-7",
    contextToken: "ctx-7",
    provider: "weixin",
  });
  streamDelivery.setDeferredReplyPrefix(
    "binding-7",
    `${DEFERRED_REPLY_NOTICE}\n\n${DEFERRED_PLAIN_REPLY_HEADER}\n旧尾段\n\n${DEFERRED_SYSTEM_REPLY_HEADER}\n中间主动联系`
  );

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-7",
    turnId: "turn-7",
    itemId: "item-7",
    text: "这是新一轮自动回复",
  });

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    userId: "user-7",
    text: `${DEFERRED_REPLY_NOTICE}\n\n${DEFERRED_PLAIN_REPLY_HEADER}\n旧尾段\n\n${DEFERRED_SYSTEM_REPLY_HEADER}\n中间主动联系\n\n${CURRENT_REPLY_HEADER}\n这是新一轮自动回复`,
    contextToken: "ctx-7",
    preserveBlock: true,
  });
});

test("plain reply with deferred prefix is sent as soon as the first item is finalized", async () => {
  const { sent, streamDelivery, bindingByThreadId } = createHarness();
  bindingByThreadId.set("thread-8", { bindingKey: "binding-8" });
  streamDelivery.setReplyTarget("binding-8", {
    userId: "user-8",
    contextToken: "ctx-8",
    provider: "weixin",
  });
  streamDelivery.setDeferredReplyPrefix(
    "binding-8",
    `${DEFERRED_REPLY_NOTICE}\n\n${DEFERRED_PLAIN_REPLY_HEADER}\n旧尾段\n\n${DEFERRED_SYSTEM_REPLY_HEADER}\n中间主动联系`
  );

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-8", turnId: "turn-8" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-8",
      turnId: "turn-8",
      itemId: "item-8",
      text: "第一段",
    },
  });

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    userId: "user-8",
    text: `${DEFERRED_REPLY_NOTICE}\n\n${DEFERRED_PLAIN_REPLY_HEADER}\n旧尾段\n\n${DEFERRED_SYSTEM_REPLY_HEADER}\n中间主动联系\n\n${CURRENT_REPLY_HEADER}\n第一段`,
    contextToken: "ctx-8",
    preserveBlock: true,
  });
});

test("WeFlow UIA leftover goes out on its own and the reply is not glued behind it", async () => {
  const { sent, streamDelivery, bindingByThreadId } = createHarness();
  bindingByThreadId.set("thread-9", { bindingKey: "binding-9" });
  streamDelivery.setReplyTarget("binding-9", {
    userId: "user-9",
    contextToken: "ctx-9",
    provider: "weflow-uia",
    weflowContact: "contact-9",
    weflowTalker: "wxid-9",
  });
  const leftover = `${DEFERRED_REPLY_NOTICE}\n\n${DEFERRED_PLAIN_REPLY_HEADER}\n旧尾段`;
  streamDelivery.setDeferredReplyPrefix("binding-9", leftover);

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-9",
    turnId: "turn-9",
    itemId: "item-9",
    text: "这是新一轮自动回复",
  });

  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], {
    userId: "user-9",
    text: leftover,
    contextToken: "ctx-9",
    preserveBlock: true,
    provider: "weflow-uia",
    weflowContact: "contact-9",
    weflowTalker: "wxid-9",
  });
  assert.deepEqual(sent[1], {
    userId: "user-9",
    text: "这是新一轮自动回复",
    contextToken: "ctx-9",
    provider: "weflow-uia",
    weflowContact: "contact-9",
    weflowTalker: "wxid-9",
  });
});

test("a WeFlow UIA leftover that cannot be sent is re-queued instead of glued to the reply", async () => {
  const deferred = [];
  const { sent, streamDelivery, bindingByThreadId } = createHarness({
    async sendText() {
      const error = new Error("WeChat main window could not be activated");
      error.deliveryUncertain = false;
      throw error;
    },
  });
  streamDelivery.onDeferredSystemReply = async (payload) => {
    deferred.push(payload);
  };
  bindingByThreadId.set("thread-10", { bindingKey: "binding-10" });
  streamDelivery.setReplyTarget("binding-10", {
    userId: "user-10",
    contextToken: "ctx-10",
    provider: "weflow-uia",
  });
  const leftover = `${DEFERRED_REPLY_NOTICE}\n\n${DEFERRED_PLAIN_REPLY_HEADER}\n旧尾段`;
  streamDelivery.setDeferredReplyPrefix("binding-10", leftover);

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-10",
    turnId: "turn-10",
    itemId: "item-10",
    text: "这是新一轮自动回复",
  });

  assert.deepEqual(sent, []);
  assert.deepEqual(
    deferred.map((entry) => entry.text),
    [leftover, "这是新一轮自动回复"]
  );
  assert.ok(deferred.every((entry) => entry.provider === "weflow-uia"));
});

test("reply obligation ignores commentary and verifies exactly one final WeFlow text", async () => {
  const obligationId = `reply-obligation:${"a".repeat(64)}`;
  const lifecycle = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload, successful) {
      successful.push(payload);
      return { verified: true, localId: payload.messageKind === "progress" ? "41" : "42" };
    },
    async onReplyDeliveryStarted(payload) { lifecycle.push(["started", payload]); },
    async onReplyDeliveryVerified(payload) { lifecycle.push(["verified", payload]); },
    async onReplyTurnCompleted(payload) { lifecycle.push(["completed", payload]); },
  });
  streamDelivery.queueReplyTargetForThread("thread-obligation-text", {
    userId: "user-1",
    contextToken: "ctx-1",
    provider: "weflow-uia",
    replyObligationId: obligationId,
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-obligation-text", turnId: "turn-obligation-text" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-obligation-text",
      turnId: "turn-obligation-text",
      itemId: "progress-1",
      text: "正在检查",
      phase: "commentary",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-obligation-text",
      turnId: "turn-obligation-text",
      itemId: "final-1",
      text: "检查完成",
      phase: "final_answer",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-obligation-text", turnId: "turn-obligation-text" },
  });

  assert.equal(sent.length, 2);
  assert.equal(sent[0].messageKind, "progress");
  assert.equal(sent[0].idempotencyKey, undefined);
  assert.match(sent[1].idempotencyKey, /^reply-obligation:[a-f0-9]{64}:delivery:[a-f0-9]{16}$/);
  assert.deepEqual(lifecycle.map(([kind]) => kind), ["started", "verified", "completed"]);
  assert.equal(lifecycle[0][1].messageKind, "plain_reply");
  assert.equal(lifecycle[1][1].localId, "42");
  assert.equal(lifecycle[2][1].hadFinalReply, true);
});

test("commentary-only turn remains an observable no-final obligation", async () => {
  const completed = [];
  const started = [];
  const { streamDelivery } = createHarness({
    async sendText() { return { verified: true, localId: "51" }; },
    async onReplyDeliveryStarted(payload) { started.push(payload); },
    async onReplyTurnCompleted(payload) { completed.push(payload); },
  });
  streamDelivery.queueReplyTargetForThread("thread-obligation-progress", {
    userId: "user-1",
    contextToken: "ctx-1",
    provider: "weflow-uia",
    replyObligationId: `reply-obligation:${"b".repeat(64)}`,
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-obligation-progress", turnId: "turn-obligation-progress" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-obligation-progress",
      turnId: "turn-obligation-progress",
      itemId: "progress-only",
      text: "还在处理中",
      phase: "commentary",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-obligation-progress", turnId: "turn-obligation-progress" },
  });

  assert.deepEqual(started, []);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].hadFinalReply, false);
});

test("uncertain tracked WeFlow final is terminally observed and never deferred", async () => {
  const failures = [];
  const deferredLifecycle = [];
  const durableDeferred = [];
  const { streamDelivery } = createHarness({
    async sendText() {
      const error = new Error("dispatch outcome unknown");
      error.deliveryUncertain = true;
      throw error;
    },
    async onDeferredSystemReply(payload) { durableDeferred.push(payload); },
    async onReplyDeliveryFailed(payload) { failures.push(payload); },
    async onReplyDeliveryDeferred(payload) { deferredLifecycle.push(payload); },
  });
  streamDelivery.queueReplyTargetForThread("thread-obligation-uncertain", {
    userId: "user-1",
    contextToken: "ctx-1",
    provider: "weflow-uia",
    replyObligationId: `reply-obligation:${"c".repeat(64)}`,
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-obligation-uncertain",
    turnId: "turn-obligation-uncertain",
    itemId: "final-uncertain",
    text: "最终回复",
  });

  assert.equal(failures.length, 1);
  assert.equal(failures[0].deliveryUncertain, true);
  assert.deepEqual(deferredLifecycle, []);
  assert.deepEqual(durableDeferred, []);
});

test("media-only WeFlow reply verifies the obligation with a stable delivery key", async () => {
  const lifecycle = [];
  const { sent, streamDelivery } = createHarness({
    async sendFile(payload, successful) {
      successful.push(payload);
      return { verified: true, localId: "61" };
    },
    async onReplyDeliveryStarted(payload) { lifecycle.push(["started", payload]); },
    async onReplyDeliveryVerified(payload) { lifecycle.push(["verified", payload]); },
    async onReplyTurnCompleted(payload) { lifecycle.push(["completed", payload]); },
  });
  streamDelivery.queueReplyTargetForThread("thread-obligation-media", {
    userId: "user-1",
    contextToken: "ctx-1",
    provider: "weflow-uia",
    replyObligationId: `reply-obligation:${"d".repeat(64)}`,
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-obligation-media", turnId: "turn-obligation-media" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.media.completed",
    payload: {
      threadId: "thread-obligation-media",
      turnId: "turn-obligation-media",
      itemId: "media-1",
      kind: "image",
      filePath: "D:/fixture/image.png",
      sha256: "e".repeat(64),
      idempotencyKey: "unstable-runtime-key",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-obligation-media", turnId: "turn-obligation-media" },
  });

  assert.equal(sent.length, 1);
  assert.match(sent[0].idempotencyKey, /^reply-obligation:[a-f0-9]{64}:delivery:[a-f0-9]{16}$/);
  assert.deepEqual(lifecycle.map(([kind]) => kind), ["started", "verified", "completed"]);
  assert.equal(lifecycle[0][1].messageKind, "generated_image");
  assert.equal(lifecycle[0][1].sha256, "e".repeat(64));
  assert.equal(lifecycle[1][1].localId, "61");
  assert.equal(lifecycle[2][1].hadFinalReply, true);
});

test("an ordinary reply keeps the provider of the channel it arrived on", async () => {
  // Measured 2026-10-01 on the first complete CUA turn: the reply payload carried
  // no provider, so it fell through to the official iLink API and was addressed
  // with a WeChat display name - `sendMessage ret=-3 errmsg=invalid arguments`.
  // The turn had run and produced an answer; the answer went nowhere.
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-cua", {
    userId: "文件传输助手",
    contextToken: "",
    provider: "wechat-cua",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-cua",
    turnId: "turn-cua",
    itemId: "item-cua",
    text: "answer from the model",
  });

  assert.equal(sent.length, 1, "the reply must be delivered exactly once");
  assert.equal(sent[0].provider, "wechat-cua", "an answer must go back over the channel its message arrived on");
  assert.equal(sent[0].userId, "文件传输助手");
});

test("an official-channel reply is left on the official channel", async () => {
  // The other half of the same rule: `weixin` is the default when no provider is
  // set, so it must stay unnamed rather than being copied around.
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-im", {
    userId: "o9cq803f7eEyaiOaPX094zYZyws0@im.wechat",
    contextToken: "ctx-im",
    provider: "weixin",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-im",
    turnId: "turn-im",
    itemId: "item-im",
    text: "official answer",
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].provider, undefined, "the official channel stays the implicit default");
  assert.equal(sent[0].contextToken, "ctx-im");
});

test("a turn that spoke and then chose silence is closed instead of left hanging", async () => {
  // Measured 2026-10-19 in the 美女 window: the opening promise ("好的，我来看一下这个视频")
  // went out, the final answer was {"action":"silent"}, and the chat ended on the promise with
  // no summary. Silence is still allowed - it just must not be the last word after the bot spoke.
  const promised = [];
  const { sent, streamDelivery } = createHarness({
    async sendText(payload, successful) {
      successful.push(payload);
      return { verified: true, localId: payload.messageKind === "progress" ? "61" : "62" };
    },
    async onReplyPromisedSilent(payload) { promised.push(payload); },
  });
  streamDelivery.queueReplyTargetForThread("thread-promised-silent", {
    userId: "user-1",
    contextToken: "ctx-1",
    provider: "weflow-uia",
    replyObligationId: `reply-obligation:${"c".repeat(64)}`,
  });

  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId: "thread-promised-silent", turnId: "turn-promised-silent" },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-promised-silent",
      turnId: "turn-promised-silent",
      itemId: "progress-1",
      text: "我先看看这个视频",
      phase: "commentary",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: {
      threadId: "thread-promised-silent",
      turnId: "turn-promised-silent",
      itemId: "final-silent",
      text: "{\"action\":\"silent\"}",
      phase: "final_answer",
    },
  });
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.completed",
    payload: { threadId: "thread-promised-silent", turnId: "turn-promised-silent" },
  });

  assert.equal(sent.length, 2, "the progress bubble plus exactly one closing line");
  assert.equal(sent[0].messageKind, "progress");
  assert.match(sent[1].text, /这条我先收着/);
  // The closing line is a plain text send, NOT a reply delivery: the obligation must record
  // `promised_silent` (the content never came), not `verified`.
  assert.equal(sent[1].messageKind, undefined);
  assert.equal(sent[1].idempotencyKey, undefined);
  assert.deepEqual(promised.map((entry) => entry.closingDelivered), [true]);
});

test("a silent turn that never spoke keeps its receipt-only semantics", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-quiet-receipt", {
    userId: "user-1",
    contextToken: "ctx-1",
    provider: "weflow-uia",
  });

  await runCompletedTurn(streamDelivery, {
    threadId: "thread-quiet-receipt",
    turnId: "turn-quiet-receipt",
    itemId: "item-quiet-receipt",
    text: "{\"action\":\"silent\"}",
  });

  assert.deepEqual(sent, [], "no promise was made, so nothing has to be closed");
});
