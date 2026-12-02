"use strict";

/**
 * How did the last service instance end?
 *
 * Four silent deaths (2026-10-19, 10-23, 10-28, 11-18) left no answer: the app's own log
 * stops mid-tick, stderr holds no fatal error, Windows records no Application Error / WER
 * entry, and process-exit auditing (Security 4689) is not enabled on this host. Round 19
 * taught the LAUNCHER to print the child's exit code/signal, which identified the
 * 2026-10-30 session-expiry deaths - but that line only exists while the launcher itself is
 * alive, and the instance that died on 2026-11-18 had no launcher left to report it.
 *
 * So the instance now records itself, durably, in the state directory:
 *   - "started"  at bootstrap (pid + time), so even a kill that leaves no trace proves the
 *     instance existed and when;
 *   - "signal"   from the app's own SIGINT/SIGTERM handler, naming the signal - the case a
 *     `taskkill`/console close would otherwise hide behind a plain exit;
 *   - "exited"   from process.on("exit"), with the exit code.
 * A TerminateProcess still writes nothing (Windows delivers no event for it); the absence
 * of an "exited" record, next to the last pipeline-activity tick, is itself the finding.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const RECORD_VERSION = 1;
const FILE_NAME = "service-last-exit.json";

function resolveStateDir(env = process.env) {
  const configured = String(env?.CYBERBOSS_STATE_DIR || "").trim();
  if (configured) { return configured; }
  return path.join(os.homedir(), ".cyberboss");
}

function serviceExitRecordPath(env = process.env) {
  return path.join(resolveStateDir(env), FILE_NAME);
}

/**
 * Normalise one record. Pure: no clock, no filesystem - `at` is passed in so a test can
 * pin it and a caller can keep the ordering of events honest.
 */
function describeServiceEvent({ event = "", pid = null, code = null, signal = "", at = "", detail = "" } = {}) {
  const kind = String(event || "").trim().toLowerCase();
  const allowed = ["started", "signal", "exited", "stopped"];
  if (!allowed.includes(kind)) {
    throw new Error(`describeServiceEvent needs one of ${allowed.join("|")}, got "${event}"`);
  }
  const pidValue = Number.isFinite(Number(pid)) && Number(pid) > 0 ? Number(pid) : null;
  const codeValue = Number.isFinite(Number(code)) ? Number(code) : null;
  return {
    version: RECORD_VERSION,
    event: kind,
    pid: pidValue,
    code: kind === "exited" ? codeValue : null,
    signal: kind === "signal" ? String(signal || "").trim().toUpperCase() : "",
    at: String(at || "").trim() || new Date().toISOString(),
    detail: String(detail || "").trim().slice(0, 300),
  };
}

const HISTORY_FILE_NAME = "service-exit-history.jsonl";
const HISTORY_MAX_LINES = 200;

function serviceExitHistoryPath(env = process.env) {
  return path.join(resolveStateDir(env), HISTORY_FILE_NAME);
}

/** Append to the history, keeping the last HISTORY_MAX_LINES lines. Never throws. */
function appendServiceExitHistory(record, { historyPath = "" } = {}) {
  try {
    const target = historyPath || serviceExitHistoryPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const previous = fs.existsSync(target) ? fs.readFileSync(target, "utf8").split("\n").filter(Boolean) : [];
    const lines = [...previous, JSON.stringify(record)].slice(-HISTORY_MAX_LINES);
    fs.writeFileSync(target, `${lines.join("\n")}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

function readServiceExitHistory({ historyPath = "" } = {}) {
  try {
    return fs.readFileSync(historyPath || serviceExitHistoryPath(), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Write one record next to the state the watchdog and the operator already read.
 *
 * Two destinations on purpose. `service-last-exit.json` is the convenience view, and it is
 * OVERWRITTEN by every event - including the next instance's `started`, which is exactly how
 * the 2026-11-19 death's record was lost before anyone could read it (the recorder worked;
 * the new instance's start ate the evidence 20 minutes later). So every record is also
 * appended to `service-exit-history.jsonl`, which a restart cannot erase.
 */
function recordServiceEvent(options = {}, { filePath = "", historyPath = "", logger = console } = {}) {
  let record = null;
  try {
    record = describeServiceEvent(options);
    const target = filePath || serviceExitRecordPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    appendServiceExitHistory(record, { historyPath: historyPath || serviceExitHistoryPath() });
    return record;
  } catch (error) {
    // Recording must never be the reason a shutdown fails.
    try { logger?.warn?.(`[cyberboss] service exit record failed: ${error.message}`); } catch { /* ignore */ }
    return record;
  }
}

function readServiceExitRecord({ filePath = "" } = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath || serviceExitRecordPath(), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

let installed = null;

/**
 * Install the exit recorder once per process.
 *
 * Deliberately does NOT add SIGINT/SIGTERM handlers: the app already owns those
 * (createShutdownController) and an extra handler here would change when the process
 * actually stops. The signal is recorded from that existing handler instead.
 */
/**
 * Fold a legacy `<record>.history` file into the state-directory history.
 *
 * The first version derived the history path from the record path, so a running instance
 * wrote `service-last-exit.json.history` instead. It holds real records (a death's last
 * word), so it is migrated once and removed rather than left to rot beside the new file.
 */
function migrateLegacyServiceExitHistory({ filePath = "", historyPath = "", logger = console } = {}) {
  try {
    const legacy = filePath ? `${filePath}.history` : "";
    if (!legacy || !fs.existsSync(legacy)) { return 0; }
    const lines = fs.readFileSync(legacy, "utf8").split("\n").filter(Boolean);
    const target = historyPath || serviceExitHistoryPath();
    const existing = readServiceExitHistory({ historyPath: target }).map((entry) => JSON.stringify(entry));
    const merged = [...existing, ...lines.filter((line) => !existing.includes(line))].slice(-HISTORY_MAX_LINES);
    fs.rmSync(legacy, { force: true });
    if (!merged.length) { return 0; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${merged.join("\n")}\n`, "utf8");
    return lines.length;
  } catch (error) {
    try { logger?.warn?.(`[cyberboss] service exit history migration failed: ${error.message}`); } catch { /* ignore */ }
    return 0;
  }
}

function installServiceExitRecorder({ filePath = "", historyPath = "", now = () => new Date(), logger = console } = {}) {
  if (installed) { return false; }
  installed = true;
  const target = filePath || serviceExitRecordPath();
  const history = historyPath || serviceExitHistoryPath();
  migrateLegacyServiceExitHistory({ filePath: target, historyPath: history, logger });
  // Read the previous instance's last word BEFORE overwriting the convenience file: after
  // this call that file holds this instance's `started` record, and the 2026-11-19 death
  // showed how quickly that hides the evidence.
  const previous = readServiceExitRecord({ filePath: target });
  recordServiceEvent(
    {
      event: "started",
      pid: process.pid,
      at: now().toISOString(),
      detail: previous
        ? `previous=${previous.event}${previous.code === null ? "" : ` code=${previous.code}`}`
          + `${previous.signal ? ` signal=${previous.signal}` : ""} at=${previous.at}`
        : "previous=none",
    },
    { filePath: target, historyPath: history, logger },
  );
  process.on("exit", (code) => {
    recordServiceEvent(
      { event: "exited", pid: process.pid, code, at: now().toISOString() },
      { filePath: target, historyPath: history, logger },
    );
  });
  return true;
}

/** Test seam: forget the installed recorder. */
function resetServiceExitRecorderForTests() {
  installed = null;
}

module.exports = {
  HISTORY_FILE_NAME,
  HISTORY_MAX_LINES,
  RECORD_VERSION,
  appendServiceExitHistory,
  describeServiceEvent,
  installServiceExitRecorder,
  migrateLegacyServiceExitHistory,
  readServiceExitHistory,
  readServiceExitRecord,
  recordServiceEvent,
  resetServiceExitRecorderForTests,
  resolveStateDir,
  serviceExitHistoryPath,
  serviceExitRecordPath,
};
