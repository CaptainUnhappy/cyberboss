#!/usr/bin/env node
/**
 * Visible service console.
 *
 * scripts/shared-launch.js is the unattended path: it detaches the shared
 * launcher so a start can outlive the shell that asked for it. This file is the
 * opposite - it stays in the foreground so an operator can watch the bot - but it
 * adds the one thing a bare console cannot give back: every line is also
 * appended to a durable log file, because terminal scrollback disappears with
 * the window while the service's own log only covers the detached launcher.
 *
 * The window owns the service on purpose: the bot and scripts/shared-start.js
 * are children of this process, so closing the window is a real stop. That is
 * the documented gesture (see the banner) and the reason the Task Scheduler task
 * "Cyberboss Service Console" can hand the operator a single window that starts,
 * shows and stops the stack:
 *
 *   Cyberboss-Console.bat
 *     -> scripts/cyberboss-console-open.ps1 (interactive scheduled task)
 *       -> scripts/cyberboss-console.cmd
 *         -> this file
 *           -> scripts/shared-start.js
 *             -> node ./bin/cyberboss.js start --checkin
 *
 * Nothing here duplicates the heartbeat watchdog: if the service exits, the
 * window reports the code and stays open so the reason is readable; the
 * watchdog still owns unattended recovery.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const stateDir = process.env.CYBERBOSS_STATE_DIR || path.join(os.homedir(), ".cyberboss");
const logDir = path.join(stateDir, "logs");

function pad(value) {
  return String(value).padStart(2, "0");
}

function fileStamp(date) {
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

function displayStamp(date) {
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
  const time = [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join(":");
  return day + " " + time;
}

function holdWindow(exitCode) {
  if (process.env.CYBERBOSS_CONSOLE_NO_PAUSE === "1") {
    process.exit(exitCode);
    return;
  }
  process.stdout.write(
    "[console] the window stays open so the output above is readable.\n"
    + "[console] press Enter to close it.\n",
  );
  try {
    process.stdin.resume();
    process.stdin.once("data", () => process.exit(exitCode));
    process.stdin.once("end", () => process.exit(exitCode));
  } catch {
    process.exit(exitCode);
  }
}

function main() {
  fs.mkdirSync(logDir, { recursive: true });
  const startedAt = new Date();
  const logFile = path.join(logDir, "cyberboss-console." + fileStamp(startedAt) + ".log");
  const logStream = fs.createWriteStream(logFile, { flags: "a" });

  const writeConsole = (target, chunk) => {
    try {
      target.write(chunk);
    } catch {
      // The window may already be gone; the mirror log is still worth writing.
    }
  };
  const mirror = (chunk) => {
    try {
      logStream.write(chunk);
    } catch {
      // Keep the console useful even if the log file becomes unwritable.
    }
  };
  const out = (chunk) => {
    writeConsole(process.stdout, chunk);
    mirror(chunk);
  };
  const err = (chunk) => {
    writeConsole(process.stderr, chunk);
    mirror(chunk);
  };

  const banner = [
    "",
    "============================================================",
    " Cyberboss service console",
    " started    : " + displayStamp(startedAt),
    " repository : " + rootDir,
    " mirror log : " + logFile,
    " ------------------------------------------------------------",
    " Closing this window STOPS the service (the bot is its child).",
    " Ctrl+C asks the service to stop gracefully; the exit is logged.",
    "============================================================",
    "",
  ].join("\n");
  out(banner + "\n");

  const launcher = path.join(__dirname, "shared-start.js");
  out("[console] launching " + launcher + "\n");

  let child;
  try {
    child = spawn(process.execPath, [launcher], {
      cwd: rootDir,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
    });
  } catch (error) {
    err("[console] could not start the service: " + (error && error.message ? error.message : error) + "\n");
    logStream.end(() => holdWindow(1));
    return;
  }

  out("[console] service launcher pid=" + child.pid + "\n");

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", out);
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", err);

  child.on("error", (error) => {
    err("[console] service launcher error: " + (error && error.message ? error.message : error) + "\n");
  });

  let stopping = false;
  const requestStop = (signal) => {
    if (stopping) {
      return;
    }
    stopping = true;
    out("\n[console] " + signal + " received; waiting for the service to stop ...\n");
    // Windows delivers the console Ctrl+C to the bot as well, and the bot's own
    // signal handler does the graceful shutdown (src/core/app.js). Do not send
    // child.kill("SIGINT") here: on Windows Node maps that to TerminateProcess,
    // which would skip the shutdown path we are trying to observe.
    const forceExit = setTimeout(() => {
      if (child.exitCode === null) {
        out("[console] service did not stop within 20s; terminating it\n");
        try {
          child.kill();
        } catch {
          // It may have exited between the check and the kill.
        }
      }
    }, 20000);
    if (typeof forceExit.unref === "function") {
      forceExit.unref();
    }
  };
  process.on("SIGINT", () => requestStop("SIGINT"));
  process.on("SIGTERM", () => requestStop("SIGTERM"));

  child.on("exit", (code, signal) => {
    const line = "[console] service exited code=" + (code === null ? "null" : code)
      + " signal=" + (signal || "null") + " at " + new Date().toISOString() + "\n";
    out(line);
    const exitCode = code === null || code === undefined ? 1 : code;
    logStream.end(() => holdWindow(exitCode));
  });
}

main();
