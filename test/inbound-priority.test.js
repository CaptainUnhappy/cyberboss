const test = require("node:test");
const assert = require("node:assert/strict");

const {
  PRIORITY_NORMAL,
  PRIORITY_PREEMPT,
  PRIORITY_STEER,
  applyInboundPriority,
  buildPriorityAnnotation,
  isPriorityInbound,
  normalizePriority,
  parseInboundPriority,
  priorityRank,
} = require("../src/core/inbound-priority");
const { CyberbossApp } = require("../src/core/app");
const { buildInboundDraft, assembleRuntimeTurnText } = require("../src/core/inbound-turn");

test("a single bang marks a steer message and strips the marker", () => {
  const parsed = parseInboundPriority("!改一下方向，先做 B 方案");
  assert.equal(parsed.priority, PRIORITY_STEER);
  assert.equal(parsed.text, "改一下方向，先做 B 方案");
  assert.equal(parsed.originalText, "!改一下方向，先做 B 方案");
  assert.equal(parsed.marked, true);
});
test("a double bang marks a preempt message and strips both markers", () => {
  const parsed = parseInboundPriority("!!停，改成先发邮件");
  assert.equal(parsed.priority, PRIORITY_PREEMPT);
  assert.equal(parsed.text, "停，改成先发邮件");
  assert.equal(parsed.marked, true);
});

test("space after the marker is part of the scaffold, not the payload", () => {
  assert.equal(parseInboundPriority("! 看这个").text, "看这个");
  assert.equal(parseInboundPriority("!!  看这个").text, "看这个");
  assert.equal(parseInboundPriority("! 看这个").priority, PRIORITY_STEER);
  assert.equal(parseInboundPriority("!!  看这个").priority, PRIORITY_PREEMPT);
});

test("a bare marker with no payload stays ordinary text", () => {
  for (const value of ["!", "!!", "! ", "!!   ", "!\n"]) {
    const parsed = parseInboundPriority(value);
    assert.equal(parsed.priority, PRIORITY_NORMAL, `expected ${JSON.stringify(value)} to stay ordinary`);
    assert.equal(parsed.text, value);
    assert.equal(parsed.marked, false);
  }
});

test("text without a marker is untouched", () => {
  const parsed = parseInboundPriority("普通消息");
  assert.equal(parsed.priority, PRIORITY_NORMAL);
  assert.equal(parsed.text, "普通消息");
  assert.equal(parsed.originalText, "普通消息");
  assert.equal(parsed.marked, false);
});

test("marker-looking text mid-message is not a marker", () => {
  assert.equal(parseInboundPriority("删除这个 !important").priority, PRIORITY_NORMAL);
  assert.equal(parseInboundPriority("中!文").priority, PRIORITY_NORMAL);
});

test("a marker glued to a single word stays literal unless the text crosses a script boundary", () => {
  // `!important` is an ASCII word the user typed; there is no payload to split off.
  assert.equal(parseInboundPriority("!important").priority, PRIORITY_NORMAL);
  assert.equal(parseInboundPriority("!important").text, "!important");
  assert.equal(parseInboundPriority("!!important").priority, PRIORITY_NORMAL);
  // Chinese is where interjections actually happen, and nobody types a space after
  // the marker there, so a script boundary counts as the separator.
  assert.equal(parseInboundPriority("!改一下方向").priority, PRIORITY_STEER);
  assert.equal(parseInboundPriority("!改一下方向").text, "改一下方向");
  assert.equal(parseInboundPriority("!!停").priority, PRIORITY_PREEMPT);
  assert.equal(parseInboundPriority("!!停").text, "停");
  assert.equal(parseInboundPriority("!!停，改成先发邮件").priority, PRIORITY_PREEMPT);
});

test("a backslash escapes a literal leading bang", () => {
  const parsed = parseInboundPriority("\\!important 是 CSS 的写法");
  assert.equal(parsed.priority, PRIORITY_NORMAL);
  assert.equal(parsed.text, "!important 是 CSS 的写法");
  assert.equal(parsed.originalText, "\\!important 是 CSS 的写法");
  assert.equal(parsed.marked, false);
});

test("non-string input degrades to an ordinary empty message", () => {
  for (const value of [undefined, null, 42, {}, []]) {
    const parsed = parseInboundPriority(value);
    assert.equal(parsed.priority, PRIORITY_NORMAL);
    assert.equal(parsed.text, "");
    assert.equal(parsed.marked, false);
  }
});

test("applyInboundPriority returns only the routing pair", () => {
  assert.deepEqual(applyInboundPriority("!快"), { priority: PRIORITY_STEER, text: "快" });
  assert.deepEqual(applyInboundPriority("慢"), { priority: PRIORITY_NORMAL, text: "慢" });
});

test("priority ranks order preempt above steer above ordinary", () => {
  assert.ok(priorityRank(PRIORITY_PREEMPT) > priorityRank(PRIORITY_STEER));
  assert.ok(priorityRank(PRIORITY_STEER) > priorityRank(PRIORITY_NORMAL));
  assert.equal(priorityRank("PREEMPT"), priorityRank(PRIORITY_PREEMPT));
  assert.equal(priorityRank("unknown"), priorityRank(PRIORITY_NORMAL));
  assert.equal(priorityRank(undefined), priorityRank(PRIORITY_NORMAL));
});

test("normalizePriority is closed over the known vocabulary", () => {
  assert.equal(normalizePriority("steer"), PRIORITY_STEER);
  assert.equal(normalizePriority(" Preempt "), PRIORITY_PREEMPT);
  assert.equal(normalizePriority("constructor"), PRIORITY_NORMAL);
  assert.equal(normalizePriority("toString"), PRIORITY_NORMAL);
  assert.equal(isPriorityInbound(PRIORITY_STEER), true);
  assert.equal(isPriorityInbound(""), false);
});

test("annotations never claim an interruption that did not happen", () => {
  assert.equal(buildPriorityAnnotation(PRIORITY_NORMAL), "");

  const live = buildPriorityAnnotation(PRIORITY_STEER);
  assert.match(live, /while you were working/);
  assert.match(live, /priority/);

  const notInterrupted = buildPriorityAnnotation(PRIORITY_STEER, { interrupted: false });
  assert.doesNotMatch(notInterrupted, /interrupted/);
  assert.match(notInterrupted, /priority/);

  assert.match(buildPriorityAnnotation(PRIORITY_PREEMPT, { interrupted: true }), /interrupted/);
  assert.doesNotMatch(buildPriorityAnnotation(PRIORITY_PREEMPT), /interrupted/);
  assert.match(buildPriorityAnnotation(PRIORITY_PREEMPT), /urgent/);
});

test("the inbound draft cleans the model-facing text and keeps the original", () => {
  const draft = buildInboundDraft({ text: "!改一下方向", senderId: "u1", provider: "weflow-uia" });
  assert.equal(draft.priority, PRIORITY_STEER);
  assert.equal(draft.text, "改一下方向");
  assert.equal(draft.originalText, "!改一下方向");

  const ordinary = buildInboundDraft({ text: "普通消息", senderId: "u1", provider: "weflow-uia" });
  assert.equal(ordinary.priority, PRIORITY_NORMAL);
  assert.equal(ordinary.text, "普通消息");
});

test("the turn text tells the model a priority inbound is the priority", () => {
  const preempt = assembleRuntimeTurnText({
    prepared: buildInboundDraft({ text: "!!先发邮件", senderId: "u1", provider: "weflow-uia" }),
    config: {},
    interrupted: true,
  });
  assert.match(preempt, /先发邮件/);
  assert.doesNotMatch(preempt, /!!先发邮件/);
  assert.match(preempt, /interrupted/i);

  const steer = assembleRuntimeTurnText({
    prepared: buildInboundDraft({ text: "!先发邮件", senderId: "u1", provider: "weflow-uia" }),
    config: {},
  });
  assert.match(steer, /先发邮件/);
  assert.doesNotMatch(steer, /!先发邮件/);
  assert.match(steer, /priority/i);
});

test("an ordinary turn carries no priority annotation", () => {
  const prepared = buildInboundDraft({ text: "普通消息", senderId: "u1", provider: "weflow-uia" });
  const text = assembleRuntimeTurnText({ prepared, config: {} });
  assert.doesNotMatch(text, /priority/i);
});

test("turn preemption is claimed only for runtimes that can cancel one turn", () => {
  const supports = CyberbossApp.prototype.runtimeSupportsTurnPreemption;
  assert.equal(supports.call({ runtimeAdapter: { describe: () => ({ runtime: "dsh-acp" }) } }), true);
  assert.equal(supports.call({ runtimeAdapter: { describe: () => "dsh-acp" } }), true);
  // The sdk surface cancels by tearing the whole workspace runtime down, which
  // would abandon every other chat in it.
  assert.equal(supports.call({ runtimeAdapter: { describe: () => ({ runtime: "dsh" }) } }), false);
  assert.equal(supports.call({ runtimeAdapter: { describe: () => ({ runtime: "codex" }) } }), false);
  assert.equal(supports.call({ runtimeAdapter: { describe: () => ({ runtime: "claudecode" }) } }), false);
  assert.equal(supports.call({}), false);
});

test("a preempt inbound asks the runtime to cancel the running turn", async () => {
  const cancelled = [];
  const appLike = {
    runtimeAdapter: {
      describe: () => ({ runtime: "dsh-acp" }),
      getSessionStore: () => ({ getThreadIdForWorkspace: () => "thread-1" }),
      async cancelTurn(payload) { cancelled.push(payload); return { threadId: payload.threadId }; },
    },
    threadStateStore: { getThreadState: () => ({ turnId: "turn-9", status: "running" }) },
    runtimeSupportsTurnPreemption: CyberbossApp.prototype.runtimeSupportsTurnPreemption,
  };

  const handled = await CyberbossApp.prototype.preemptRunningTurnForPriorityInbound.call(appLike, {
    bindingKey: "binding-1",
    workspaceRoot: "D:/workspace",
    prepared: { priority: PRIORITY_PREEMPT, messageId: "m1" },
  });

  assert.equal(handled, true);
  assert.deepEqual(cancelled, [{ threadId: "thread-1", turnId: "turn-9", workspaceRoot: "D:/workspace" }]);
});

test("a preempt inbound on a runtime without per-turn cancel is demoted, not dropped", async () => {
  const demoted = [];
  const appLike = {
    runtimeAdapter: {
      describe: () => ({ runtime: "dsh" }),
      getSessionStore: () => ({ getThreadIdForWorkspace: () => "thread-1" }),
      async cancelTurn() { throw new Error("must not be called"); },
    },
    threadStateStore: { getThreadState: () => ({ turnId: "turn-9", status: "running" }) },
    runtimeSupportsTurnPreemption: CyberbossApp.prototype.runtimeSupportsTurnPreemption,
    demotePriorityInboundToSteer(payload) { demoted.push(payload); return true; },
  };

  const handled = await CyberbossApp.prototype.preemptRunningTurnForPriorityInbound.call(appLike, {
    bindingKey: "binding-1",
    workspaceRoot: "D:/workspace",
    prepared: { priority: PRIORITY_PREEMPT, messageId: "m1" },
  });

  assert.equal(handled, false);
  assert.equal(demoted.length, 1);
});

test("a steer inbound never triggers cancellation", async () => {
  const appLike = {
    runtimeAdapter: {
      describe: () => ({ runtime: "dsh-acp" }),
      getSessionStore: () => ({ getThreadIdForWorkspace: () => "thread-1" }),
      async cancelTurn() { throw new Error("must not be called"); },
    },
    threadStateStore: { getThreadState: () => ({ turnId: "turn-9", status: "running" }) },
    runtimeSupportsTurnPreemption: CyberbossApp.prototype.runtimeSupportsTurnPreemption,
  };

  const handled = await CyberbossApp.prototype.preemptRunningTurnForPriorityInbound.call(appLike, {
    bindingKey: "binding-1",
    workspaceRoot: "D:/workspace",
    prepared: { priority: PRIORITY_STEER, messageId: "m1" },
  });

  assert.equal(handled, false);
});

test("preempt does nothing when no turn is running", async () => {
  const appLike = {
    runtimeAdapter: {
      describe: () => ({ runtime: "dsh-acp" }),
      getSessionStore: () => ({ getThreadIdForWorkspace: () => "thread-1" }),
      async cancelTurn() { throw new Error("must not be called"); },
    },
    threadStateStore: { getThreadState: () => ({ turnId: "", status: "idle" }) },
    runtimeSupportsTurnPreemption: CyberbossApp.prototype.runtimeSupportsTurnPreemption,
  };

  const handled = await CyberbossApp.prototype.preemptRunningTurnForPriorityInbound.call(appLike, {
    bindingKey: "binding-1",
    workspaceRoot: "D:/workspace",
    prepared: { priority: PRIORITY_PREEMPT, messageId: "m1" },
  });

  assert.equal(handled, false);
});

test("demoting a preempt inbound rewrites the queued copy in place", () => {  const scopeKey = "binding-1::D:/workspace";
  const appLike = {
    pendingInboundByScope: new Map([[
      scopeKey,
      {
        bindingKey: "binding-1",
        workspaceRoot: "D:/workspace",
        messages: [
          { pendingId: "m1", priority: PRIORITY_PREEMPT },
          { pendingId: "m2", priority: PRIORITY_NORMAL },
        ],
      },
    ]]),
  };

  const demoted = CyberbossApp.prototype.demotePriorityInboundToSteer.call(appLike, {
    bindingKey: "binding-1",
    workspaceRoot: "D:/workspace",
    prepared: { messageId: "m1" },
  });

  assert.equal(demoted, true);
  const messages = appLike.pendingInboundByScope.get(scopeKey).messages;
  assert.equal(messages[0].priority, PRIORITY_STEER);
  assert.equal(messages[1].priority, PRIORITY_NORMAL);
});
