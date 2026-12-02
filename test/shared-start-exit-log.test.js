const assert = require("node:assert/strict");
const test = require("node:test");

const { formatServiceChildExit } = require("../scripts/shared-start");

// Measured twice: 2026-10-19T01:32Z and 2026-10-23T08:51Z the service died with no trace
// at all - log stops mid-tick, no fatal stderr, no Windows Application Error / WER entry.
// The launcher knew the exit code or signal and threw it away, which is why neither death
// could be attributed. These assertions pin the line that now records it.
test("the launcher records how the service child ended instead of discarding it", () => {
  assert.equal(
    formatServiceChildExit({ pid: 29932, code: 1, at: "2026-10-23T08:51:16.000Z" }),
    "[cyberboss] service child pid=29932 exited at 2026-10-23T08:51:16.000Z code=1",
  );
  assert.equal(
    formatServiceChildExit({ pid: 29932, code: 0, at: "2026-10-23T08:51:16.000Z" }),
    "[cyberboss] service child pid=29932 exited at 2026-10-23T08:51:16.000Z code=0",
    "a clean exit is still worth one line: it distinguishes 'asked to stop' from 'died'",
  );
  assert.equal(
    formatServiceChildExit({ pid: 29932, code: 1, signal: "SIGTERM", at: "2026-10-23T08:51:16.000Z" }),
    "[cyberboss] service child pid=29932 exited at 2026-10-23T08:51:16.000Z signal=SIGTERM",
    "a signal means something outside terminated it, and outranks the code",
  );
  assert.equal(
    formatServiceChildExit({ pid: 29932, code: null, signal: null, at: "2026-10-23T08:51:16.000Z" }),
    "[cyberboss] service child pid=29932 exited at 2026-10-23T08:51:16.000Z code=unknown",
    "never print code=null: an unknown code must read as unknown",
  );
  assert.match(
    formatServiceChildExit({ pid: undefined, code: 3 }),
    /^\[cyberboss\] service child pid=unknown exited at \d{4}-\d{2}-\d{2}T[\d:.]+Z code=3$/u,
    "a missing pid and clock default must still produce a usable line",
  );
});

test("importing the launcher module does not start the service", () => {
  // `require("../scripts/shared-start")` above already proves the guard exists: without
  // the require.main check the module would spawn ./bin/cyberboss.js on load.
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "scripts", "shared-start.js"), "utf8");
  assert.match(source, /if \(require\.main === module\) \{\s*\n\s*main\(\)/u);
});
