// worker.js - one long-lived Python reader, spoken to over stdio.
//
// The reader itself is `scripts/wechat-db-inbox-read.py`, which decrypts the
// WeChat 4.x SQLCipher files in pure Python (vendored under
// `scripts/wechat_db_reader/`). Two ways to call it exist and the difference is
// worth stating, because it decides the poll interval:
//
//   * one shot (`--chat X --limit N`): a fresh interpreter re-decrypts every page
//     it touches. Measured 2026-10-03: ~1.3s per call on a small account, and it
//     grows with the message shards.
//   * serve (`--serve`): the same process keeps the plaintext snapshot cache in
//     memory, so the first query costs the decrypt and every later poll costs
//     milliseconds. Measured on the same account: 1307ms cold, then 3-4ms.
//
// So the inbox keeps a worker alive. What this module owns is the boring half:
// framing (one JSON object per line), correlation by request id, timeouts, and
// bringing the child back when it dies - because a reader that quietly stopped
// answering is indistinguishable from a quiet chat, which is the worst failure
// mode available to a channel whose whole job is to hear people.

const { spawn } = require("node:child_process");
const path = require("node:path");

/**
 * One request's budget.
 *
 * 20s was too tight while WeChat is writing: the reader copies + decrypts the
 * snapshot cache on demand, and measured 2026-10-21 it blew the budget 12 times
 * in 5,310 polls, each time killing a healthy reader (SIGTERM) and paying the
 * cold-start cost again. 45s leaves room for a locked/copying database while
 * still bounding a truly stuck reader. Inboxes that need the old shape can set
 * `CYBERBOSS_WECHAT_DB_READER_TIMEOUT_MS`.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
const DEFAULT_RESTART_COOLDOWN_MS = 5_000;
const STDERR_LINES_KEPT = 20;
// How long a kill() gets before the worker admits the process is still there.
const KILL_VERIFY_MS = 3_000;
// How often the replacement path re-checks that a child it asked to die is gone.
const DRAIN_POLL_MS = 25;

class WechatDbWorker {
  /**
   * @param {object} options
   * @param {string} options.pythonCommand  interpreter ("python")
   * @param {string} options.scriptPath     scripts/wechat-db-inbox-read.py
   * @param {object} [options.env]          extra environment (key/dir/cache)
   * @param {object} [options.logger]
   * @param {number} [options.requestTimeoutMs]
   * @param {number} [options.restartCooldownMs]
   * @param {number} [options.killVerifyMs] how long a kill gets before it is reported
   * @param {Function} [options.spawnImpl]  injected for tests
   */
  constructor({
    pythonCommand = "python",
    scriptPath = path.resolve(__dirname, "..", "..", "..", "scripts", "wechat-db-inbox-read.py"),
    env = {},
    logger = console,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    restartCooldownMs = DEFAULT_RESTART_COOLDOWN_MS,
    killVerifyMs = KILL_VERIFY_MS,
    spawnImpl = spawn,
  } = {}) {
    this.pythonCommand = pythonCommand;
    this.scriptPath = scriptPath;
    this.env = env;
    this.logger = logger;
    this.requestTimeoutMs = requestTimeoutMs;
    this.restartCooldownMs = restartCooldownMs;
    this.killVerifyMs = killVerifyMs;
    this.spawnImpl = spawnImpl;
    this.child = null;
    // Every child this worker spawned and has not seen exit, plus the reason it
    // was asked to die. ONE reader is wanted; this set is how the worker keeps
    // hold of the ones it no longer wants, so a child that outlives its
    // replacement can be killed again instead of being forgotten.
    //
    // Forgetting is not a theoretical failure: measured 2026-10-14, a reader
    // that ignored its kill died LATE, its exit handler cleared the reference to
    // the reader that had replaced it, and the worker respawned on every poll
    // for eleven hours (6,200 starts). Each newcomer killed the reader before
    // it, several older readers survived as orphans holding the plaintext
    // snapshot open, every `os.replace` into that snapshot failed with
    // WinError 5, and the bot read a library frozen at 11:20 - so it answered
    // nobody while people kept writing.
    this.children = new Set();
    this.killReasons = new Map();
    // The replacement in flight, so concurrent polls share one spawn.
    this.starting = null;
    this.pending = new Map();
    this.nextId = 1;
    this.buffer = "";
    this.stderrTail = [];
    this.lastExit = null;
    this.lastSpawnAt = 0;
    this.starts = 0;
    this.lastKillReason = "";
    this.stopping = false;
  }

  get running() {
    return Boolean(this.child) && this.child.exitCode === null && !this.child.killed;
  }

  /**
   * Spawn the reader.
   *
   * Only ever called when no live reader is left (see `ensureChild`): a second
   * reader on the same snapshot cache is what breaks the snapshot, not what
   * mends it.
   */
  start() {
    if (this.running) {
      return this.child;
    }
    this.stopping = false;
    const args = ["-u", this.scriptPath, "--serve"];
    const child = this.spawnImpl(this.pythonCommand, args, {
      cwd: path.dirname(this.scriptPath),
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        ...this.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.children.add(child);
    this.starts += 1;
    this.lastSpawnAt = Date.now();
    this.buffer = "";
    // Spawning used to leave no trace in the service log: the reader could be
    // replaced six times overnight while the only visible artefact was a snapshot
    // cache that had stopped changing. `starts` counts them for this worker.
    this.logger.log?.(
      `[cyberboss] wechat-db reader started pid=${child.pid ?? "?"} start=#${this.starts}`
    );
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.consume(chunk));
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => this.consumeStderr(chunk));
    }
    child.on("error", (error) => {
      this.children.delete(child);
      this.failAll(`reader could not start: ${error.message}`, child);
    });
    child.on("exit", (code, signal) => this.handleExit(child, code, signal));
    return child;
  }

  /**
   * One child left. Clear the reference ONLY if it still is the current one -
   * an exit that arrives after its replacement must not orphan that replacement.
   */
  handleExit(child, code, signal) {
    this.children.delete(child);
    const wasCurrent = this.child === child;
    if (wasCurrent) {
      this.child = null;
    }
    this.lastExit = { code, signal, at: new Date().toISOString() };
    const asked = this.killReasons.get(child);
    this.killReasons.delete(child);
    // Who ended it, and how: without this line "the reader was replaced" and
    // "the reader died on its own" are the same story to whoever reads the log.
    const why = asked || (this.stopping ? "stopping" : wasCurrent ? "unexpected" : "replaced");
    this.logger.warn?.(
      `[cyberboss] wechat-db reader exited pid=${child.pid ?? "?"} `
      + `code=${code} signal=${signal || "none"} (${why})`
    );
    // Every in-flight request belongs to the process that just died; failing
    // them loudly is what turns "no messages" into "the reader is not there".
    this.failAll(`reader exited (code=${code} signal=${signal || "none"})`, child);
  }

  consume(chunk) {
    this.buffer += chunk;
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) {
        return;
      }
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) {
        continue;
      }
      let payload;
      try {
        payload = JSON.parse(line);
      } catch (error) {
        this.logger.warn?.(`[cyberboss] wechat-db reader sent a line that is not JSON: ${line.slice(0, 200)}`);
        continue;
      }
      this.settle(payload);
    }
  }

  consumeStderr(chunk) {
    for (const line of String(chunk).split("\n")) {
      const text = line.trim();
      if (!text) {
        continue;
      }
      this.stderrTail.push(text);
      if (this.stderrTail.length > STDERR_LINES_KEPT) {
        this.stderrTail.shift();
      }
      // The reader logs its lifecycle on stderr on purpose, so it goes to the
      // bot's log at debug level instead of vanishing.
      this.logger.debug?.(`[cyberboss] wechat-db reader: ${text}`);
    }
  }

  settle(payload) {
    const id = payload?.id;
    const entry = id === undefined || id === null ? null : this.pending.get(id);
    if (!entry) {
      // No id: an unsolicited line (a crash note). Keep it visible.
      this.logger.warn?.(`[cyberboss] wechat-db reader sent an unclaimed response: ${JSON.stringify(payload).slice(0, 200)}`);
      return;
    }
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (payload.ok === false) {
      entry.reject(new Error(String(payload.error || "reader refused the request")));
      return;
    }
    entry.resolve(payload);
  }

  /**
   * Fail in-flight requests loudly. With `child` given, only the requests that
   * were written to that child: a request belongs to the process that carries it.
   */
  failAll(message, child = null) {
    for (const [id, entry] of this.pending) {
      if (child && entry.child !== child) {
        continue;
      }
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error(message));
    }
  }

  /**
   * One request. Resolves with the reader's payload, rejects on refusal,
   * timeout or a dead child (in which case the next call starts a new one).
   */
  request(payload, { timeoutMs = this.requestTimeoutMs } = {}) {
    if (this.stopping) {
      return Promise.reject(new Error("reader is stopped"));
    }
    // A live reader takes the line immediately. A reader that is simply missing
    // is started immediately too - the poll that finds it missing is the poll
    // that needs the answer. Only a leftover that has not finished dying makes
    // this wait (see `ensureChild`), because THAT is the case that used to leak
    // readers on top of each other.
    const child = this.ensureChildNow();
    if (child) {
      return this.write(child, payload, timeoutMs);
    }
    return this.ensureChild().then((ready) => this.write(ready, payload, timeoutMs));
  }

  /**
   * The synchronous half of `ensureChild`: returns a child to write to, or null
   * when a spawn has to be waited for (a leftover is still alive, another
   * replacement is already in flight, or the restart cooldown has not expired).
   */
  ensureChildNow() {
    if (this.running) {
      return this.child;
    }
    if (this.stopping || this.starting) {
      return null;
    }
    if (this.children.size) {
      // Something we spawned is still alive; never put a second reader on the
      // same snapshot cache.
      return null;
    }
    const since = Date.now() - (this.lastExit ? Date.parse(this.lastExit.at) : this.lastSpawnAt);
    if (this.lastExit && since < this.restartCooldownMs && this.starts > 0) {
      return null; // inside the cooldown: the async path reports it
    }
    return this.start();
  }

  /** Write one request to one child and correlate its answer. */
  write(child, payload, timeoutMs) {
    if (!child) {
      return Promise.reject(new Error("reader is not running"));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // A reader that does not answer within the budget is not going to; kill
        // it so the next poll starts from a known state instead of queueing
        // behind a stuck process. Asking it to die is NOT the same as seeing it
        // die - `ensureChild` waits for that before it starts a replacement.
        this.kill("request timeout");
        reject(new Error(`reader did not answer within ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      this.pending.set(id, { resolve, reject, timer, sentAt: Date.now(), child });
      try {
        child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`reader stdin is not writable: ${error.message}`));
      }
    });
  }

  /**
   * A live reader, replacing whatever is left over first.
   *
   * The replacement is what used to leak: `start()` was called as soon as the
   * reference looked dead, so the newcomer ran while the old process was still
   * alive, the reader lock killed the old one on its way in, and the old one's
   * late exit cleared the reference to the NEWCOMER - every poll then spawned
   * another reader, forever. One spawn at a time, and only after the leftover is
   * gone (or has been reported as unstoppable).
   */
  async ensureChild() {
    if (this.running) {
      return this.child;
    }
    if (this.stopping) {
      throw new Error("reader is stopped");
    }
    if (!this.starting) {
      this.starting = this.replaceChildren().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  async replaceChildren() {
    if (this.child) {
      // Tracked but not running: dead-but-unreaped, or already asked to die.
      const leftover = this.child;
      this.child = null;
      this.askToDie(leftover, this.killReasons.get(leftover) || "leftover");
    }
    await this.reapLeftovers();
    if (this.running) {
      return this.child;
    }
    if (this.stopping) {
      throw new Error("reader is stopped");
    }
    const since = Date.now() - (this.lastExit ? Date.parse(this.lastExit.at) : this.lastSpawnAt);
    if (this.lastExit && since < this.restartCooldownMs && this.starts > 0) {
      throw new Error(
        `reader is down (exited ${since}ms ago: code=${this.lastExit.code}); not restarting yet`
      );
    }
    return this.start();
  }

  /** Ask one child to die, keeping the reason for the log line its exit prints. */
  askToDie(child, reason) {
    if (!child) {
      return;
    }
    if (reason) {
      this.killReasons.set(child, reason);
    }
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  }

  /**
   * Wait, bounded, for children we no longer want to actually leave.
   *
   * A process that will not die is reported and KEPT TRACKED: that is the
   * difference between "an orphan the worker knows about and retries" and "an
   * orphan that holds the snapshot cache open until someone notices by hand".
   */
  async reapLeftovers(timeoutMs = this.killVerifyMs) {
    const wanted = this.child ? 1 : 0;
    if (this.children.size <= wanted) {
      return;
    }
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      for (const child of [...this.children]) {
        if (this.child === child) {
          continue;
        }
        this.askToDie(child, this.killReasons.get(child) || "leftover");
      }
      if (this.children.size <= wanted || Date.now() >= deadline) {
        break;
      }
      await sleep(DRAIN_POLL_MS);
    }
    for (const child of [...this.children]) {
      if (this.child === child) {
        continue;
      }
      if (child.exitCode === null && child.signalCode === null) {
        this.logger.warn?.(
          `[cyberboss] wechat-db reader did not exit after a kill: pid=${child.pid ?? "?"}; `
          + "keeping it tracked and starting a replacement anyway"
        );
      } else {
        this.children.delete(child);
      }
    }
  }

  /** Convenience wrappers, one per reader command. */
  ping(options) {
    return this.request({ cmd: "ping" }, options);
  }

  sessions(options) {
    return this.request({ cmd: "sessions" }, options);
  }

  snapshots({ chats, limit = 50, timeoutMs } = {}) {
    return this.request({ cmd: "snapshots", chats: chats || [], limit }, { timeoutMs });
  }

  kill(reason = "stop") {
    const child = this.child;
    this.child = null;
    this.lastKillReason = reason;
    this.failAll(`reader killed (${reason})`);
    if (!child) {
      return;
    }
    this.askToDie(child, reason);
    // A kill that does not take is how an orphan is born: the worker has already
    // dropped its reference as "current", so without this line nothing
    // downstream would notice that a reader is still holding the snapshot cache -
    // and blocking every later re-decrypt with WinError 5. The child stays in
    // `children` either way, so the next replacement asks it again.
    const verify = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        this.logger.warn?.(
          `[cyberboss] wechat-db reader kill did not take: pid=${child.pid ?? "?"} reason=${reason}`
        );
      }
    }, this.killVerifyMs);
    if (typeof verify.unref === "function") {
      verify.unref();
    }
  }

  /** Ask the reader to exit, then make sure it did. */
  async stop({ graceMs = 1_500 } = {}) {
    // The graceful request has to go out BEFORE the stopped flag goes up, or
    // request() rejects its own shutdown message and every stop turns into a
    // kill (which is how this was written the first time).
    if (!this.running) {
      this.stopping = true;
      this.child = null;
      return { stopped: true, how: "not-running" };
    }
    let how = "asked";
    this.lastKillReason = "stop-requested";
    try {
      await this.request({ cmd: "stop" }, { timeoutMs: graceMs });
    } catch {
      how = "killed";
      this.kill("stop timeout");
    }
    this.stopping = true;
    if (this.child) {
      this.killReasons.set(this.child, "stop-requested");
    }
    // Do not leave a process behind on the way out either: a reader still alive
    // after the bot stops is exactly the orphan that freezes the next snapshot.
    await this.reapLeftovers(Math.min(this.killVerifyMs, Math.max(graceMs, 250)));
    return { stopped: true, how };
  }

  describe() {
    return {
      running: this.running,
      pid: this.child?.pid ?? null,
      starts: this.starts,
      // Tracked but not current: readers we know are still alive and will be
      // asked again. Non-zero here means the reader is being replaced badly.
      leftovers: [...this.children].filter((child) => child !== this.child).length,
      lastExit: this.lastExit,
      lastKillReason: this.lastKillReason,
      stderrTail: [...this.stderrTail],
    };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { WechatDbWorker, DEFAULT_REQUEST_TIMEOUT_MS };
