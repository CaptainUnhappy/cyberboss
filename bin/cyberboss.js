#!/usr/bin/env node

// Record how this instance starts, gets signalled and exits, before anything else runs:
// four silent deaths could not be attributed because nothing durable said what happened
// (see src/core/service-exit-record.js).
const { installServiceExitRecorder } = require("../src/core/service-exit-record");
const { main } = require("../src/index");

installServiceExitRecorder();

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[cyberboss] ${message}`);
  process.exitCode = 1;
});
