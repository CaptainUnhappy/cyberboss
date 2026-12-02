const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const projectRoot = path.resolve(__dirname, "..");
const guardPath = path.join(projectRoot, "scripts", "cyberboss-hook-guard.ps1");

function tempDir(t) {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-hook-guard-"));
  t.after(() => fs.rmSync(value, { recursive: true, force: true }));
  return value;
}

function psQuote(value) {
  return "'" + String(value).replaceAll("'", "''") + "'";
}

// Dot-source the guard with the library switch so nothing probes the hook, starts an
// injector or touches a WeChat client; only the pure decision helpers run.
function invokeLibrary(command) {
  const source = [
    "$ErrorActionPreference='Stop'",
    "$env:CYBERBOSS_HOOK_GUARD_LIBRARY_ONLY='1'",
    ". " + psQuote(guardPath),
    command,
  ].join("; ");
  const result = spawnSync("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", source,
  ], { cwd: projectRoot, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, "powershell failed: " + result.stderr + result.stdout);
  return result.stdout.trim();
}

test("decision matrix picks exactly one action per state", () => {
  const output = invokeLibrary([
    "$cases = [ordered]@{}",
    "$cases.healthy = (Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity @{ wxid = 'wxid_pin' } -TargetPresent $true).action",
    "$cases.backend = (Get-HookGuardDecision -Backend 'cua' -Pin 'wxid_pin' -Identity $null -TargetPresent $true).action",
    "$cases.missingPin = (Get-HookGuardDecision -Backend 'bridge' -Pin '' -Identity $null -TargetPresent $true).action",
    "$cases.targetMissing = (Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity $null -TargetPresent $false).action",
    "$cases.inject = (Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity $null -TargetPresent $true).action",
    "$cases.wrongAccount = (Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity @{ wxid = 'wxid_other' } -TargetPresent $true).action",
    "$cases | ConvertTo-Json -Compress",
  ].join("; "));
  const cases = JSON.parse(output);
  assert.equal(cases.healthy, "healthy");
  assert.equal(cases.backend, "backend_not_bridge");
  assert.equal(cases.missingPin, "missing_pin");
  assert.equal(cases.targetMissing, "target_missing");
  assert.equal(cases.inject, "inject");
  assert.equal(cases.wrongAccount, "inject");
});

test("cooldown and hourly budget are honoured, Repair overrides both", () => {
  const output = invokeLibrary([
    "$now = [datetime]::UtcNow",
    "$recent = Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity $null -TargetPresent $true -LastAttemptAtUtc $now.AddSeconds(-30) -NowUtc $now",
    "$stale = Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity $null -TargetPresent $true -LastAttemptAtUtc $now.AddSeconds(-600) -NowUtc $now",
    "$budget = Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity $null -TargetPresent $true -LastAttemptAtUtc $now.AddSeconds(-600) -AttemptsInWindow 6 -MaxAttemptsPerWindow 6 -NowUtc $now",
    "$forced = Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity $null -TargetPresent $true -LastAttemptAtUtc $now.AddSeconds(-30) -AttemptsInWindow 9 -MaxAttemptsPerWindow 6 -Force $true -NowUtc $now",
    "$first = Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity $null -TargetPresent $true -LastAttemptAtUtc ([datetime]::MinValue) -NowUtc $now",
    "$afterRepair = Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity $null -TargetPresent $true -LastAttemptAtUtc $now.AddSeconds(-30) -LastOutcome 'repaired' -NowUtc $now",
    "$afterFailure = Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity $null -TargetPresent $true -LastAttemptAtUtc $now.AddSeconds(-30) -LastOutcome 'repair_failed' -NowUtc $now",
    "[ordered]@{ recent = $recent.action; remaining = $recent.cooldownRemainingSeconds; stale = $stale.action; budget = $budget.action; forced = $forced.action; first = $first.action; afterRepair = $afterRepair.action; afterFailure = $afterFailure.action } | ConvertTo-Json -Compress",
  ].join("; "));
  const result = JSON.parse(output);
  assert.equal(result.recent, "cooldown");
  assert.ok(result.remaining > 240 && result.remaining <= 270, "cooldown remaining was " + result.remaining);
  assert.equal(result.stale, "inject");
  assert.equal(result.budget, "budget_exhausted");
  assert.equal(result.forced, "inject");
  assert.equal(result.first, "inject");
  assert.equal(result.afterRepair, "inject", "a completed repair must not block the next outage");
  assert.equal(result.afterFailure, "cooldown", "a failed repair must wait out the cooldown");
});

test("injector --list parsing keeps wxid, account and the deny mark", () => {
  const text = [
    "pid=23728 name=Weixin.exe wxid=wxid_ty69l7hjiqt012 account=Alyl20020101 nickname=Ally weixin_base=0x7ff9f3580000",
    "pid=67240 name=Weixin.exe wxid=wxid_s3178hwvzsl922 account=Azsy20020407 nickname=Azzy [DENIED]",
    "pid=81252 name=Weixin.exe identity=unknown (weixin_module_not_found) weixin_base=0x0",
    "",
  ].join("\n");
  const output = invokeLibrary([
    "$rows = @(ConvertFrom-InjectorListOutput -Text " + psQuote(text) + ")",
    "[ordered]@{ count = $rows.Count; first = $rows[0].wxid; secondDenied = $rows[1].denied; third = $rows[2].wxid; present = (Test-HookTargetPresent -Rows $rows -Pin 'wxid_ty69l7hjiqt012'); deniedPresent = (Test-HookTargetPresent -Rows $rows -Pin 'wxid_s3178hwvzsl922') } | ConvertTo-Json -Compress",
  ].join("; "));
  const result = JSON.parse(output);
  assert.equal(result.count, 3);
  assert.equal(result.first, "wxid_ty69l7hjiqt012");
  assert.equal(result.secondDenied, true);
  assert.equal(result.third, "");
  assert.equal(result.present, true);
  assert.equal(result.deniedPresent, false);
});

test("config reads the pinned account, the deny list and the guard knobs", (t) => {
  const directory = tempDir(t);
  const envFile = path.join(directory, ".env");
  fs.writeFileSync(envFile, [
    "CYBERBOSS_WECHAT_BRIDGE_SELF_WXID=wxid_ty69l7hjiqt012",
    "CYBERBOSS_WECHAT_BRIDGE_DENY_WXIDS=wxid_s3178hwvzsl922, wxid_another",
    "CYBERBOSS_WECHAT_SEND_BACKEND=Bridge",
    "CYBERBOSS_HOOK_GUARD_COOLDOWN_SECONDS=120",
    "CYBERBOSS_HOOK_GUARD_MAX_ATTEMPTS_PER_HOUR=3",
    "CYBERBOSS_STATE_DIR=" + path.join(directory, "state"),
  ].join("\n"));
  const output = invokeLibrary([
    "$env:CYBERBOSS_WECHAT_BRIDGE_SELF_WXID=''",
    "$env:CYBERBOSS_WECHAT_BRIDGE_DENY_WXIDS=''",
    "$env:CYBERBOSS_WECHAT_SEND_BACKEND=''",
    "$env:CYBERBOSS_HOOK_GUARD_COOLDOWN_SECONDS=''",
    "$env:CYBERBOSS_HOOK_GUARD_MAX_ATTEMPTS_PER_HOUR=''",
    "$env:CYBERBOSS_STATE_DIR=''",
    "$config = Get-HookGuardConfig -EnvFile " + psQuote(envFile) + " -UserEnvFile '' -Root " + psQuote(projectRoot),
    "[ordered]@{ pin = $config.Pin; deny = @($config.Deny); backend = $config.Backend; cooldown = $config.CooldownSeconds; budget = $config.MaxAttemptsPerHour; probe = $config.ProbeUrl; state = $config.StateFile } | ConvertTo-Json -Compress",
  ].join("; "));
  const result = JSON.parse(output);
  assert.equal(result.pin, "wxid_ty69l7hjiqt012");
  assert.deepEqual(result.deny, ["wxid_s3178hwvzsl922", "wxid_another"]);
  assert.equal(result.backend, "bridge");
  assert.equal(result.cooldown, 120);
  assert.equal(result.budget, 3);
  assert.equal(result.probe, "http://127.0.0.1:19088/api/userInfo");
  assert.ok(result.state.endsWith(path.join("state", "cyberboss-hook-guard.json")), result.state);
});

test("a stale worker heartbeat forces a re-inject even while the HTTP API answers", () => {
  const output = invokeLibrary([
    "$cases = [ordered]@{}",
    "$cases.fresh = (Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity @{ wxid = 'wxid_pin' } -TargetPresent $true -HeartbeatAgeSeconds 3).action",
    "$cases.stale = (Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity @{ wxid = 'wxid_pin' } -TargetPresent $true -HeartbeatAgeSeconds 900).action",
    "$cases.disabled = (Get-HookGuardDecision -Backend 'bridge' -Pin 'wxid_pin' -Identity @{ wxid = 'wxid_pin' } -TargetPresent $true -HeartbeatAgeSeconds -1).action",
    "$cases | ConvertTo-Json -Compress",
  ].join("; "));
  const cases = JSON.parse(output);
  assert.equal(cases.fresh, "healthy");
  assert.equal(cases.stale, "inject", "HTTP answering is not proof the worker is alive");
  assert.equal(cases.disabled, "healthy", "a missing heartbeat file must not force a repair loop");
});

test("the hourly window counts only recent attempts", () => {
  const output = invokeLibrary([
    [
      "$now = [datetime]::UtcNow",
      "$attempts = @(",
      "  [pscustomobject]@{ at = $now.AddMinutes(-5).ToString('o') },",
      "  [pscustomobject]@{ at = $now.AddMinutes(-50).ToString('o') },",
      "  [pscustomobject]@{ at = $now.AddHours(-2).ToString('o') },",
      "  [pscustomobject]@{ at = '' }",
      ")",
      "[ordered]@{ recent = (Get-AttemptsInWindow -Attempts $attempts -NowUtc $now -WindowMinutes 60); empty = (ConvertTo-UtcDateOrNull -Value '') -eq [datetime]::MinValue } | ConvertTo-Json -Compress",
    ].join("\n"),
  ]);
  const result = JSON.parse(output);
  assert.equal(result.recent, 2);
  assert.equal(result.empty, true);
});

test("state round-trips through the guard state file", (t) => {
  const directory = tempDir(t);
  const statePath = path.join(directory, "cyberboss-hook-guard.json");
  const output = invokeLibrary([
    "$state = Read-HookGuardState -Path " + psQuote(statePath),
    "$state.lastOutcome = 'repaired'",
    "$state.lastAttemptAt = '2026-10-29T11:00:00.0000000Z'",
    "$state.attempts = @([pscustomobject]@{ at = '2026-10-29T11:00:00.0000000Z'; outcome = 'repaired' })",
    "Save-HookGuardState -Path " + psQuote(statePath) + " -State $state",
    "$again = Read-HookGuardState -Path " + psQuote(statePath),
    "[ordered]@{ outcome = $again.lastOutcome; attempts = @($again.attempts).Count } | ConvertTo-Json -Compress",
  ].join("; "));
  const result = JSON.parse(output);
  assert.equal(result.outcome, "repaired");
  assert.equal(result.attempts, 1);
});
