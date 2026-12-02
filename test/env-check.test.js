/**
 * The environment guard must answer three questions in one machine-readable form:
 * is the state dir still a junction off the system drive, are the three Cyberboss
 * tasks enabled, and does the pid file point at a live bridge.
 *
 * Born from the 2026-11-30 maintenance window: another session moved .cyberboss to
 * D: and temporarily disabled the tasks, which looked exactly like a crash.
 */
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

const projectRoot = path.resolve(__dirname, "..");
const scriptPath = path.join(projectRoot, "scripts", "cyberboss-env-check.ps1");

test("env check prints a machine-readable verdict", {
  skip: process.platform !== "win32",
}, () => {
  const result = spawnSync("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", scriptPath, "-Mode", "Status",
  ], { cwd: projectRoot, encoding: "utf8", windowsHide: true });

  assert.equal(result.error, undefined);
  const verdict = JSON.parse(result.stdout.trim());
  assert.equal(typeof verdict.healthy, "boolean");
  assert.equal(typeof verdict.stateDir.exists, "boolean");
  assert.equal(typeof verdict.stateDir.junction, "boolean");
  assert.equal(verdict.tasks.length, 3);
  for (const task of verdict.tasks) {
    assert.equal(typeof task.name, "string");
    assert.equal(typeof task.state, "string");
    assert.equal(typeof task.ok, "boolean");
  }
  assert.equal(typeof verdict.bridge.pid, "number");
  assert.equal(typeof verdict.bridge.alive, "boolean");
  assert.equal(typeof verdict.bridge.commandOk, "boolean");
});
