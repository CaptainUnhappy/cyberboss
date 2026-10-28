const assert = require("node:assert/strict");
const test = require("node:test");

const { AcpRpcClient } = require("../src/adapters/runtime/dsh-acp/rpc-client");

// 2026-10-28: every console restart occasionally hung at "dsh request timed out:
// initialize" while the same ACP child answered in 10-30s outside the bot. A
// logged proxy showed the frame leaving the bot and the child never answering;
// replaying the same initialize every 5s made the child answer (44s after spawn,
// several answers at once). These tests pin the replay budget, not the transport.
function makeClient(requestImpl, { initializeTimeoutMs = 500 } = {}) {
  const client = new AcpRpcClient({ dshBin: "unused", initializeTimeoutMs });
  client.start = () => {};
  client.isRunning = () => true;
  client.request = requestImpl;
  return client;
}

const agentResult = {
  agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" },
  agentCapabilities: { sessionCapabilities: { close: {}, list: {}, resume: {} } },
};

test("a swallowed initialize frame is re-sent until the agent answers", async () => {
  const attempts = [];
  const client = makeClient(async (method, params, options) => {
    attempts.push({ method, options });
    if (attempts.length < 3) {
      throw new Error("dsh request timed out: initialize");
    }
    return agentResult;
  }, { initializeTimeoutMs: 5000 });

  const result = await client.initialize();
  assert.equal(result, agentResult);
  assert.equal(attempts.length, 3, "the frame is replayed, not abandoned after one timeout");
  assert.ok(attempts.every((attempt) => attempt.method === "initialize"));
  assert.ok(attempts.every((attempt) => attempt.options.timeoutMs <= 5000));
});

test("a non-timeout initialize failure is surfaced immediately", async () => {
  let calls = 0;
  const client = makeClient(async () => {
    calls += 1;
    throw new Error("dsh runtime exited (code=1)");
  });

  await assert.rejects(client.initialize(), /dsh runtime exited/);
  assert.equal(calls, 1, "a dead runtime must not be retried as if the frame were lost");
});

test("the replay stops when the overall initialize budget expires", async () => {
  let calls = 0;
  const client = makeClient(async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 15));
    throw new Error("dsh request timed out: initialize");
  }, { initializeTimeoutMs: 60 });

  await assert.rejects(client.initialize(), /dsh request timed out: initialize/);
  assert.ok(calls >= 2, "at least one replay before the budget ran out");
});
