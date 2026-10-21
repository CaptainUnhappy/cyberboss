const test = require("node:test");
const assert = require("node:assert/strict");

const {
  deriveTurnIntent,
  normalizeTurnIntent,
  buildOpeningProgressText,
  pickOngoingProgressText,
} = require("../src/core/turn-intent");
const { buildImplicitReferencedPrepared } = require("../src/core/inbound-turn");

test("a video link plus 总结 opens with the video, not the tool", () => {
  const intent = deriveTurnIntent({
    originalText: [
      "总结",
      "[链接] 让AI看完一个1小时的视频，它能不能真正理解发生了什么 https://b23.tv/VjPl254",
    ].join("\n\n"),
    text: "总结",
    contentKind: "text",
    contentUrl: "",
    attachments: [],
    quotedContexts: [],
  });

  assert.equal(intent.kind, "video");
  assert.equal(intent.opening, "好的，我来看一下这个视频");
  assert.equal(buildOpeningProgressText(intent), "好的，我来看一下这个视频");
  assert.equal(pickOngoingProgressText(intent, 0), "还在看这个视频");
});

test("the real link+总结 merge keeps the video in quoted context", () => {
  const prepared = buildImplicitReferencedPrepared({
    messages: [{
      originalText: "[链接] 让AI看完一个1小时的视频 https://b23.tv/VjPl254",
      text: "[链接] 让AI看完一个1小时的视频 https://b23.tv/VjPl254",
      contentKind: "link",
      contentTitle: "让AI看完一个1小时的视频",
      contentUrl: "https://b23.tv/VjPl254",
      attachments: [],
    }],
    prompt: { originalText: "总结", text: "总结" },
  });
  const intent = deriveTurnIntent(prepared);
  assert.equal(intent.kind, "video");
  assert.equal(intent.opening, "好的，我来看一下这个视频");
});

test("an article link opens with 这篇", () => {
  const intent = deriveTurnIntent({
    text: "看看这篇 https://example.com/post/1",
    quotedContexts: [],
    attachments: [],
  });
  assert.equal(intent.kind, "link");
  assert.equal(intent.opening, "好的，我来看一下这篇");
});

test("an image attachment opens with 这张图", () => {
  const intent = deriveTurnIntent({
    text: "总结",
    contentKind: "image",
    attachments: [{ kind: "image", fileName: "photo.jpg" }],
  });
  assert.equal(intent.kind, "image");
  assert.equal(intent.opening, "好，我先看看这张图");
});

test("a document attachment opens with 这份文件", () => {
  const intent = deriveTurnIntent({
    text: "看看这个",
    attachments: [{ kind: "file", fileName: "report.pdf" }],
  });
  assert.equal(intent.kind, "file");
  assert.equal(intent.opening, "好，我先把这份文件看一下");
});

test("a code task opens with the code", () => {
  const intent = deriveTurnIntent({
    text: "帮我修一下这个报错，测试也跑一下",
  });
  assert.equal(intent.kind, "code");
  assert.equal(intent.opening, "好，我先看一下现在的代码");
});

test("an ordinary task still gets a natural opening", () => {
  const intent = deriveTurnIntent({ text: "帮我查一下明天的天气" });
  assert.equal(intent.kind, "task");
  assert.equal(intent.opening, "好的，我先看一下");
});

test("a forwarded chat is source material, not the media inside it", () => {
  const intent = deriveTurnIntent({
    text: "合并转发\n\n[链接] 一个视频 https://b23.tv/VjPl254\n帮我回一句",
    quotedContexts: [{ kind: "link", title: "视频", url: "https://b23.tv/VjPl254" }],
  });
  assert.equal(intent.kind, "task");
  assert.equal(intent.opening, "好的，我先看一下");
});

test("ordinary chat gets no process bubble", () => {
  assert.equal(deriveTurnIntent({ text: "在吗" }), null);
  assert.equal(deriveTurnIntent({ text: "早" }), null);
  assert.equal(deriveTurnIntent({ text: "" }), null);
});

test("a receipt-only link does not promise work the turn may not do", () => {
  assert.equal(deriveTurnIntent({
    text: "https://example.com/post/1",
    sharedContent: true,
    explicitPrompt: false,
    quotedContexts: [],
    attachments: [],
  }), null);

  // The documented exception: a direct image/video is always a task.
  assert.equal(deriveTurnIntent({
    text: "",
    sharedContent: true,
    explicitPrompt: false,
    contentKind: "image",
    attachments: [{ kind: "image", fileName: "photo.jpg" }],
  }).kind, "image");
});

test("a voice attachment opens with the voice", () => {
  const intent = deriveTurnIntent({
    text: "听一下",
    contentKind: "voice",
    attachments: [{ kind: "voice", mimeType: "audio/wav" }],
  });
  assert.equal(intent.kind, "audio");
  assert.equal(intent.opening, "好，我先把这段语音听完");
});

test("intent normalization drops incomplete values", () => {
  assert.equal(normalizeTurnIntent(null), null);
  assert.equal(normalizeTurnIntent({ kind: "video" }), null);
  assert.deepEqual(normalizeTurnIntent({
    kind: "video",
    opening: "好的，我来看一下这个视频",
    ongoing: ["还在看", "", "稍等"],
  }), {
    kind: "video",
    opening: "好的，我来看一下这个视频",
    ongoing: ["还在看", "稍等"],
  });
});
