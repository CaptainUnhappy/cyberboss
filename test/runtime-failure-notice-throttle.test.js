"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { CyberbossApp } = require("../src/core/app");

/**
 * The 2026-10-20 incident: a wedged ACP session refused every prompt with
 * "Invalid params: a prompt is already in flight for this session", and every
 * fresh inbound turned that into its own ❌ line in WeChat. The failure is worth
 * one message; the repetition was the bug.
 */
function makeAppWithoutConstructor() {
  return Object.create(CyberbossApp.prototype);
}

test("a window is told about a runtime failure at most once per cool-down", () => {
  const app = makeAppWithoutConstructor();
  assert.equal(app.shouldNotifyRuntimeFailure("binding-a", "D:/ws"), true);
  assert.equal(app.shouldNotifyRuntimeFailure("binding-a", "D:/ws"), false);
  assert.equal(
    app.shouldNotifyRuntimeFailure("binding-b", "D:/ws"),
    true,
    "a second window keeps its own notice",
  );
  assert.equal(
    app.shouldNotifyRuntimeFailure("binding-a", "D:/other"),
    true,
    "a second workspace keeps its own notice",
  );
});

test("the notice cool-down expires so a new incident is still reported", () => {
  const app = makeAppWithoutConstructor();
  assert.equal(app.shouldNotifyRuntimeFailure("binding-a", "D:/ws"), true);
  const realNow = Date.now;
  Date.now = () => realNow() + 11 * 60_000;
  try {
    assert.equal(app.shouldNotifyRuntimeFailure("binding-a", "D:/ws"), true);
  } finally {
    Date.now = realNow;
  }
});
