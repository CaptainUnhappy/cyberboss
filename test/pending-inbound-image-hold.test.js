/**
 * An image batch must wait (bounded) for the reader to replace a preview with a
 * better copy before the turn is built. 2026-11-30: the 521x358 copy landed 12 s
 * after the 180x124 preview and the swap was refused as "too late", so the model
 * answered from the thumbnail.
 */
const assert = require("node:assert/strict");
const test = require("node:test");

const { CyberbossApp } = require("../src/core/app");

const host = { config: { pendingInboundImageHoldMs: 30_000 } };
const hold = CyberbossApp.prototype.resolvePendingInboundImageHoldRemainingMs;

function draftWith(message, lastContentAtMs) {
  return { messages: [message], lastContentAtMs };
}

test("a preview with an attachment holds the batch until the window ends", () => {
  const now = Date.now();
  const draft = draftWith({
    attachments: [{ path: "C:/tmp/a.jpg" }],
    text: "（微信只下载了缩略图 180x124）",
  }, now - 5_000);
  assert.equal(hold.call(host, draft, now), 25_000);
});

test("the hold expires so an unreadable picture still gets answered", () => {
  const now = Date.now();
  const draft = draftWith({ attachments: [{ path: "C:/tmp/a.jpg" }], text: "（本地文件未取到：no key）" }, now - 31_000);
  assert.equal(hold.call(host, draft, now), 0);
});

test("a resolved picture or a text-only message never holds", () => {
  const now = Date.now();
  const resolved = draftWith({ attachments: [{ path: "C:/tmp/a.jpg" }], text: "看看这个" }, now - 1_000);
  assert.equal(hold.call(host, resolved, now), 0);
  const textOnly = draftWith({ attachments: [], text: "（微信只下载了缩略图）" }, now - 1_000);
  assert.equal(hold.call(host, textOnly, now), 0);
});

test("a draft without a content timestamp never holds forever", () => {
  const now = Date.now();
  const draft = { messages: [{ attachments: [{ path: "C:/tmp/a.jpg" }], text: "（微信只下载了缩略图）" }] };
  assert.equal(hold.call(host, draft, now), 0);
});

test("the hold can be disabled by configuration", () => {
  const now = Date.now();
  const draft = draftWith({ attachments: [{ path: "C:/tmp/a.jpg" }], text: "（微信只下载了缩略图）" }, now - 1_000);
  assert.equal(hold.call({ config: { pendingInboundImageHoldMs: 0 } }, draft, now), 0);
});
