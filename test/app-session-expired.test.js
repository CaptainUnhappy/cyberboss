const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  shouldLogSessionExpiredAttempt,
  formatSessionExpiredAttempt,
} = require("../src/core/app");

// 2026-10-30: the ilink poll answered errcode -14 (session expired), app.js threw, the
// process exited with code 1, and the watchdog restarted the whole stack every budget
// window - each new instance died the same way within ~80 seconds. The personal-WeChat
// channel was healthy the whole time: inbound is the direct DB reader and outbound is
// the injected bridge, and neither needs that session. The loop now backs off and keeps
// serving instead of taking the service down.
test("an expired session is logged sparingly and never printed as a fresh failure each minute", () => {
  assert.equal(shouldLogSessionExpiredAttempt(0), false, "no attempt, nothing to say");
  assert.equal(shouldLogSessionExpiredAttempt(1), true, "the first attempt is always printed");
  for (let streak = 2; streak < 10; streak += 1) {
    assert.equal(shouldLogSessionExpiredAttempt(streak), false, `attempt ${streak} must stay quiet`);
  }
  assert.equal(shouldLogSessionExpiredAttempt(10), true, "every tenth attempt keeps a long outage visible");
  assert.equal(shouldLogSessionExpiredAttempt(19), false);
  assert.equal(shouldLogSessionExpiredAttempt(20), true);
  assert.equal(shouldLogSessionExpiredAttempt("3"), false, "a numeric string is normalised, not trusted");

  const line = formatSessionExpiredAttempt(10);
  assert.match(line, /The WeChat session has expired\. Run `npm run login` again\./u);
  assert.match(line, /attempt 10/u);
  assert.match(line, /the other inbound sources keep running/u);
  assert.match(formatSessionExpiredAttempt(0), /attempt 1/u, "a missing streak still reads as the first attempt");
  assert.match(formatSessionExpiredAttempt("x"), /attempt 1/u);
});

test("the poll loop degrades the expired channel instead of killing the service", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "core", "app.js"), "utf8");
  const branch = source.indexOf("if (isSessionExpiredError(error)) {");
  assert.ok(branch > 0, "the session-expired branch must still exist");
  const nextCatch = source.indexOf("consecutiveFailures += 1;", branch);
  assert.ok(nextCatch > branch);
  const body = source.slice(branch, nextCatch);
  assert.match(body, /sessionExpiredStreak \+= 1;/u);
  assert.match(body, /await sleep\(SESSION_EXPIRED_RETRY_DELAY_MS\);/u);
  assert.match(body, /continue;/u, "the loop must keep going with the other inbound sources");
  assert.doesNotMatch(
    source,
    /throw new Error\("The WeChat session has expired\. Run `npm run login` again\."\)/u,
    "exiting the whole service for a degraded channel is what this change removed",
  );
  assert.match(source, /const SESSION_EXPIRED_RETRY_DELAY_MS = 60_000;/u);
});
