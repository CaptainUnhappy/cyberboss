const test = require("node:test");
const assert = require("node:assert/strict");

const { StreamDelivery } = require("../src/core/stream-delivery");

/**
 * Progress is no longer a 【进度】 status feed. Model commentary is the primary
 * source and reaches the user as ordinary bubbles; tool events are a fallback
 * that speaks in plain Chinese and is bounded so a long turn cannot flood the
 * chat. These tests pin the cadence, the wording and the separation from the
 * final answer.
 */
function createHarness(options = {}) {
  const sent = [];
  const streamDelivery = new StreamDelivery({
    channelAdapter: {
      async sendText(payload) {
        sent.push(payload);
        return { verified: true, localId: String(sent.length) };
      },
      async sendFile(payload) {
        sent.push(payload);
        return { verified: true };
      },
      getKnownContextTokens() {
        return {};
      },
    },
    sessionStore: { findBindingForThreadId: () => null },
    ...options,
  });
  return { sent, streamDelivery };
}

function queueTarget(streamDelivery, threadId, extra = {}) {
  streamDelivery.queueReplyTargetForThread(threadId, {
    userId: "user-1",
    contextToken: "ctx-1",
    replyObligationId: `obligation-${threadId}`,
    ...extra,
  });
}

async function startTurn(streamDelivery, threadId, turnId, { ageMs = 10_001 } = {}) {
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.turn.started",
    payload: { threadId, turnId },
  });
  const state = streamDelivery.stateByRunKey?.get(`${threadId}:${turnId}`);
  if (state) {
    state.turnStartedAtMs = Date.now() - ageMs;
  }
}

async function toolStarted(streamDelivery, { threadId, turnId, itemId, toolType, command, toolDescription }) {
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.tool.started",
    payload: { threadId, turnId, itemId, toolType, command, toolDescription },
  });
}

async function commentary(streamDelivery, { threadId, turnId, itemId, text }) {
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: { threadId, turnId, itemId, text, phase: "commentary" },
  });
}

function progressMessages(sent) {
  return sent.filter((entry) => entry.messageKind === "progress");
}

function expireToolThrottle(streamDelivery) {
  for (const state of streamDelivery.stateByRunKey.values()) {
    state.lastToolProgressAtMs = Date.now() - 20_001;
  }
}

test("the first process bubble follows the user's intent, not the tool", async () => {
  const { sent, streamDelivery } = createHarness({ openingProgressDelayMs: 5 });
  const threadId = "thread-intent";
  queueTarget(streamDelivery, threadId, {
    turnIntent: {
      kind: "video",
      opening: "好的，我来看一下这个视频",
      ongoing: ["还在看这个视频", "视频有点长，我还在整理"],
    },
  });
  await startTurn(streamDelivery, threadId, "turn-intent");

  await new Promise((resolve) => setTimeout(resolve, 30));
  const progress = progressMessages(sent);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].text, "好的，我来看一下这个视频");

  // The next tool fallback stays at the task level instead of naming the tool.
  for (const state of streamDelivery.stateByRunKey.values()) {
    state.lastToolProgressAtMs = Date.now() - 20_001;
  }
  await toolStarted(streamDelivery, {
    threadId, turnId: "turn-intent", itemId: "call-1", toolType: "pwsh", command: "ffmpeg -i video.mp4",
  });
  assert.equal(progressMessages(sent)[1].text, "还在看这个视频");
});

test("model commentary before the opening timer wins and cancels it", async () => {
  const { sent, streamDelivery } = createHarness({ openingProgressDelayMs: 20 });
  const threadId = "thread-intent-commentary";
  queueTarget(streamDelivery, threadId, {
    turnIntent: {
      kind: "video",
      opening: "好的，我来看一下这个视频",
      ongoing: ["还在看这个视频"],
    },
  });
  await startTurn(streamDelivery, threadId, "turn-intent-commentary");

  await commentary(streamDelivery, {
    threadId,
    turnId: "turn-intent-commentary",
    itemId: "commentary-1",
    text: "我先打开这个链接看看。",
  });
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.deepEqual(progressMessages(sent).map((entry) => entry.text), ["我先打开这个链接看看。"]);
});

test("a model that copies the old tool-log opening is steered back to the task", async () => {
  const { sent, streamDelivery } = createHarness({ openingProgressDelayMs: 60_000 });
  const threadId = "thread-intent-copy";
  queueTarget(streamDelivery, threadId, {
    turnIntent: {
      kind: "video",
      opening: "好的，我来看一下这个视频",
      ongoing: ["还在看这个视频"],
    },
  });
  await startTurn(streamDelivery, threadId, "turn-intent-copy");

  await commentary(streamDelivery, {
    threadId,
    turnId: "turn-intent-copy",
    itemId: "commentary-1",
    text: "我先跑一条命令",
  });

  assert.deepEqual(progressMessages(sent).map((entry) => entry.text), ["好的，我来看一下这个视频"]);
});

test("ordinary chat has no opening bubble", async () => {
  const { sent, streamDelivery } = createHarness({ openingProgressDelayMs: 5 });
  const threadId = "thread-chat";
  queueTarget(streamDelivery, threadId);
  await startTurn(streamDelivery, threadId, "turn-chat");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(progressMessages(sent), []);
});

test("no fallback progress inside the first ten seconds after 处理中", async () => {
  const { sent, streamDelivery } = createHarness();
  const threadId = "thread-quiet";
  const turnId = "turn-quiet";
  queueTarget(streamDelivery, threadId);
  await streamDelivery.handleRuntimeEvent({ type: "runtime.turn.started", payload: { threadId, turnId } });

  await toolStarted(streamDelivery, { threadId, turnId, itemId: "call-1", toolType: "pwsh", command: "echo hi" });
  assert.deepEqual(progressMessages(sent), [], "处理中 must stand alone for ten seconds");

  streamDelivery.stateByRunKey.get(`${threadId}:${turnId}`).turnStartedAtMs = Date.now() - 10_001;
  await toolStarted(streamDelivery, { threadId, turnId, itemId: "call-2", toolType: "pwsh", command: "echo hi" });
  assert.equal(progressMessages(sent).length, 1, "progress resumes once the quiet window has passed");
});

test("fallback progress is a natural sentence, not a tool log", async () => {
  const { sent, streamDelivery } = createHarness();
  const threadId = "thread-natural";
  queueTarget(streamDelivery, threadId);
  await startTurn(streamDelivery, threadId, "turn-natural");

  await toolStarted(streamDelivery, {
    threadId, turnId: "turn-natural", itemId: "call-1", toolType: "pwsh", command: "Get-Date",
  });

  const progress = progressMessages(sent);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].text, "我先跑一条命令：Get-Date");
  assert.doesNotMatch(progress[0].text, /pwsh|正在执行|【进度】/u);
  assert.doesNotMatch(progress[0].text, /[（）]/u);
});

test("test and git commands are described by what they do", async () => {
  const { sent, streamDelivery } = createHarness();
  const threadId = "thread-verbs";
  queueTarget(streamDelivery, threadId);
  await startTurn(streamDelivery, threadId, "turn-verbs");

  await toolStarted(streamDelivery, {
    threadId, turnId: "turn-verbs", itemId: "call-1", toolType: "pwsh", command: "npm test",
  });
  expireToolThrottle(streamDelivery);
  await toolStarted(streamDelivery, {
    threadId, turnId: "turn-verbs", itemId: "call-2", toolType: "pwsh", command: "git status",
  });

  assert.deepEqual(progressMessages(sent).map((entry) => entry.text), [
    "我先跑一下测试",
    "在看一下改动",
  ]);
});

test("multiple tool steps produce multiple short bubbles over time", async () => {
  const { sent, streamDelivery } = createHarness();
  const threadId = "thread-multi";
  queueTarget(streamDelivery, threadId);
  await startTurn(streamDelivery, threadId, "turn-multi");

  await toolStarted(streamDelivery, {
    threadId, turnId: "turn-multi", itemId: "call-1", toolType: "ops_bash", command: "npm test",
  });
  expireToolThrottle(streamDelivery);
  await toolStarted(streamDelivery, {
    threadId, turnId: "turn-multi", itemId: "call-2", toolType: "apply_patch", command: "src/app.js",
  });
  expireToolThrottle(streamDelivery);
  await toolStarted(streamDelivery, {
    threadId, turnId: "turn-multi", itemId: "call-3", toolType: "web_search", command: "Poke bot docs",
  });

  assert.deepEqual(progressMessages(sent).map((entry) => entry.text), [
    "我先跑一下测试",
    "在改文件",
    "在查资料",
  ]);
});

test("a commentary reply becomes ordinary bubbles and may carry two thoughts", async () => {
  const { sent, streamDelivery } = createHarness();
  const threadId = "thread-commentary";
  queueTarget(streamDelivery, threadId);
  await startTurn(streamDelivery, threadId, "turn-commentary");

  await commentary(streamDelivery, {
    threadId,
    turnId: "turn-commentary",
    itemId: "commentary-1",
    text: "【进度】我先看一下这份资料。\n\n看完再给你结论。",
  });

  const progress = progressMessages(sent);
  assert.equal(progress.length, 2);
  assert.deepEqual(progress.map((entry) => entry.text), ["我先看一下这份资料。", "看完再给你结论。"]);
  assert.ok(progress.every((entry) => !entry.text.includes("【进度】")));
});

test("a tool event right after commentary is not repeated in another voice", async () => {
  const { sent, streamDelivery } = createHarness();
  const threadId = "thread-dedupe";
  queueTarget(streamDelivery, threadId);
  await startTurn(streamDelivery, threadId, "turn-dedupe");

  await commentary(streamDelivery, {
    threadId, turnId: "turn-dedupe", itemId: "commentary-1", text: "我先看一下项目结构。",
  });
  await toolStarted(streamDelivery, {
    threadId, turnId: "turn-dedupe", itemId: "call-1", toolType: "pwsh", command: "Get-Date",
  });

  assert.equal(progressMessages(sent).length, 1, "the model already said what this step is doing");
});

test("identical progress text is not repeated", async () => {
  const { sent, streamDelivery } = createHarness();
  const threadId = "thread-repeat";
  queueTarget(streamDelivery, threadId);
  await startTurn(streamDelivery, threadId, "turn-repeat");

  await toolStarted(streamDelivery, {
    threadId, turnId: "turn-repeat", itemId: "call-1", toolType: "pwsh", command: "echo hi",
  });
  expireToolThrottle(streamDelivery);
  await toolStarted(streamDelivery, {
    threadId, turnId: "turn-repeat", itemId: "call-2", toolType: "pwsh", command: "echo hi",
  });

  assert.equal(progressMessages(sent).length, 1);
});

test("progress is capped per turn and never replaces the final answer", async () => {
  const { sent, streamDelivery } = createHarness();
  const threadId = "thread-cap";
  queueTarget(streamDelivery, threadId);
  await startTurn(streamDelivery, threadId, "turn-cap");

  for (let index = 1; index <= 12; index += 1) {
    expireToolThrottle(streamDelivery);
    await toolStarted(streamDelivery, {
      threadId,
      turnId: "turn-cap",
      itemId: `call-${index}`,
      toolType: "pwsh",
      command: `echo ${index}`,
    });
  }
  await streamDelivery.handleRuntimeEvent({
    type: "runtime.reply.completed",
    payload: { threadId, turnId: "turn-cap", itemId: "answer", text: "done", phase: "final_answer" },
  });

  assert.equal(progressMessages(sent).length, 8, "a long turn must not flood the chat");
  const finals = sent.filter((entry) => entry.messageKind !== "progress");
  assert.equal(finals.length, 1);
  assert.equal(finals[0].text, "done");
});

test("a tool event with nothing to describe reports nothing", async () => {
  const { sent, streamDelivery } = createHarness();
  const threadId = "thread-empty";
  queueTarget(streamDelivery, threadId);
  await startTurn(streamDelivery, threadId, "turn-empty");
  await toolStarted(streamDelivery, { threadId, turnId: "turn-empty", itemId: "call-x" });
  assert.deepEqual(progressMessages(sent), []);
});

test("quick read-only inspection is not announced", async () => {
  for (const toolType of ["read", "grep", "glob", "Read", "ops_inspect_local_file"]) {
    const { sent, streamDelivery } = createHarness();
    const threadId = `thread-read-${toolType}`;
    queueTarget(streamDelivery, threadId);
    await startTurn(streamDelivery, threadId, "turn-read");
    await toolStarted(streamDelivery, {
      threadId, turnId: "turn-read", itemId: "call-1", toolType, command: toolType,
    });
    assert.deepEqual(progressMessages(sent), [], `${toolType} must stay quiet`);
  }
});

test("a silent delivery policy produces no progress at all", async () => {
  const { sent, streamDelivery } = createHarness();
  streamDelivery.queueReplyTargetForThread("thread-silent", {
    userId: "user-1",
    contextToken: "ctx-1",
    deliveryPolicy: "silent",
  });
  await startTurn(streamDelivery, "thread-silent", "turn-silent");
  await commentary(streamDelivery, {
    threadId: "thread-silent", turnId: "turn-silent", itemId: "c-1", text: "还在处理。",
  });
  await toolStarted(streamDelivery, {
    threadId: "thread-silent", turnId: "turn-silent", itemId: "call-1", toolType: "pwsh", command: "echo hi",
  });
  assert.deepEqual(sent, [], "background turns must stay silent");
});

test("a long command is omitted instead of pasted whole", async () => {
  const { sent, streamDelivery } = createHarness();
  const threadId = "thread-long";
  queueTarget(streamDelivery, threadId);
  await startTurn(streamDelivery, threadId, "turn-long");
  await toolStarted(streamDelivery, {
    threadId,
    turnId: "turn-long",
    itemId: "call-1",
    toolType: "pwsh",
    command: `Set-Content -LiteralPath 'C:\\very\\long\\path' -Value '${"x".repeat(400)}'`,
  });
  const progress = progressMessages(sent);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].text, "我先跑一条命令");
  assert.ok(progress[0].text.length < 100);
});
