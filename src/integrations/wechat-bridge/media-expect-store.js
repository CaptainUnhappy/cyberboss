"use strict";

/**
 * Warm start for pending media expectations.
 *
 * The expectations live in the shared `SentLedger` (in memory). They only matter for a few
 * seconds, but a restart inside that window loses them - and with
 * `CYBERBOSS_WECHAT_DB_REPLAY_ON_START=true` the first poll replays recent rows instead of
 * baselining, so a picture sent just before the restart would come back as operator input.
 * Writing the few pending entries down and reading them back closes that hole without making
 * the ledger itself do file IO.
 *
 * Persistence must never break a send: every failure here is swallowed and the ledger simply
 * stays memory-only.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_EXPECT_FILE = path.join(os.homedir(), ".cyberboss", "wechat-bridge", "media-expect.json");
const STORE_VERSION = 1;

function resolveExpectFile(file = "") {
  return String(file || process.env.CYBERBOSS_WECHAT_MEDIA_EXPECT_FILE || DEFAULT_EXPECT_FILE);
}

/** Read the file into the ledger; expired entries are dropped by `importMediaExpectations`. */
function loadExpectations(ledger, { file = "" } = {}) {
  if (!ledger || typeof ledger.importMediaExpectations !== "function") return 0;
  let raw = "";
  try {
    raw = fs.readFileSync(resolveExpectFile(file), "utf8");
  } catch {
    return 0;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 0;
  }
  const entries = Array.isArray(parsed?.expectations) ? parsed.expectations : [];
  return ledger.importMediaExpectations(entries);
}

/** Atomically replace the file with the ledger's current expectations. */
function saveExpectations(ledger, { file = "" } = {}) {
  if (!ledger || typeof ledger.exportMediaExpectations !== "function") return false;
  const target = resolveExpectFile(file);
  const expectations = ledger.exportMediaExpectations();
  const temp = `${target}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(temp, `${JSON.stringify({ version: STORE_VERSION, expectations }, null, 2)}\n`, "utf8");
    fs.renameSync(temp, target);
    return true;
  } catch {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* best effort */
    }
    return false;
  }
}

module.exports = { DEFAULT_EXPECT_FILE, resolveExpectFile, loadExpectations, saveExpectations };