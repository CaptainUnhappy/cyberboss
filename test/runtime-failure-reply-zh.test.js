/**
 * The failure notice that reaches WeChat must be Chinese and actionable.
 *
 * Incident 2026-11-25: the model account ran out of balance overnight, every
 * handoff failed with `Internal error: turn failed: Insufficient Balance
 * (request_id: …)`, and the raw English string went straight into the chat as
 * "❌ Request failed …".
 */
const assert = require("node:assert/strict");
const test = require("node:test");

const { formatRuntimeFailureReply } = require("../src/core/app");

test("an insufficient-balance failure explains itself in Chinese and keeps the request id", () => {
  const text = formatRuntimeFailureReply(
    "Internal error: turn failed: Insufficient Balance (request_id: c41b7338-f0ae-48f1-9ab1-c7648aa050f6)"
  );
  assert.match(text, /^❌ 请求失败：模型账户余额不足/);
  assert.match(text, /请求编号：c41b7338-f0ae-48f1-9ab1-c7648aa050f6/);
  assert.equal(text.includes("Request failed"), false);
  assert.equal(text.includes("Insufficient Balance"), false);
});

test("a prompt already in flight is explained without the raw protocol text", () => {
  const text = formatRuntimeFailureReply(
    "Internal error: turn failed: Invalid params: a prompt is already in flight for this session"
  );
  assert.match(text, /上一条还在处理中/);
  assert.equal(text.includes("Invalid params"), false);
});

test("timeouts and connection failures get a Chinese reason", () => {
  assert.match(formatRuntimeFailureReply("Internal error: turn failed: request timed out"), /模型响应超时/);
  assert.match(formatRuntimeFailureReply("fetch failed"), /连不上模型服务/);
  assert.match(formatRuntimeFailureReply("connect ECONNREFUSED 127.0.0.1:1"), /连不上模型服务/);
});

test("an unknown upstream error keeps its detail but still reads Chinese", () => {
  const text = formatRuntimeFailureReply("Internal error: turn failed: something odd");
  assert.equal(text, "❌ 请求失败：something odd");
  assert.equal(formatRuntimeFailureReply(""), "❌ 请求失败：未知错误");
});

test("a standing balance failure notifies once an hour, not once per burst", () => {
  const { CyberbossApp } = require("../src/core/app");
  const host = { runtimeFailureNoticeAtMs: new Map() };
  const notify = CyberbossApp.prototype.shouldNotifyRuntimeFailure;
  const options = { messageText: "Internal error: turn failed: Insufficient Balance" };

  assert.equal(notify.call(host, "binding", "D:/w", options), true, "first notice goes out");
  assert.equal(notify.call(host, "binding", "D:/w", options), false, "same burst stays quiet");

  const key = "binding\u0000D:/w";
  host.runtimeFailureNoticeAtMs.set(key, Date.now() - 11 * 60_000);
  assert.equal(notify.call(host, "binding", "D:/w", options), false, "11 min later still quiet for balance");
  assert.equal(
    notify.call(host, "binding", "D:/w", { messageText: "Internal error: turn failed: something odd" }),
    true,
    "an ordinary flake still follows the 10-minute window"
  );
});
test("runtime event texts forwarded verbatim are localised too, without double prefixes", () => {
  const { formatFailureNotice } = require("../src/core/app");
  assert.match(
    formatFailureNotice("Internal error: turn failed: Insufficient Balance (request_id: abc-1)"),
    /^❌ 请求失败：模型账户余额不足/
  );
  const already = "❌ 请求失败：模型账户余额不足，充值后会自动恢复";
  assert.equal(formatFailureNotice(already), already);
  assert.equal(formatFailureNotice(""), "❌ 执行失败");
  assert.equal(formatFailureNotice("some unrelated text"), "some unrelated text");
});
