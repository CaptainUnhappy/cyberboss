#!/usr/bin/env node
/**
 * One serving reader per snapshot cache directory.
 *
 * The failure this pins down, measured in production on 2026-10-13: two `--serve`
 * readers ended up alive on the same cache dir (one of them a leftover the worker
 * had already forgotten), both kept trying to re-decrypt into the same file names,
 * every `os.replace` hit `WinError 5`, both fell back to the copy already on disk,
 * and the decrypted snapshot froze at 00:48 while WeChat kept writing to the
 * source. The bot read a library that no longer changed, so `delivered` stopped
 * rising and nobody got an answer.
 *
 * The decision procedure is deliberately separated from the killing: `plan_for` is
 * a pure function over a process table, so these tests can assert what would be
 * killed without killing anything. The two rules that matter:
 *
 *   * a holder that is NOT a python process any more (pid recycled) or that is now
 *     a DIFFERENT script is a stale record - take it over, never kill it;
 *   * a holder that IS a python process and is either a sibling (same parent) or
 *     ownerless (its parent is gone) is the leftover this fix exists for.
 *
 * No WeChat, no database key: the process table is injected.
 *
 * Run: node --test test/wechat-db-reader-lock.test.js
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
import importlib.util, json, os, sys
from pathlib import Path

root, workspace = sys.argv[1], sys.argv[2]
spec = importlib.util.spec_from_file_location(
    "reader_lock", str(Path(root) / "scripts" / "wechat_reader_lock.py"))
rl = importlib.util.module_from_spec(spec)
# dataclass() looks its own module up in sys.modules; without this line the
# decorator raises instead of the code under test failing.
sys.modules["reader_lock"] = rl
spec.loader.exec_module(rl)

P = rl.ProcessInfo
SELF, PARENT, OTHER = 4000, 9752, 5555
BASE = {
    SELF: P(SELF, "python.exe", PARENT),
    PARENT: P(PARENT, "node.exe", 1),
    OTHER: P(OTHER, "node.exe", 1),
}
SCRIPT = "wechat-db-inbox-read.py"


def holder(pid, parent=PARENT, script=SCRIPT):
    return {"version": 1, "pid": pid, "parentPid": parent, "exe": "python.exe",
            "script": script, "cacheDir": "", "startedAt": "2026-10-13T00:00:00+00:00"}


def with_pid(procs, pid, exe, parent):
    table = dict(procs)
    table[pid] = P(pid, exe, parent)
    return table


def plan(entry, procs):
    return rl.plan_for(entry, self_pid=SELF, self_parent_pid=PARENT, procs=procs,
                       self_exe="python.exe", script=SCRIPT)


out = {}
out["no_holder"] = plan(None, BASE)["action"]
out["dead_holder"] = plan(holder(9001), BASE)["action"]
out["pid_reused"] = plan(holder(9001), with_pid(BASE, 9001, "chrome.exe", 1))["action"]
out["sibling"] = plan(holder(9002), with_pid(BASE, 9002, "python.exe", PARENT))["action"]
out["owner_gone"] = plan(holder(9003), with_pid(BASE, 9003, "python.exe", 777777))["action"]
out["other_owner"] = plan(holder(9004), with_pid(BASE, 9004, "python.exe", OTHER))["action"]
out["self"] = plan(holder(SELF), BASE)["action"]
out["other_script"] = plan(holder(9002, script="wechat-db-image-report.py"),
                           with_pid(BASE, 9002, "python.exe", PARENT))["action"]
out["sibling_reason"] = plan(holder(9002), with_pid(BASE, 9002, "python.exe", PARENT))["reason"]
out["other_owner_reason"] = plan(holder(9004), with_pid(BASE, 9004, "python.exe", OTHER))["reason"]


def acquire_case(name, rows, pre_lock=None, reap_enabled=None):
    cache = Path(workspace) / ("cache-" + name)
    cache.mkdir(parents=True, exist_ok=True)
    if pre_lock is not None:
        rl.write_lock(cache, pre_lock)
    killed = []
    table = dict(rows)

    def fake_terminate(pid, wait_seconds=0.0):
        killed.append(pid)
        table.pop(pid, None)
        return True

    rl.terminate = fake_terminate
    lock = rl.acquire(cache, script=SCRIPT, self_pid=SELF, self_parent_pid=PARENT,
                      procs=table, reap_enabled=reap_enabled)
    record = rl.read_lock(cache) or {}
    return {"killed": killed, "action": lock.action, "reaped": lock.reaped_pid,
            "lock_pid": record.get("pid"), "lock_script": record.get("script"),
            "cache": str(cache)}


out["acquire_reap"] = acquire_case(
    "reap",
    {SELF: BASE[SELF], 9002: P(9002, "python.exe", PARENT), PARENT: BASE[PARENT]},
    pre_lock=holder(9002))
out["acquire_foreign"] = acquire_case(
    "foreign",
    {SELF: BASE[SELF], 9004: P(9004, "python.exe", OTHER), OTHER: BASE[OTHER], PARENT: BASE[PARENT]},
    pre_lock=holder(9004, parent=OTHER))
out["acquire_no_reap"] = acquire_case(
    "no-reap",
    {SELF: BASE[SELF], 9002: P(9002, "python.exe", PARENT), PARENT: BASE[PARENT]},
    pre_lock=holder(9002), reap_enabled=False)
out["acquire_dead"] = acquire_case("dead", dict(BASE), pre_lock=holder(9001))

# release(): only our own record is ours to remove.
released = Path(workspace) / "cache-release"
released.mkdir(parents=True, exist_ok=True)
rl.terminate = lambda pid, wait_seconds=0.0: True
live = rl.acquire(released, script=SCRIPT, self_pid=SELF, self_parent_pid=PARENT,
                  procs={SELF: BASE[SELF], PARENT: BASE[PARENT]})
live.release()
out["release_removes_ours"] = not rl.lock_path(released).exists()
rl.write_lock(released, holder(9004, parent=OTHER))
stale = rl.ReaderLock(released, {"pid": SELF}, "takeover", "test")
stale.release()
out["release_keeps_foreign"] = rl.lock_path(released).exists()

# A record nobody can parse is "no record", and taking it over kills nothing.
junk = Path(workspace) / "cache-junk"
junk.mkdir(parents=True, exist_ok=True)
junk_lock = junk / rl.LOCK_NAME
junk_lock.write_text("{not json", encoding="utf-8")
out["garbage_lock"] = rl.read_lock(junk) is None
junk_killed = []
rl.terminate = lambda pid, wait_seconds=0.0: (junk_killed.append(pid), True)[1]
junk_handle = rl.acquire(junk, script=SCRIPT, self_pid=SELF, self_parent_pid=PARENT,
                         procs={SELF: BASE[SELF], PARENT: BASE[PARENT]})
out["acquire_garbage"] = {"action": junk_handle.action, "killed": junk_killed,
                          "lock_pid": (rl.read_lock(junk) or {}).get("pid")}

# An unusable cache dir degrades to "no registry", never to an exception.
blocked = Path(workspace) / "not-a-directory"
blocked.write_text("x", encoding="utf-8")
blocked_handle = rl.acquire(blocked, script=SCRIPT, self_pid=SELF,
                            self_parent_pid=PARENT, procs=dict(BASE))
out["acquire_unwritable"] = blocked_handle.action

# The real process table must be readable, and must describe this interpreter.
table = rl.snapshot_processes()
me = os.getpid()
out["snapshot_self"] = me in table
out["snapshot_exe"] = table[me].exe if me in table else ""
out["snapshot_parent"] = (me in table) and (table[me].parent_pid == os.getppid())

print(json.dumps(out))
`;

let cached = null;

function probeResults() {
  if (cached) {
    return cached;
  }
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "wxdb-reader-lock-"));
  const result = spawnSync(PYTHON, ["-c", PROBE, ROOT, workspace], {
    encoding: "utf8",
    cwd: ROOT,
  });
  if (result.status !== 0) {
    throw new Error(`reader-lock probe failed: ${result.stderr || result.stdout}`);
  }
  cached = JSON.parse(result.stdout.trim().split("\n").pop());
  return cached;
}

test("the plan kills only a same-owner sibling or an ownerless reader", { skip: NO_PYTHON }, () => {
  const seen = probeResults();
  assert.equal(seen.no_holder, "takeover", "no record: nothing to decide, just register");
  assert.equal(seen.dead_holder, "takeover", "a pid that is gone leaves a stale record");
  assert.equal(seen.pid_reused, "takeover", "a recycled pid must never be killed");
  assert.equal(seen.sibling, "reap", "the same parent means an earlier generation of this worker");
  assert.equal(seen.owner_gone, "reap", "nobody is left to own it");
  assert.equal(seen.other_owner, "cooperate", "a live foreign owner is shared with, not killed");
  assert.equal(seen.self, "none");
  assert.equal(seen.other_script, "takeover", "a record written by another tool is not ours to kill");
  assert.match(seen.sibling_reason, /sibling-same-owner/);
  assert.match(seen.other_owner_reason, /live-other-owner/);
});

test("acquire() reaps the leftover sibling and records itself", { skip: NO_PYTHON }, () => {
  const seen = probeResults().acquire_reap;
  assert.deepEqual(seen.killed, [9002], "exactly the recorded leftover");
  assert.equal(seen.action, "reap");
  assert.equal(seen.reaped, 9002);
  assert.equal(seen.lock_pid, 4000, "the newcomer owns the record now");
  assert.equal(seen.lock_script, "wechat-db-inbox-read.py");
});

test("acquire() never kills a live foreign owner, and still records itself", { skip: NO_PYTHON }, () => {
  const seen = probeResults().acquire_foreign;
  assert.deepEqual(seen.killed, [], "a probe's reader is not ours to kill");
  assert.equal(seen.action, "cooperate");
  assert.equal(seen.lock_pid, 4000);
});

test("reaping can be switched off without losing the record", { skip: NO_PYTHON }, () => {
  const seen = probeResults().acquire_no_reap;
  assert.deepEqual(seen.killed, []);
  assert.equal(seen.action, "takeover", "no kill means it is not a reap");
  assert.equal(seen.lock_pid, 4000);
});

test("a stale record is taken over without killing anything", { skip: NO_PYTHON }, () => {
  const seen = probeResults().acquire_dead;
  assert.deepEqual(seen.killed, []);
  assert.equal(seen.action, "takeover");
  assert.equal(seen.lock_pid, 4000);
});

test("release() removes only our own record", { skip: NO_PYTHON }, () => {
  const seen = probeResults();
  assert.equal(seen.release_removes_ours, true);
  assert.equal(seen.release_keeps_foreign, true, "a successor's record must survive us");
});

test("an unreadable or unwritable registry degrades instead of failing", { skip: NO_PYTHON }, () => {
  const seen = probeResults();
  assert.equal(seen.garbage_lock, true);
  assert.equal(seen.acquire_garbage.action, "takeover");
  assert.deepEqual(seen.acquire_garbage.killed, []);
  assert.equal(seen.acquire_garbage.lock_pid, 4000);
  assert.equal(seen.acquire_unwritable, "unavailable");
});

test("the real process table is readable and describes this interpreter", { skip: NO_PYTHON }, () => {
  const seen = probeResults();
  assert.equal(seen.snapshot_self, true, "toolhelp/procfs must see this process");
  assert.match(String(seen.snapshot_exe), /python/i);
  assert.equal(seen.snapshot_parent, true, "the parent pid has to be the real one");
});

test("the serve loop is wired to the registry", () => {
  // A source-level assertion on purpose: the interesting wiring is "serve mode
  // acquires, and every exit path releases". The rest is covered above.
  const source = fs.readFileSync(path.join(ROOT, "scripts", "wechat-db-inbox-read.py"), "utf8");
  assert.match(source, /import wechat_reader_lock as reader_lock/);
  assert.match(source, /def acquire_reader_lock\(reader: SnapshotReader\)/);
  assert.match(source, /lock = acquire_reader_lock\(reader\)/);
  assert.match(source, /return serve_loop\(reader, lock\)/);
  assert.match(source, /lock\.release\(\)/);
  assert.match(source, /lock\.touch\(\)/);
});
