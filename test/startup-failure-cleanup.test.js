const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  closeRuntimeAfterFailedStart,
  scheduleForcedExitAfterStartupFailure,
} = require("../src/index");

// 2026-10-27: `dsh request timed out: initialize` left the bot process alive with a
// live pid file for 50 minutes. `CyberbossApp.start()` had thrown before the
// try/finally that closes its components, so the runtime child's stdio pipes kept
// the event loop alive and every later start was refused as "already running".
// These assertions pin the cleanup and the bounded exit that turn that shape into
// a clean failure (see .agents/notes/implemented/bug-fix/
// 2026-10-27-acp-initialize-timeout-wedges-startup.md).
test("a failed start closes the runtime adapter instead of leaking its child", async () => {
  const calls = [];
  const app = { runtimeAdapter: { close: async () => { calls.push("close"); } } };
  await closeRuntimeAfterFailedStart(app);
  assert.deepEqual(calls, ["close"]);
});

test("cleanup is best effort: a close error is logged, never thrown over the startup error", async () => {
  const logged = [];
  const app = { runtimeAdapter: { close: async () => { throw new Error("close failed"); } } };
  await closeRuntimeAfterFailedStart(app, { error: (line) => logged.push(line) });
  assert.deepEqual(logged, ["[cyberboss] startup cleanup failed: close failed"]);
});

test("a start that failed before the app was built has nothing to clean up", async () => {
  await assert.doesNotReject(closeRuntimeAfterFailedStart(undefined, { error: () => {} }));
  await assert.doesNotReject(closeRuntimeAfterFailedStart({}, { error: () => {} }));
  await assert.doesNotReject(closeRuntimeAfterFailedStart({ runtimeAdapter: {} }, { error: () => {} }));
});

test("the forced exit is a bounded last resort, not an immediate kill", async () => {
  const exits = [];
  scheduleForcedExitAfterStartupFailure({ delayMs: 10, exit: (code) => exits.push(code) });
  assert.deepEqual(exits, [], "nothing exits synchronously");
  const deadline = Date.now() + 1000;
  while (!exits.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(exits, [1], "a surviving handle is cut after the grace period");
});

test("the start failure path wires cleanup and the bounded exit before rethrowing", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "index.js"), "utf8");
  const startIndex = source.indexOf('if (command === "start")');
  const nextCommandIndex = source.indexOf('if (command === "tool-mcp-server")');
  assert.ok(startIndex >= 0 && nextCommandIndex > startIndex, "the start branch must still exist");
  const block = source.slice(startIndex, nextCommandIndex);
  assert.match(
    block,
    /catch \(error\)[\s\S]*scheduleForcedExitAfterStartupFailure\(\)[\s\S]*closeRuntimeAfterFailedStart\(app\)[\s\S]*throw error/,
    "the bound must be scheduled before cleanup, or a cleanup that never returns would defeat it",
  );
});
