#!/usr/bin/env node
/**
 * The plaintext snapshot must keep moving even when someone else holds it.
 *
 * Measured in production, 2026-10-14: several readers ended up alive on one
 * cache directory, every `os.replace` into the shared plaintext snapshot failed
 * with WinError 5, and each reader degraded to "use the copy already on disk" -
 * so the bot read a snapshot frozen at 11:20 while WeChat kept writing. Nobody
 * got an answer for eleven hours, and the only trace was one warning line per
 * attempt saying the data might be a little old.
 *
 * `DecryptCache.ensure()` now takes a private name (`<name>.pid<PID>`) when the
 * shared one is occupied: freshness beats sharing. The old behaviour survives
 * only as the last resort, when even the private name cannot be written.
 *
 * No WeChat, no database key: the failing operation is emulated with the real
 * Windows semantics (`os.replace` onto a file another handle is holding open),
 * so what these tests exercise is the retry policy, not a stub's opinion of it.
 *
 * Run: node --test test/wechat-db-snapshot-contention.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

function pythonCommand() {
  for (const candidate of [process.env.CYBERBOSS_WECHAT_DB_PYTHON, "python", "python3"]) {
    if (!candidate) continue;
    const probe = spawnSync(candidate, ["-c", "import ctypes, json, sys"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return "";
}

const PYTHON = pythonCommand();
const NO_PYTHON = PYTHON ? false : "python with ctypes is not available";

const PROBE = String.raw`
import importlib.util, json, logging, os, sys, time
from pathlib import Path

root, workspace = sys.argv[1], sys.argv[2]
spec = importlib.util.spec_from_file_location(
    "db_crypto", str(Path(root) / "scripts" / "wechat_db_reader" / "db_crypto.py"))
crypto = importlib.util.module_from_spec(spec)
sys.modules["db_crypto"] = crypto
spec.loader.exec_module(crypto)

ws = Path(workspace)
cache = ws / "cache"
cache.mkdir(parents=True, exist_ok=True)
src = ws / "message_0.db"
src.write_bytes(b"v1" * 64)

warnings = []


class Collect(logging.Handler):
    def emit(self, record):
        warnings.append(record.getMessage())


crypto.logger.addHandler(Collect())
crypto.logger.setLevel(logging.DEBUG)


def decrypt_like_the_real_one(source, destination, key_hex, **kwargs):
    """Same shape as db_crypto.decrypt_database: write a temp file, then replace.

    The replace is the operation Windows refuses (WinError 5) while another
    handle holds the destination open - which is the whole failure being tested.
    """
    tmp = Path(str(destination) + ".part")
    tmp.write_bytes(Path(source).read_bytes())
    os.replace(tmp, destination)
    return {"pages": 0, "bad_pages": 0, "wal_pages": 0, "plaintext": True}


crypto.decrypt_database = decrypt_like_the_real_one

canonical = cache / "message_0.db"
private = cache / ("message_0.db.pid" + str(os.getpid()))

# Another process is serving this snapshot: hold it open, exactly as a live
# sqlite connection does.
holder = open(canonical, "wb")
holder.write(b"stale" * 64)
holder.flush()

out = {}
impl = crypto.DecryptCache(cache, "00" * 32)
chosen = impl.ensure(src)
out["private_used"] = str(chosen) == str(private)
out["fresh_content"] = chosen.read_bytes()[:8].decode()
out["path_for_matches"] = str(impl.path_for(src)) == str(chosen)
out["shared_left_alone"] = canonical.read_bytes()[:5] == b"stale"
out["fallback_reported"] = any("私有副本" in message for message in warnings)

# A later change must not go back to the shared name and fail all over again.
src.write_bytes(b"v2" * 64)
future = time.time() + 5
os.utime(src, (future, future))
again = impl.ensure(src)
out["sticky"] = str(again) == str(private)
out["updated_content"] = again.read_bytes()[:8].decode()

# Clean shutdown: our own private copy goes away.
impl.drop_private_copies()
out["private_removed"] = not private.exists()

# The shared name, once free, is used again (that is the normal case).
holder.close()
fresh = crypto.DecryptCache(cache, "00" * 32)
third = fresh.ensure(src)
out["shared_when_free"] = str(third) == str(canonical)
out["shared_content"] = third.read_bytes()[:8].decode()

# ...and when BOTH names are held, the honest degradation is the only thing left.
both = crypto.DecryptCache(cache, "00" * 32)
held = [open(canonical, "wb"), open(private, "wb")]
for handle in held:
    handle.write(b"stuck")
    handle.flush()
warnings.clear()
degraded = both.ensure(src)
out["degraded_path"] = str(degraded) == str(canonical)
out["degraded_warned"] = any("沿用已有一份快照" in message for message in warnings)
out["degraded_stale"] = degraded.read_bytes()[:5] == b"stuck"
for handle in held:
    handle.close()

print(json.dumps(out))
`;

let cached = null;

function probeResults() {
  if (cached) {
    return cached;
  }
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "wxdb-snapshot-"));
  const result = spawnSync(PYTHON, ["-c", PROBE, ROOT, workspace], {
    encoding: "utf8",
    cwd: ROOT,
  });
  if (result.status !== 0) {
    throw new Error(`snapshot-contention probe failed: ${result.stderr || result.stdout}`);
  }
  cached = JSON.parse(result.stdout.trim().split("\n").pop());
  return cached;
}

test("a held snapshot does not freeze the reader: it uses a private copy", { skip: NO_PYTHON }, () => {
  const seen = probeResults();
  assert.equal(seen.private_used, true, "the shared name is occupied, so a private one is used");
  assert.equal(seen.fresh_content, "v1v1v1v1", "the private copy carries the source's bytes");
  assert.equal(seen.path_for_matches, true, "every later query must find the copy actually in use");
  assert.equal(seen.shared_left_alone, true, "the copy another process is serving is not touched");
  assert.equal(seen.fallback_reported, true, "the switch is said out loud, not inferred from staleness");
});

test("the private copy is sticky, so a poll still costs one decrypt", { skip: NO_PYTHON }, () => {
  const seen = probeResults();
  assert.equal(seen.sticky, true, "a changed source must not go back to the occupied name");
  assert.equal(seen.updated_content, "v2v2v2v2", "and it does get the new bytes");
});

test("a clean exit removes the private copy, and a free name is used normally", { skip: NO_PYTHON }, () => {
  const seen = probeResults();
  assert.equal(seen.private_removed, true, "our private copy is not left behind");
  assert.equal(seen.shared_when_free, true, "with nobody holding it, the shared snapshot is the one");
  assert.equal(seen.shared_content, "v2v2v2v2");
});

test("with both names held it degrades to the stale copy, loudly", { skip: NO_PYTHON }, () => {
  const seen = probeResults();
  assert.equal(seen.degraded_path, true, "the fallback to the on-disk copy is preserved");
  assert.equal(seen.degraded_warned, true, "and it is a warning, not a debug line");
  assert.equal(seen.degraded_stale, true);
});

/**
 * Leftovers in the cache directory: half-written `.part` files and private copies from readers
 * that were killed. A reader cleans its own on a clean exit; the next one cleans the dead pids'.
 *
 * The subtle rule is pid REUSE: "that pid is alive" is not "that reader is alive". Measured
 * 2026-10-14, three 659 KB `.part` files stayed in the cache dir because their writer pids had
 * been reused by MoNotificationUx, svchost and a browser. The writer has to still be a python
 * interpreter to be spared.
 */
const PRUNE_PROBE = String.raw`
import importlib.util, json, sys
from pathlib import Path

root, workspace = sys.argv[1], sys.argv[2]
sys.path.insert(0, str(Path(root) / "scripts"))
spec = importlib.util.spec_from_file_location(
    "wxdb_reader", str(Path(root) / "scripts" / "wechat-db-inbox-read.py"))
mod = importlib.util.module_from_spec(spec)
sys.modules["wxdb_reader"] = mod
spec.loader.exec_module(mod)

P = mod.reader_lock.ProcessInfo
cache = Path(workspace) / "cache"
cache.mkdir(parents=True, exist_ok=True)
for name in ["message_0.db.111.part", "message_0.db.222.part",
             "message_0.db.333.part", "message_0.db.pid444"]:
    (cache / name).write_bytes(b"x" * 8)
(cache / "message_0.db").write_bytes(b"live snapshot")

# 111: that pid is gone. 222: still a python reader (it may be writing right now).
# 333: the pid exists but now belongs to something that is not a python process.
table = {222: P(222, "python.exe", 1), 333: P(333, "MoNotificationUx.exe", 1)}
mod.reader_lock.snapshot_processes = lambda: table
mod.prune_dead_snapshots(cache)

print(json.dumps({"left": sorted(p.name for p in cache.iterdir())}))
`;

test("the next reader clears dead leftovers, but spares a live python writer", { skip: NO_PYTHON }, () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "wxdb-prune-"));
  const result = spawnSync(PYTHON, ["-c", PRUNE_PROBE, ROOT, workspace], { encoding: "utf8", cwd: ROOT });
  if (result.status !== 0) {
    throw new Error(`prune probe failed: ${result.stderr || result.stdout}`);
  }
  const seen = JSON.parse(result.stdout.trim().split("\n").pop());
  assert.deepEqual(seen.left, ["message_0.db", "message_0.db.222.part"]);
  assert.equal(seen.left.includes("message_0.db.pid444"), false, "a private copy of a dead pid goes");
  assert.equal(seen.left.includes("message_0.db.333.part"), false, "a recycled pid is not an owner");
});
