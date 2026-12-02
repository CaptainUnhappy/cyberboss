const { spawn } = require("child_process");
const {
  rootDir,
  listenUrl,
  bridgePidFile,
  writePidFile,
  removePidFileIfMatches,
  ensureSharedAppServer,
  ensureWeFlowUiaBridge,
  ensureBridgeNotRunning,
} = require("./shared-common");

/**
 * One line describing how the service child ended.
 *
 * The launcher is the only process that learns this, and it used to discard it: it
 * removed the pid file and re-raised the child's exit code (or signal) without writing
 * anything. Measured twice - 2026-10-19T01:32Z and 2026-10-23T08:51Z - the service's own
 * log stops mid-tick, its stderr holds no fatal error, and Windows records neither an
 * Application Error nor a WER report for node.exe, so both deaths were unattributable.
 * The difference a line here makes: `signal=...` means something terminated the process
 * from outside (or the OS did), `code=...` means it chose to end, and either way the
 * watchdog's next report can say which.
 */
function formatServiceChildExit({ pid, code, signal, at } = {}) {
  const when = at || new Date().toISOString();
  const pidText = pid === null || pid === undefined || pid === "" ? "unknown" : String(pid);
  const how = signal
    ? `signal=${signal}`
    : `code=${code === null || code === undefined ? "unknown" : code}`;
  return `[cyberboss] service child pid=${pidText} exited at ${when} ${how}`;
}

async function main() {
  const runtime = process.env.CYBERBOSS_RUNTIME || "codex";
  console.log(`starting shared bridge runtime=${runtime}`);
  const appServer = await ensureSharedAppServer();
  const appServerPidLabel = appServer.pid ? ` pid=${appServer.pid}` : "";
  if (appServer.status === "skipped") {
    console.log(`shared app-server skipped (runtime=${runtime})`);
  } else {
    console.log(`shared app-server ${appServer.status}${appServerPidLabel} listen=${listenUrl}`);
  }

  const weflowBridge = await ensureWeFlowUiaBridge();
  const weflowBridgePidLabel = weflowBridge.pid ? ` pid=${weflowBridge.pid}` : "";
  console.log(`WeFlow UIA bridge ${weflowBridge.status}${weflowBridgePidLabel}`);

  const existingBridgePid = ensureBridgeNotRunning();
  if (existingBridgePid) {
    console.log(`shared cyberboss already running pid=${existingBridgePid}`);
    return;
  }

  const childEnv = { ...process.env };
  const isCodex = runtime === "codex";
  if (isCodex) {
    childEnv.CYBERBOSS_CODEX_ENDPOINT = listenUrl;
  }

  const child = spawn(process.execPath, ["./bin/cyberboss.js", "start", "--checkin"], {
    cwd: rootDir,
    env: childEnv,
    stdio: "inherit",
    windowsHide: true,
  });

  writePidFile(bridgePidFile, child.pid);
  const cleanup = () => removePidFileIfMatches(bridgePidFile, child.pid);
  // Keep the child PID recorded until the child itself exits. If the launcher
  // closes first on Windows, removing this file would orphan a live bridge and
  // let the next shared:start launch a duplicate responder.
  process.on("SIGINT", () => {
    child.kill("SIGINT");
  });
  process.on("SIGTERM", () => {
    child.kill("SIGTERM");
  });

  child.on("exit", (code, signal) => {
    console.error(formatServiceChildExit({ pid: child.pid, code, signal }));
    cleanup();
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || String(error));
    process.exit(1);
  });
}

module.exports = { formatServiceChildExit };
