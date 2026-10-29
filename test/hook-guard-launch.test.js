const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const projectRoot = path.resolve(__dirname, "..");
const launcherPath = path.join(projectRoot, "scripts", "cyberboss-hook-guard-hidden.vbs");
const guardPath = path.join(projectRoot, "scripts", "cyberboss-hook-guard.ps1");
const installerPath = path.join(projectRoot, "scripts", "install-cyberboss-hook-guard-task.ps1");

test("hidden hook guard launcher resolves the non-interactive guard command", {
  skip: process.platform !== "win32",
}, () => {
  const result = spawnSync("cscript.exe", ["//NoLogo", launcherPath, "--print-command"], {
    cwd: projectRoot,
    encoding: "utf8",
    windowsHide: true,
  });

  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /WindowsPowerShell\\v1\.0\\powershell\.exe"/iu);
  assert.match(result.stdout, /-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File/iu);
  assert.ok(result.stdout.includes(`"${guardPath}" -Mode Once -InvokedBy task`), result.stdout);
});

test("hidden hook guard launcher runs hidden and waits for the guard", () => {
  const source = fs.readFileSync(launcherPath, "utf8");

  assert.match(source, /shell\.Run\(command,\s*0,\s*True\)/iu);
  assert.match(source, /shell\.CurrentDirectory\s*=\s*scriptDirectory/iu);
  assert.doesNotMatch(source, /WScript\.Shell\.Exec|cmd(?:\.exe)?\s+\/c/iu);
});

test("hook guard task installer keeps a two minute hidden bounded schedule", {
  skip: process.platform !== "win32",
}, () => {
  const result = spawnSync("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", installerPath, "-PrintDefinition",
  ], { cwd: projectRoot, encoding: "utf8", windowsHide: true });

  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const definition = JSON.parse(result.stdout.trim());
  assert.equal(definition.taskName, "Cyberboss Hook Guard");
  assert.match(definition.executable, /\\System32\\wscript\.exe$/iu);
  assert.ok(definition.arguments.includes("cyberboss-hook-guard-hidden.vbs"));
  assert.equal(definition.logonType, "InteractiveToken");
  assert.equal(definition.runLevel, "Limited");
  assert.equal(definition.repetitionInterval, "PT2M");
  assert.equal(definition.multipleInstances, "IgnoreNew");
  assert.equal(definition.executionTimeLimit, "PT5M");

  const source = fs.readFileSync(installerPath, "utf8");
  assert.match(source, /New-ScheduledTaskAction[\s\S]+?-Execute \$WscriptPath/iu);
  assert.match(source, /New-ScheduledTaskTrigger[\s\S]+?-RepetitionInterval \$RepetitionInterval/iu);
  assert.match(source, /New-ScheduledTaskPrincipal[\s\S]+?-LogonType Interactive[\s\S]+?-RunLevel Limited/iu);
  assert.match(source, /ShouldProcess\(\$TaskName,[\s\S]+?Register-ScheduledTask/iu);
});
