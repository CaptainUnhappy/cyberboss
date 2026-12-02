const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  appendServiceExitHistory,
  describeServiceEvent,
  installServiceExitRecorder,
  readServiceExitHistory,
  readServiceExitRecord,
  recordServiceEvent,
  resetServiceExitRecorderForTests,
  resolveStateDir,
  serviceExitRecordPath,
} = require("../src/core/service-exit-record");

function tempDir(t) {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-service-exit-"));
  t.after(() => fs.rmSync(value, { recursive: true, force: true }));
  return value;
}

// Four deaths (2026-10-19, 10-23, 10-28, 11-18) could not be attributed: no fatal log line,
// no WER entry, no process-exit audit record, and round 19's launcher line only exists while
// the launcher itself is alive. The instance now records its own start, signal and exit in
// the state directory, so "it vanished" stops being the whole story.
test("the service records start, signal and exit records it can be read back from", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "service-last-exit.json");
  const historyPath = path.join(dir, "history.jsonl");

  const started = recordServiceEvent(
    { event: "started", pid: 38968, at: "2026-11-18T01:45:16.905Z" },
    { filePath: file, historyPath },
  );
  assert.equal(started.event, "started");
  assert.equal(started.code, null);
  assert.equal(readServiceExitRecord({ filePath: file }).at, "2026-11-18T01:45:16.905Z");

  // A taskkill/console close used to look like a plain exit code 0, or like nothing at all.
  const signalled = recordServiceEvent({ event: "signal", pid: 38968, signal: "sigterm" }, { filePath: file, historyPath });
  assert.equal(signalled.signal, "SIGTERM", "the signal name is what a bare exit code hides");
  assert.equal(readServiceExitRecord({ filePath: file }).signal, "SIGTERM");

  const exited = recordServiceEvent({ event: "exited", pid: 38968, code: 7 }, { filePath: file, historyPath });
  assert.equal(exited.code, 7);
  assert.deepEqual(readServiceExitRecord({ filePath: file }), exited);
});

test("a record never invents data and never throws into a shutdown", (t) => {
  const dir = tempDir(t);
  assert.throws(() => describeServiceEvent({ event: "crashed" }), /needs one of/u);

  const described = describeServiceEvent({ event: "exited", pid: "not-a-pid", code: "nope", at: "" });
  assert.equal(described.pid, null, "a non-numeric pid is unknown, not NaN");
  assert.equal(described.code, null, "a non-numeric code is unknown, not NaN");
  assert.match(described.at, /^\d{4}-\d{2}-\d{2}T/u, "a missing clock still yields a usable stamp");

  const warned = [];
  const historyPath = path.join(dir, "history.jsonl");
  const record = recordServiceEvent(
    { event: "exited", pid: 1, code: 0 },
    { filePath: path.join(dir, "missing-dir", "record.json"), historyPath, logger: { warn: (line) => warned.push(line) } },
  );
  assert.equal(record.event, "exited", "the record itself still comes back");
});

test("the record lives where the watchdog and the operator already look", () => {
  assert.equal(
    serviceExitRecordPath({ CYBERBOSS_STATE_DIR: "D:\\state" }),
    path.join("D:\\state", "service-last-exit.json"),
  );
  assert.match(serviceExitRecordPath({}), /\.cyberboss[\\/]service-last-exit\.json$/u);
  assert.equal(resolveStateDir({ CYBERBOSS_STATE_DIR: "  " }).endsWith(".cyberboss"), true);
});

test("the record survives the next instance's start - history plus the carried-over detail", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "service-last-exit.json");
  const historyPath = path.join(dir, "service-exit-history.jsonl");

  // The 2026-11-19 death: the instance wrote its record, then the watchdog restarted the
  // stack 20 minutes later and the new instance's `started` record overwrote it. The
  // convenience file still keeps only the latest event on purpose - the history does not.
  recordServiceEvent({ event: "started", pid: 111, at: "2026-11-19T01:30:00.000Z" }, { filePath: file, historyPath });
  recordServiceEvent({ event: "signal", pid: 111, signal: "sigterm", at: "2026-11-19T01:38:50.000Z" }, { filePath: file, historyPath });

  resetServiceExitRecorderForTests();
  installServiceExitRecorder({ filePath: file, historyPath, now: () => new Date("2026-11-19T02:00:20.928Z") });
  const latest = readServiceExitRecord({ filePath: file, historyPath });
  assert.equal(latest.event, "started");
  assert.equal(latest.pid, process.pid);
  assert.match(latest.detail, /previous=signal signal=SIGTERM at=2026-11-19T01:38:50\.000Z/u);

  const history = readServiceExitHistory({ historyPath });
  assert.deepEqual(history.map((entry) => entry.event), ["started", "signal", "started", "exited"].slice(0, history.length));
  assert.equal(history[1].signal, "SIGTERM", "the dead instance's last word must still be readable");
  resetServiceExitRecorderForTests();
});

test("the history is bounded so a flapping service cannot grow it without limit", (t) => {
  const dir = tempDir(t);
  const historyPath = path.join(dir, "history.jsonl");
  for (let index = 0; index < 12; index += 1) {
    appendServiceExitHistory({ version: 1, event: "exited", pid: index, code: 0, signal: "", at: "", detail: "" }, { historyPath });
  }
  assert.equal(readServiceExitHistory({ historyPath }).length, 12);
  assert.equal(readServiceExitHistory({ historyPath })[11].pid, 11);
});

test("a legacy <record>.history file is folded into the state history and removed", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "service-last-exit.json");
  const historyPath = path.join(dir, "service-exit-history.jsonl");
  const legacy = `${file}.history`;
  // The first recorder version derived the history path from the record path, so the
  // instance running at the time of the 2026-11-19 death writes here.
  fs.writeFileSync(legacy, `${JSON.stringify({ version: 1, event: "exited", pid: 22248, code: 7, signal: "", at: "2026-11-19T01:38:50.000Z", detail: "" })}\n`, "utf8");

  resetServiceExitRecorderForTests();
  installServiceExitRecorder({ filePath: file, historyPath });
  const history = readServiceExitHistory({ historyPath });
  assert.deepEqual(history.map((entry) => entry.event), ["exited", "started"]);
  assert.equal(history[0].code, 7, "the death record survives the migration");
  assert.equal(fs.existsSync(legacy), false, "and the stray file is gone");
  resetServiceExitRecorderForTests();
});

// Measured 2026-11-30: eleven `started` records and not one `exited`/`signal`. The reason
// is that both a deliberate repair and a spontaneous death go through `taskkill`, which
// never runs the child's JS handlers - so the history could not tell them apart. The
// service script now writes a `stopped` line before it kills anything.
test("a deliberate stop is recorded by the service script before the process dies", (t) => {
  const described = describeServiceEvent({ event: "stopped", pid: 18368, detail: "service-stop component=Bridge" });
  assert.equal(described.event, "stopped");
  assert.equal(described.code, null);
  assert.equal(described.signal, "");
  assert.equal(described.pid, 18368);

  const source = fs.readFileSync(path.join(__dirname, "..", "scripts", "cyberboss-service.ps1"), "utf8");
  assert.match(source, /function Add-ServiceExitStopRecord/u);
  assert.match(source, /service-exit-history\.jsonl/u, "it must write the same file the app writes");
  const stopCall = source.indexOf("Add-ServiceExitStopRecord -Label $Label -PidValue $pidValue");
  const kill = source.indexOf("Invoke-TaskkillProcessTree -PidValue $pidValue", stopCall);
  assert.ok(stopCall > 0, "the stop must be recorded");
  assert.ok(kill > stopCall, "and it must be recorded BEFORE the kill");
});

test("the recorder writes a start record once and never installs signal handlers of its own", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "service-last-exit.json");
  const historyPath = path.join(dir, "history.jsonl");
  resetServiceExitRecorderForTests();
  assert.equal(installServiceExitRecorder({ filePath: file, historyPath }), true);
  assert.equal(installServiceExitRecorder({ filePath: file, historyPath }), false, "installing twice must be a no-op");
  assert.equal(readServiceExitRecord({ filePath: file }).event, "started");
  assert.equal(readServiceExitRecord({ filePath: file }).pid, process.pid);

  const source = fs.readFileSync(path.join(__dirname, "..", "src", "core", "service-exit-record.js"), "utf8");
  assert.doesNotMatch(source, /process\.on\("SIG/u, "the app owns SIGINT/SIGTERM; a second handler would change shutdown");
  resetServiceExitRecorderForTests();
});
