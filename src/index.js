const fs = require("fs");
const os = require("os");
const path = require("path");
const dotenv = require("dotenv");

const { readConfig } = require("./core/config");
const { renderInstructionTemplate } = require("./core/instructions-template");
const { CyberbossApp } = require("./core/app");
const { runSystemCheckinPoller } = require("./app/system-checkin-poller");
const { buildTerminalHelpText } = require("./core/command-registry");
const { acquireCyberbossProcessLock } = require("./core/process-lock");
const { ensureStickerCatalogFilesSync } = require("./services/sticker-service");
const { createProjectTooling } = require("./tools/create-project-tooling");
const { runToolMcpServer } = require("./tools/mcp-stdio-server");

function ensureDefaultStateDirectory() {
  fs.mkdirSync(path.join(os.homedir(), ".cyberboss"), { recursive: true });
}

function loadEnv() {
  ensureDefaultStateDirectory();
  const candidates = [
    path.join(process.cwd(), ".env"),
    path.join(os.homedir(), ".cyberboss", ".env"),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) {
      continue;
    }
    dotenv.config({ path: envPath });
    return;
  }
  dotenv.config();
}

function ensureRuntimeEnv() {
  if (!process.env.CYBERBOSS_HOME) {
    process.env.CYBERBOSS_HOME = path.resolve(__dirname, "..");
  }
}

function ensureBootstrapFiles(config) {
  ensureInstructionsTemplate(config);
  ensureStickerCatalogFilesSync(config);
}

function ensureInstructionsTemplate(config) {
  const filePath = typeof config?.weixinInstructionsFile === "string"
    ? config.weixinInstructionsFile.trim()
    : "";
  if (!filePath || fs.existsSync(filePath)) {
    return;
  }

  const templatePath = path.resolve(__dirname, "..", "templates", "weixin-instructions.md");
  let template = "";
  try {
    template = fs.readFileSync(templatePath, "utf8");
  } catch {
    return;
  }

  const userName = String(config?.userName || "").trim() || "User";
  const content = renderInstructionTemplate(template, {
    ...config,
    userName,
  }).trimEnd() + "\n";
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function printHelp() {
  console.log(buildTerminalHelpText());
}

let runtimeErrorHooksInstalled = false;

function installRuntimeErrorHooks() {
  if (runtimeErrorHooksInstalled) {
    return;
  }
  runtimeErrorHooksInstalled = true;

  process.on("unhandledRejection", (reason) => {
    const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
    console.error(`[cyberboss] unhandled rejection ${message}`);
  });

  process.on("uncaughtException", (error) => {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    console.error(`[cyberboss] uncaught exception ${message}`);
    process.exitCode = 1;
  });
}

async function main() {
  loadEnv();
  ensureRuntimeEnv();
  installRuntimeErrorHooks();
  const argv = process.argv.slice(2);
  const config = readConfig();
  ensureBootstrapFiles(config);
  const command = config.mode || "help";
  let app = null;
  const getApp = () => {
    if (!app) {
      app = new CyberbossApp(config);
    }
    return app;
  };

  if (command === "help" || command === "--help" || command === "-h") {
    console.log(buildTerminalHelpText());
    return;
  }

  if (command === "doctor") {
    const ready = await getApp().printDoctor();
    // `doctor` doubles as the migration/acceptance gate, so its exit code has to
    // carry the verdict: 0 only when every enabled channel can actually deliver.
    // Nothing in the service or watchdog paths calls `doctor` (they use their own
    // functional probes), so this cannot break existing automation.
    if (!ready) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "login") {
    await getApp().login();
    return;
  }

  if (command === "accounts") {
    getApp().printAccounts();
    return;
  }

  if (command === "start") {
    const processLock = acquireCyberbossProcessLock();
    const releaseProcessLock = () => processLock.release();
    process.once("exit", releaseProcessLock);
    try {
      await getApp().start();
    } catch (error) {
      // A failed start leaves the runtime adapter (and its child's stdio pipes)
      // holding the event loop when start() throws before its own try/finally.
      // Bound the process FIRST: cleanup awaits a child shutdown and a server
      // close that can each wait on something that never answers, so a bound
      // scheduled after cleanup is no bound at all. The timer is unref'd, so a
      // fast cleanup still exits immediately with the startup error.
      scheduleForcedExitAfterStartupFailure();
      await closeRuntimeAfterFailedStart(app);
      throw error;
    } finally {
      process.off("exit", releaseProcessLock);
      processLock.release();
    }
    return;
  }

  if (command === "tool-mcp-server") {
    const runtimeId = readFlagValue(argv.slice(1), "--runtime-id") || "";
    const workspaceRoot = readFlagValue(argv.slice(1), "--workspace-root") || process.cwd();
    const { toolHost } = createProjectTooling(config);
    runToolMcpServer({ toolHost, runtimeId, workspaceRoot });
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

/**
 * Close the runtime adapter after a failed `start()`.
 *
 * `CyberbossApp.start()` awaits `runtimeAdapter.initialize()` before it builds
 * the try/finally that closes its components, so an initialize failure leaves
 * the runtime child and its stdio pipes holding the event loop. The process then
 * survives as a live pid with a dead bridge: the singleton check refuses every
 * later start and the next repair has to kill a tree that looks healthy. The ACP
 * initialize timeout observed on 2026-10-27 was exactly that shape.
 *
 * Cleanup is best effort: a close error must not mask the startup error.
 */
async function closeRuntimeAfterFailedStart(app, logger = console) {
  try {
    await app?.runtimeAdapter?.close?.();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger?.error?.(`[cyberboss] startup cleanup failed: ${message}`);
  }
}

/**
 * Force the process to end if a failed startup still has live handles.
 *
 * The timer is unref'd on purpose: when cleanup released everything, the event
 * loop drains, `bin/cyberboss.js` sets exit code 1, and this timer never fires.
 * It only fires when something survived cleanup - the exact case in which the
 * process would otherwise linger with a live pid file. 20s covers
 * runtimeAdapter.close()'s own bound (10s shutdown + 5s exit wait) plus the
 * approval endpoint's close; an unresponsive child is cut sooner by those bounds.
 */
function scheduleForcedExitAfterStartupFailure({ delayMs = 20000, exit = (code) => process.exit(code) } = {}) {
  const timer = setTimeout(() => exit(1), Math.max(0, Number(delayMs) || 0));
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  return timer;
}

module.exports = { main, closeRuntimeAfterFailedStart, scheduleForcedExitAfterStartupFailure };

function readFlagValue(args, flag) {
  if (!Array.isArray(args)) {
    return "";
  }
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag) {
      return String(args[index + 1] || "").trim();
    }
  }
  return "";
}
