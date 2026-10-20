#!/usr/bin/env node
/**
 * cdp-bridge.js - drive the Quark client through its own renderer internals, with no
 * mouse and no window focus.
 *
 * Why this exists
 * ---------------
 * Synthetic input never reaches some Quark controls (top action bar). But the
 * renderer is a normal Electron/Chromium page: it exposes
 *   - window.store       (the Redux store, all models/actions)
 *   - window.quantum     (Electron/Quantum bridge; ipc.consume("IPC_CLOUDDRIVE_BRIDGE"))
 * and every user action is ultimately a store action or an IPC call. So we can call
 * those directly over CDP Runtime.evaluate. No Input.dispatchMouseEvent, no
 * foreground window, no coordinates.
 *
 * Proven path (2026-10-19):
 *   node src/cdp-bridge.js download --name "夸克网盘使用指南.pdf"
 * landed the file byte-for-byte (1,028,784 bytes) while the client window stayed
 * off-screen and unfocused.
 *
 * Commands:
 *   targets                                   list CDP page targets
 *   state                                     login + folder + task summary
 *   files [--filter <substr>] [--limit N]      list current folder entries (fid/name/size)
 *   search --name <keyword> [--limit <n>] [--saveas]
 *   download --fid <fid> | --name <substr>
 *            [--save-path <dir>] [--source <s>] [--wait <seconds>] [--async]
 *            (default save dir: <tool>/downloads; QUARK_DOWNLOAD_DIR overrides)
 *            [--detach-wait] [--wait-timeout <seconds>]
 *   wait --job <jobId|file> [--timeout <seconds>] [--interval-ms N] [--out <file>]
 *                                             wait for Quark's own finish signal (no CDP input)
 *   launch [--url <share-url>] [--port 9222] [--exe <path>] [--force]
 *                                             start Quark with CDP (Node only; WMI-detached)
 *   jobs                                      list async download jobs
 *   doctor                                    self-check: node/CDP/pages/notification/job dir
 *   prefs                                     show notification / download preferences
 *   notify-enable                             enable Quark's own notification permission
 *   dispatch --model <name> --action <name> [--args <json-array>]
 *   call     --method <ipc method> [--channel bridge] [--args <json-array>] [--timeout-ms N]
 *   react-click --text <label> [--event click|mousedown|dblclick]
 *   eval --expr <js> | --file <path.js>
 *
 * Async + background pattern (no token cost while waiting):
 *   node src/cdp-bridge.js download --name big.mp4 --async
 *   node cdp-bridge.js wait --job <jobId> --timeout 3600
 * Run the second command as a harness background job; it polls CDP locally and prints
 * one JSON object when Quark's download task finishes (or its notification window fires).
 *
 * Global: --page <url/title substring> (default index.html), CDP_HOST / CDP_PORT.
 * Every command prints one JSON object.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const HOST = process.env.CDP_HOST || '127.0.0.1';
const PORT = Number(process.env.CDP_PORT || 9222);
const DEFAULT_PAGE = 'index.html';
const JOB_DIR = process.env.QUARK_JOB_DIR || path.join(__dirname, '..', 'tmp', 'quark-jobs');
const DEFAULT_SAVE_DIR = process.env.QUARK_DOWNLOAD_DIR || path.join(__dirname, '..', 'downloads');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ensureJobDir() { fs.mkdirSync(JOB_DIR, { recursive: true }); }
function writeJob(file, job) { fs.writeFileSync(file, JSON.stringify(job, null, 1)); }
function wmiCreate(cmdline) {
  const { execFileSync } = require('node:child_process');
  const ps = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${String(cmdline).replace(/'/g, "''")}'} | ConvertTo-Json -Compress`;
  const raw = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20000, windowsHide: true }).trim();
  const created = JSON.parse(raw);
  if (created.ReturnValue !== 0) throw new Error('WMI ReturnValue ' + created.ReturnValue);
  return { pid: created.ProcessId, method: 'wmi' };
}

function regAppPath(key) {
  try {
    const out = require('node:child_process').execFileSync('reg', ['query', key, '/ve'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    const m = out.match(/REG_SZ\s+(.+)$/m);
    const val = m && m[1].trim();
    if (val && fs.existsSync(val)) return val;
  } catch {}
  return null;
}

function discoverViaPowerShell() {
  try {
    const { execFileSync } = require('node:child_process');
    const ps = [
      "$sh = New-Object -ComObject WScript.Shell",
      "$c = @()",
      "foreach($d in @($env:ProgramData, $env:APPDATA)) { $p = Join-Path $d 'Microsoft\\Windows\\Start Menu\\Programs'; if (Test-Path $p) { Get-ChildItem $p -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object { $t = $sh.CreateShortcut($_.FullName).TargetPath; if ($t -match 'quark_cloud_drive') { $c += $t } } } }",
      "foreach($r in (Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Free -ne $null } | ForEach-Object { $_.Root })) { Get-ChildItem $r -Directory -ErrorAction SilentlyContinue | ForEach-Object { $a = Join-Path $_.FullName 'QuarkCloudDrive\\quark_cloud_drive.exe'; if (Test-Path $a) { $c += $a }; $b = Join-Path $_.FullName 'Programs\\QuarkCloudDrive\\quark_cloud_drive.exe'; if (Test-Path $b) { $c += $b } } }",
      "$c | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1"
    ].join('; ');
    const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 45000, windowsHide: true }).trim();
    const hit = out.split(/\r?\n/).map((l) => l.trim()).find((l) => l && fs.existsSync(l));
    return hit || null;
  } catch { return null; }
}

function findClientExe() {
  const env = process.env.QUARK_CLIENT_EXE || process.env.CYBERBOSS_QUARK_EXE;
  if (env && fs.existsSync(env)) return { exe: env, source: 'env' };
  try {
    const { execFileSync } = require('node:child_process');
    const out = execFileSync('powershell', ['-NoProfile', '-Command', '(Get-Process quark_cloud_drive -ErrorAction SilentlyContinue | Select-Object -First 1).Path'], { encoding: 'utf8', timeout: 20000, windowsHide: true }).trim();
    if (out && fs.existsSync(out)) return { exe: out, source: 'running-process' };
  } catch {}
  for (const key of [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\quark_cloud_drive.exe',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\quark_cloud_drive.exe'
  ]) {
    const val = regAppPath(key);
    if (val) return { exe: val, source: 'app-paths' };
  }
  const scanned = discoverViaPowerShell();
  if (scanned) return { exe: scanned, source: 'shortcut-or-drive-scan' };
  const bases = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA && require('node:path').join(process.env.LOCALAPPDATA, 'Programs')
  ];
  const candidates = [];
  for (const base of bases) if (base) candidates.push(require('node:path').join(base, 'QuarkCloudDrive', 'quark_cloud_drive.exe'));
  if (process.env.LOCALAPPDATA) candidates.push(require('node:path').join(process.env.LOCALAPPDATA, 'QuarkCloudDrive', 'quark_cloud_drive.exe'));
  if (process.env.APPDATA) candidates.push(require('node:path').join(process.env.APPDATA, 'QuarkCloudDrive', 'quark_cloud_drive.exe'));
  for (const c of candidates) if (fs.existsSync(c)) return { exe: c, source: 'common-dir' };
  return null;
}

function jobFile(ref) {
  if (!ref) throw new Error('missing --job');
  const direct = fs.existsSync(ref) ? ref : null;
  if (direct) return direct;
  const p = path.join(JOB_DIR, ref.endsWith('.json') ? ref : ref + '.json');
  if (!fs.existsSync(p)) throw new Error('job not found: ' + ref + ' (dir: ' + JOB_DIR + ')');
  return p;
}

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
function need(name) {
  const v = arg(name, undefined);
  if (v === undefined) throw new Error('missing --' + name);
  return v;
}

async function targets() {
  const res = await fetch(`http://${HOST}:${PORT}/json`);
  if (!res.ok) throw new Error('GET /json -> HTTP ' + res.status);
  return res.json();
}

class Session {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); }
  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error('websocket timeout')), 8000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(this); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('websocket error')); });
      ws.addEventListener('message', (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.id && this.pending.has(m.id)) {
          const { resolve: res, timer: t } = this.pending.get(m.id);
          clearTimeout(t);
          this.pending.delete(m.id);
          res(m);
        }
      });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('timeout: ' + method)); }
      }, 30000);
      this.pending.set(id, {
        timer,
        resolve: (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result))
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) {
      const ex = r.exceptionDetails.exception || {};
      throw new Error('page exception: ' + (ex.description || JSON.stringify(r.exceptionDetails)));
    }
    return r.result ? r.result.value : undefined;
  }
  close() { try { this.ws.close(); } catch {} }
}

async function sessionFor(needle) {
  const list = await targets();
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const page = pages.find((p) => (p.url || '').includes(needle) || (p.title || '').includes(needle));
  if (!page) throw new Error('no page target matching ' + needle + '; have: ' + pages.map((p) => p.title + ' | ' + (p.url || '').slice(0, 60)).join(' ; '));
  return { page, s: await new Session(page.webSocketDebuggerUrl).open() };
}

const S = (v) => JSON.stringify(v);

// ------------------------------------------------------------------ commands

async function cmdTargets() {
  return (await targets()).filter((t) => t.type === 'page').map((t) => ({ title: t.title, url: t.url }));
}

async function cmdState() {
  const { s } = await sessionFor(arg('page', DEFAULT_PAGE));
  const out = await s.eval(`(() => {
    const st = window.store.getState();
    const af = st.allFiles || {};
    const dt = st.downloadTask || {};
    return JSON.stringify({
      href: location.href,
      login: !!(st.user && st.user.isLogin),
      nickname: st.user && (st.user.nickName || st.user.nickname),
      currentFid: af.currentFid,
      path: (af.pathList || []).map((p) => p.text),
      count: (af.list || []).length,
      selected: (af.selectedRowKeys || []).length,
      downloads: {
        running: dt.runningTasksCount || 0,
        working: dt.workingTasksCount || 0,
        runningTasks: (dt.transportTasks || []).length,
        complete: (dt.completeTasks || []).length
      }
    });
  })()`);
  s.close();
  return JSON.parse(out);
}

async function cmdFiles() {
  const filter = String(arg('filter', ''));
  const limit = Number(arg('limit', 50));
  const { s } = await sessionFor(arg('page', DEFAULT_PAGE));
  const out = await s.eval(`(() => {
    const st = window.store.getState();
    const hash = location.hash || '';
    const mode = hash.includes('/list/search') ? 'search' : (hash.includes('/list/saveas') ? 'saveas' : 'folder');
    const sf = st.saveFiles || {};
    const af = st.allFiles || {};
    const se = (st.file && st.file.search) || {};
    const sr = st.searchResult || {};
    let list;
    if (mode === 'search') {
      list = [];
      for (const m of sr.searchAll || []) {
        for (const x of m.list || []) if (x && x.file_name) list.push(Object.assign({}, x, { __searchType: m.searchType }));
      }
    } else {
      list = (mode === 'saveas' ? sf.saveasList : af.list) || [];
    }
    const f = ${S(filter)};
    const rows = list.filter((x) => x && x.file_name && (!f || String(x.file_name).includes(f))).slice(0, ${limit})
      .map((x) => ({ fid: x.fid, name: x.file_name, size: x.size, dir: !!(x.dir || x.file_type === 0), type: x.__searchType || x.file_type, source: x.file_source || x.source || '' }));
    const pathList = mode === 'saveas' ? ['转存的内容'] : (mode === 'search' ? ['搜索结果'] : (af.pathList || []).map((p) => p.text));
    return JSON.stringify({ mode, path: pathList, total: list.length, rows });
  })()`);
  s.close();
  return JSON.parse(out);
}
async function cmdSearch() {
  const keyword = String(arg('name', arg('keyword', '')));
  if (!keyword) throw new Error('search needs --name <keyword>');
  const limit = Number(arg('limit', 50));
  const type = String(arg('type', 'all'));
  const saveasOnly = !!arg('saveas', false);
  const { s } = await sessionFor(DEFAULT_PAGE);
  const out = await s.eval(`(async () => {
    const kw = ${S(String(keyword))};
    const wantType = ${S(type)};
    const prevHash = location.hash || '#/list/saveas';
    location.hash = '#/list/search?&keyword=' + encodeURIComponent(kw) + '&searchType=all';
    await new Promise((r) => setTimeout(r, 300));
    let dispatchError = null;
    try {
      await window.store.dispatch.searchResult.search({ keyword: kw });
    } catch (e) { dispatchError = e && (e.message || String(e)); }
    const deadline = Date.now() + 12000;
    let sr = window.store.getState().searchResult;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      sr = window.store.getState().searchResult;
      if (!sr.loading && ((sr.searchAll || []).length || sr.total)) break;
    }
    const modules = (sr.searchAll || []).filter((m) => wantType === 'all' || m.searchType === wantType).map((m) => ({
      type: m.searchType,
      total: m.total,
      names: (m.list || []).filter((x) => x && x.file_name).map((x) => x.file_name).slice(0, 5)
    }));
    const rows = [];
    for (const m of sr.searchAll || []) {
      if (wantType !== 'all' && m.searchType !== wantType) continue;
      for (const x of m.list || []) {
        if (!x || !x.file_name) continue;
        const src = [x.file_source, x.source, x.source_display].filter(Boolean).join(' ');
        rows.push({ name: x.file_name, fid: x.fid, dir: !!(x.dir || x.file_type === 0), size: x.size || 0, type: m.searchType, pdir_fid: x.pdir_fid || '', source: src, saveas: /saveas|save_share/i.test(src) });
      }
    }
    location.hash = prevHash;
    return JSON.stringify({ ok: true, keyword: kw, loading: sr.loading, total: sr.total, modules, rows, dispatchError, restoredHash: prevHash });
  })()`);
  s.close();
  const result = JSON.parse(out);
  result.rows = (result.rows || []).filter((x) => !saveasOnly || x.saveas).slice(0, limit);
  result.count = result.rows.length;
  result.type = type;
  result.saveasOnly = saveasOnly;
  return result;
}
async function cmdDownload() {
  const fid = arg('fid', '');
  const name = arg('name', '');
  const savePath = String(arg('save-path', DEFAULT_SAVE_DIR));
  fs.mkdirSync(savePath, { recursive: true });
  const source = String(arg('source', 'agent-cdp-bridge'));
  const waitSec = Number(arg('wait', 60));
  if (!fid && !name) throw new Error('download needs --fid or --name');

  const { s, page } = await sessionFor(arg('page', DEFAULT_PAGE));
  const out = await s.eval(`(async () => {
    const st = window.store.getState();
    const hash = location.hash || '';
    const mode = hash.includes('/list/saveas') ? 'saveas' : 'folder';
    const sf = st.saveFiles || {};
    const af = st.allFiles || {};
    const sr = st.searchResult || {};
    const primary = (mode === 'saveas' ? sf.saveasList : af.list) || [];
    const secondary = (mode === 'saveas' ? af.list : sf.saveasList) || [];
    const searchLists = (sr.searchAll || []).map((m) => m.list || []);
    const fid = ${S(String(fid))};
    const name = ${S(String(name))};
    const findIn = (list) => fid ? list.find((x) => x && x.fid === fid) : list.find((x) => x && x.file_name && String(x.file_name).includes(name));
    let f = findIn(primary) || findIn(secondary);
    if (!f) for (const list of searchLists) { f = findIn(list); if (f) break; }
    if (!f) return JSON.stringify({ ok: false, error: 'file not found in current list / search results', mode, available: primary.concat(secondary).map((x) => x.file_name).slice(0, 40) });
    const usedSource = primary.includes(f) ? mode : (secondary.includes(f) ? (mode === 'saveas' ? 'folder' : 'saveas') : 'search');
    const info = Object.assign({}, f, { dir_fid: f.pdir_fid, file: true });
    const before = window.store.getState().downloadTask;
    try {
      await window.store.dispatch.downloadTask.create({
        savePath: ${S(String(savePath))},
        infos: [info],
        source: ${S(source)} + ':' + usedSource,
        extraParams: {}
      });
    } catch (e) {
      return JSON.stringify({ ok: false, error: 'dispatch threw: ' + (e && (e.message || e)) });
    }
    const after = window.store.getState().downloadTask;
    return JSON.stringify({
      ok: true,
      mode,
      source: usedSource,
      fid: f.fid,
      name: f.file_name,
      size: f.size,
      isDir: !!(f.dir || f.file_type === 0),
      savePath: ${S(String(savePath))},
      tasks: {
        completeBefore: (before.completeTasks || []).length,
        completeAfter: (after.completeTasks || []).length,
        running: (after.transportTasks || []).length
      }
    });
  })()`);
  s.close();
  const result = JSON.parse(out);
  result.page = page.title;

  // --async: create the task, persist a job file, return immediately. A separate
  // `wait --job` process (ideally a harness background job) watches for completion.
  if (arg('async', false)) {
    if (!result.ok) return result;
    ensureJobDir();
    let taskId = null;
    if (!result.isDir) {
      const deadline = Date.now() + 4000;
      const sess = await sessionFor(arg('page', DEFAULT_PAGE));
      while (Date.now() < deadline && !taskId) {
        const found = await sess.s.eval(`(() => {
          const d = window.store.getState().downloadTask;
          const all = [].concat(d.transportTasks || [], d.completeTasks || [], d.rootTransportTasks || [], d.rootCompleteTasks || []);
          const t = all.find((x) => x && (x.fid === ${S(String(result.fid))} || x.name === ${S(String(result.name))}));
          return t ? JSON.stringify({ id: t.id, status: t.status }) : null;
        })()`);
        if (found) taskId = JSON.parse(found).id;
        else await sleep(250);
      }
      sess.s.close();
    }
    const jobId = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-').slice(0, 15) + '-' + String(result.fid).slice(0, 8);
    const job = {
      jobId, state: 'running', createdAt: new Date().toISOString(),
      page: result.page, fid: result.fid, name: result.name, size: result.size, isDir: result.isDir,
      savePath: String(savePath), source, taskId, notification: null, download: null, error: null
    };
    const file = path.join(JOB_DIR, jobId + '.json');
    writeJob(file, job);
    let detached = null;
    if (arg('detach-wait', false)) {
      const waitTimeout = String(arg('wait-timeout', 3600));
      const log = path.join(JOB_DIR, jobId + '.log');
      // WMI creates the process outside this agent's process tree, so it survives after the
      // current command/turn ends (many agent harnesses reap descendants on exit). Fall back
      // to a normal detached spawn when WMI is unavailable.
      try {
        const { execFileSync } = require('node:child_process');
        const cmdline = `"${process.execPath}" "${__filename}" wait --job "${jobId}" --timeout ${waitTimeout} --out "${file}"`;
        const ps = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${cmdline.replace(/'/g, "''")}'} | ConvertTo-Json -Compress`;
        const raw = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 20000, windowsHide: true }).trim();
        const created = JSON.parse(raw);
        if (created.ReturnValue !== 0) throw new Error('WMI ReturnValue ' + created.ReturnValue);
        detached = { pid: created.ProcessId, method: 'wmi', log };
        job.waitPid = created.ProcessId;
        job.waitMethod = 'wmi';
        job.waitLog = log;
      } catch (e) {
        try {
          const { spawn } = require('node:child_process');
          const fd = fs.openSync(log, 'a');
          const child = spawn(process.execPath, [__filename, 'wait', '--job', jobId, '--timeout', waitTimeout, '--out', file], { detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
          child.unref();
          detached = { pid: child.pid, method: 'spawn', log, wmiError: e.message };
          job.waitPid = child.pid;
          job.waitMethod = 'spawn';
          job.waitLog = log;
        } catch (e2) { detached = { error: e2.message, wmiError: e.message }; }
      }
      writeJob(file, job);
    }
    return { ok: true, async: true, jobId, jobFile: file, fid: result.fid, name: result.name, size: result.size, savePath: String(savePath), taskId, detached };
  }

  // Poll the filesystem: completion = expected file exists with the expected byte size.
  if (result.ok && !result.isDir && waitSec > 0) {
    const target = require('node:path').join(savePath, result.name);
    const started = Date.now();
    let last = -1;
    while (Date.now() - started < waitSec * 1000) {
      if (fs.existsSync(target)) {
        const size = fs.statSync(target).size;
        if (size === result.size) {
          result.download = { path: target, bytes: size, complete: true, waitedMs: Date.now() - started };
          return result;
        }
        last = size;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    result.download = { path: target, complete: fs.existsSync(target), bytes: fs.existsSync(target) ? fs.statSync(target).size : last, waitedMs: Date.now() - started };
  }
  return result;
}

async function cmdJobs() {
  ensureJobDir();
  const rows = fs.readdirSync(JOB_DIR).filter((f) => f.endsWith('.json')).sort().slice(-20).reverse().map((f) => {
    try { const j = JSON.parse(fs.readFileSync(path.join(JOB_DIR, f), 'utf8')); return { jobId: j.jobId, state: j.state, name: j.name, createdAt: j.createdAt }; }
    catch { return { file: f, state: 'unreadable' }; }
  });
  return { dir: JOB_DIR, jobs: rows };
}

async function cmdLaunch() {
  let exe = String(arg('exe', '') || '');
  if (!exe) {
    const found = findClientExe();
    if (found) exe = found.exe;
  }
  if (!exe) return { ok: false, error: 'quark_cloud_drive.exe not found', hint: 'pass --exe <path> or set QUARK_CLIENT_EXE (auto-discovery checked running process / App Paths / common install dirs)' };
  const port = Number(arg('port', PORT));
  const url = String(arg('url', ''));
  const force = !!arg('force', false);
  const waitSec = Number(arg('wait', 40));

  // Already listening? Reuse it unless --force.
  try {
    const v = await (await fetch(`http://${HOST}:${port}/json/version`)).json();
    if (v && v.webSocketDebuggerUrl && !force) {
      const pages = (await (await fetch(`http://${HOST}:${port}/json`)).json()).filter((t) => t.type === 'page');
      return { ok: true, alreadyRunning: true, endpoint: `${HOST}:${port}`, pages: pages.length, hint: 'use --force to restart' };
    }
  } catch {}

  if (!fs.existsSync(exe)) return { ok: false, error: 'client exe not found: ' + exe, hint: 'set QUARK_CLIENT_EXE or pass --exe' };
  try { require('node:child_process').execFileSync('taskkill', ['/im', 'quark_cloud_drive.exe', '/f'], { stdio: 'ignore', timeout: 15000, windowsHide: true }); } catch {}
  await sleep(1500);

  const argv = [`"${exe}"`, `--remote-debugging-port=${port}`];
  if (url) argv.push(`"${url}"`);
  let started;
  try { started = wmiCreate(argv.join(' ')); }
  catch (e) {
    const { spawn } = require('node:child_process');
    const child = spawn(exe, ['--remote-debugging-port=' + port].concat(url ? [url] : []), { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    started = { pid: child.pid, method: 'spawn', wmiError: e.message };
  }

  const startedAt = Date.now();
  let pages = null;
  while (Date.now() - startedAt < waitSec * 1000) {
    try {
      const list = await (await fetch(`http://${HOST}:${port}/json`)).json();
      pages = list.filter((t) => t.type === 'page');
      if (pages.length) break;
    } catch {}
    await sleep(1000);
  }
  return {
    ok: !!pages,
    pid: started.pid,
    method: started.method,
    endpoint: `${HOST}:${port}`,
    pages: pages ? pages.length : 0,
    waitedMs: Date.now() - startedAt
  };
}

async function cmdDoctor() {
  const result = { node: process.version, cdp: null, pages: null, prefs: null, jobDir: JOB_DIR, saveDir: DEFAULT_SAVE_DIR, clientExe: findClientExe(), ok: false };
  try {
    result.cdp = { endpoint: `${HOST}:${PORT}` };
    const list = await targets();
    const pages = list.filter((t) => t.type === 'page');
    result.pages = { count: pages.length, titles: pages.map((t) => t.title || t.url) };
    const { s } = await sessionFor(arg('page', DEFAULT_PAGE));
    const raw = await s.eval(`(async () => {
      const c = window.quantum.ipc.consume("IPC_CLOUDDRIVE_BRIDGE");
      const to = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r({ __timeout: true }), 5000))]);
      const pref = await to(c.invoke({ channel: "bridge", method: "user.getUserPreference", args: [] }));
      return JSON.stringify({
        login: !!(window.store && window.store.getState().user && window.store.getState().user.isLogin),
        notificationEnable: pref && !pref.__timeout && pref.permissionSwitch && pref.permissionSwitch.notificationEnable,
        downloadEnable: pref && !pref.__timeout && pref.notificationSwitch && pref.notificationSwitch.downloadEnable,
        version: navigator.userAgent.includes('QuarkPC/') ? navigator.userAgent.split('QuarkPC/')[1].split(' ')[0] : null
      });
    })()`);
    s.close();
    result.prefs = JSON.parse(raw);
    result.ok = true;
  } catch (e) {
    result.error = e.message;
  }
  return result;
}

async function cmdPrefs() {
  const { s } = await sessionFor(arg('page', DEFAULT_PAGE));
  const out = await s.eval(`(async () => {
    const c = window.quantum.ipc.consume("IPC_CLOUDDRIVE_BRIDGE");
    const to = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r({ __timeout: true }), 5000))]);
    const pref = await to(c.invoke({ channel: "bridge", method: "user.getUserPreference", args: [] }));
    if (!pref || pref.__timeout) return JSON.stringify({ ok: false, error: "getUserPreference timeout" });
    return JSON.stringify({
      ok: true,
      notificationEnable: pref.permissionSwitch && pref.permissionSwitch.notificationEnable,
      notificationSwitch: pref.notificationSwitch,
      downloadPosition: pref.downloadPosition
    });
  })()`);
  s.close();
  return JSON.parse(out);
}

async function cmdNotifyEnable() {
  const { s } = await sessionFor(arg('page', DEFAULT_PAGE));
  const out = await s.eval(`(async () => {
    const c = window.quantum.ipc.consume("IPC_CLOUDDRIVE_BRIDGE");
    const to = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r({ __timeout: true }), 5000))]);
    const pref = await to(c.invoke({ channel: "bridge", method: "user.getUserPreference", args: [] }));
    if (!pref || pref.__timeout) return JSON.stringify({ ok: false, error: "getUserPreference timeout" });
    const before = pref.permissionSwitch && pref.permissionSwitch.notificationEnable;
    pref.permissionSwitch = Object.assign({}, pref.permissionSwitch, { notificationEnable: true });
    const setRes = await to(c.invoke({ channel: "bridge", method: "user.setUserPreference", args: [pref] }));
    const after = await to(c.invoke({ channel: "bridge", method: "user.getUserPreference", args: [] }));
    return JSON.stringify({
      ok: true,
      before,
      after: after && !after.__timeout && after.permissionSwitch && after.permissionSwitch.notificationEnable,
      set: setRes && setRes.__timeout ? "timeout" : "ok"
    });
  })()`);
  s.close();
  return JSON.parse(out);
}

async function cmdWait() {
  const ref = need('job');
  const timeoutSec = Number(arg('timeout', 3600));
  const intervalMs = Math.max(250, Number(arg('interval-ms', 1000)));
  const file = jobFile(String(ref));
  const job = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (job.state !== 'running') return job;

  const started = Date.now();
  let notification = null;
  let browserWs = null;
  let browserSend = null;

  // Watch for Quark's own notification window (modal-notification.html) via browser-level
  // target discovery. Best effort: if it never appears we still finish from task state.
  try {
    const ver = await (await fetch(`http://${HOST}:${PORT}/json/version`)).json();
    if (ver && ver.webSocketDebuggerUrl) {
      browserWs = new WebSocket(ver.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        browserWs.addEventListener('open', resolve);
        browserWs.addEventListener('error', reject);
        setTimeout(() => reject(new Error('browser websocket timeout')), 5000);
      });
      let bid = 0;
      const pending = new Map();
      browserSend = (method, params = {}, sessionId) => new Promise((resolve) => {
        const id = ++bid;
        pending.set(id, resolve);
        const msg = { id, method, params };
        if (sessionId) msg.sessionId = sessionId;
        browserWs.send(JSON.stringify(msg));
      });
      browserWs.addEventListener('message', (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
        if (m.method === 'Target.targetCreated' && m.params && m.params.targetInfo) {
          const ti = m.params.targetInfo;
          const url = String(ti.url || '');
          const title = String(ti.title || '');
          if (ti.type === 'page' && /modal-notification|notification/i.test(url + ' ' + title)) {
            browserSend('Target.attachToTarget', { targetId: ti.targetId, flatten: true }).then((att) => {
              const sid = att && att.result && att.result.sessionId;
              if (!sid) return;
              browserSend('Runtime.evaluate', { expression: "JSON.stringify({title:document.title,text:(document.body&&document.body.innerText||'').slice(0,600)})", returnByValue: true }, sid)
                .then((r) => {
                  const raw = r && r.result && r.result.result && r.result.result.value;
                  try { notification = Object.assign({ targetId: ti.targetId, url, observedAt: new Date().toISOString() }, raw ? JSON.parse(raw) : {}); }
                  catch { notification = { targetId: ti.targetId, url, observedAt: new Date().toISOString() }; }
                }).catch(() => { notification = { targetId: ti.targetId, url, observedAt: new Date().toISOString() }; });
            }).catch(() => {});
          }
        }
      });
      browserSend('Target.setDiscoverTargets', { discover: true }).catch(() => {});
    }
  } catch (e) { browserWs = null; }

  const { s } = await sessionFor(arg('page', DEFAULT_PAGE));
  const jobStartMs = Date.parse(job.createdAt) || 0;
  const taskId = String(job.taskId || '');
  let finalState = null;
  let last = null;
  try {
    while (Date.now() - started < timeoutSec * 1000) {
      const raw = await s.eval(`(() => {
        const d = window.store.getState().downloadTask;
        const fid = ${S(String(job.fid))}, name = ${S(String(job.name))};
        const taskId = ${S(taskId)};
        const start = ${jobStartMs};
        const match = (x) => !!x && (taskId ? x.id === taskId : ((x.fid === fid || x.name === name) && Number(x.finishTime || 0) >= start - 2000));
        const pick = (arr) => (arr || []).find(match) || null;
        const done = pick(d.completeTasks) || pick(d.rootCompleteTasks);
        const running = pick(d.transportTasks) || pick(d.rootTransportTasks);
        const t = done || running;
        if (!t) return JSON.stringify({ state: 'missing' });
        return JSON.stringify({ state: done ? 'done' : 'running', id: t.id, status: t.status, name: t.name, path: t.path, size: t.size, progress: t.progress, finishTime: t.finishTime });
      })()`);
      last = JSON.parse(raw);
      if (last.state === 'done') {
        // Quark fires its own notification window right after the task turns FINISH; give it
        // a short grace window so the caller gets the notification text, not just task state.
        const graceUntil = Date.now() + 9000;
        while (Date.now() < graceUntil && !notification) {
          await sleep(250);
          if (!notification) {
            try {
              const list = await (await fetch(`http://${HOST}:${PORT}/json`)).json();
              const nt = list.find((t) => t.type === 'page' && /modal-notification/i.test(t.url || ''));
              if (nt) {
                notification = { targetId: nt.id, url: nt.url, title: nt.title, via: 'json-poll' };
                try {
                  if (nt.webSocketDebuggerUrl) {
                    const pws = new WebSocket(nt.webSocketDebuggerUrl);
                    await new Promise((res, rej) => {
                      pws.addEventListener('open', res);
                      pws.addEventListener('error', rej);
                      setTimeout(() => rej(new Error('notification ws timeout')), 3000);
                    });
                    let pid = 0; const ppend = new Map();
                    pws.addEventListener('message', (ev) => {
                      let m; try { m = JSON.parse(ev.data); } catch { return; }
                      if (m.id && ppend.has(m.id)) { ppend.get(m.id)(m); ppend.delete(m.id); }
                    });
                    const psend = (method, params = {}) => new Promise((res) => {
                      const myId = ++pid; ppend.set(myId, res); pws.send(JSON.stringify({ id: myId, method, params }));
                    });
                    for (let attempt = 0; attempt < 10; attempt++) {
                      await sleep(attempt === 0 ? 800 : 600);
                      const er = await psend('Runtime.evaluate', { expression: "JSON.stringify({title:document.title,text:(document.body&&document.body.innerText||'').slice(0,800)})", returnByValue: true });
                      const raw = er && er.result && er.result.result && er.result.result.value;
                      if (raw) {
                        const got = JSON.parse(raw);
                        if (got && (got.text || got.title)) { Object.assign(notification, got); break; }
                      }
                    }
                    try { pws.close(); } catch {}
                  }
                } catch {}
              }
            } catch {}
          }
        }
        const status = String(last.status || '').toUpperCase();
        const ok = status === 'FINISH' || status === 'FINISHED' || status === 'SUCCESS' || status === 'COMPLETE';
        finalState = ok ? 'completed' : 'failed';
        if (!ok) job.error = 'task status ' + last.status;
        break;
      }
      await sleep(intervalMs);
    }
  } finally {
    s.close();
    if (browserWs) { try { browserWs.close(); } catch {} }
  }

  if (!finalState) finalState = 'timeout';
  job.state = finalState;
  job.notification = notification;
  job.download = last;
  job.waitedMs = Date.now() - started;
  job.finishedAt = new Date().toISOString();
  if (finalState === 'completed' && job.name) {
    const target = path.join(job.savePath, job.name);
    job.file = { path: target, exists: fs.existsSync(target), bytes: fs.existsSync(target) ? fs.statSync(target).size : null, expected: job.size };
    if (job.file.exists && job.file.expected && job.file.bytes !== job.file.expected) finalState = 'failed', job.error = 'file size mismatch';
    job.state = finalState;
  }
  writeJob(file, job);
  const outFile = arg('out', '');
  if (outFile) fs.writeFileSync(String(outFile), JSON.stringify(job, null, 1));
  return job;
}

async function cmdDispatch() {
  const model = need('model');
  const action = need('action');
  const timeoutMs = Number(arg('timeout-ms', 8000));
  let args = [];
  if (arg('args')) { try { args = JSON.parse(arg('args')); } catch (e) { throw new Error('--args must be a JSON array'); } }
  if (!Array.isArray(args)) args = [args];
  const { s } = await sessionFor(arg('page', DEFAULT_PAGE));
  const out = await s.eval(`(async () => {
    const model = ${S(String(model))};
    const action = ${S(String(action))};
    const args = ${S(args)};
    const m = window.store.dispatch[model];
    if (!m) return JSON.stringify({ ok: false, error: 'no model ' + model, models: Object.keys(window.store.dispatch).slice(0, 40) });
    const fn = m[action];
    if (typeof fn !== 'function') return JSON.stringify({ ok: false, error: 'no action ' + model + '.' + action, actions: Object.keys(m) });
    try {
      const timeout = new Promise((r) => setTimeout(() => r({ __timeout: true }), ${Math.max(100, timeoutMs)}));
      const r = await Promise.race([fn(...args), timeout]);
      if (r && r.__timeout) return JSON.stringify({ ok: false, error: 'timeout (action did not settle)', model, action });
      let serialized = null;
      try { serialized = JSON.parse(JSON.stringify(r === undefined ? null : r)); } catch {}
      return JSON.stringify({ ok: true, model, action, result: serialized });
    } catch (e) {
      return JSON.stringify({ ok: false, error: 'action threw: ' + (e && (e.message || e)) });
    }
  })()`);
  s.close();
  return JSON.parse(out);
}

async function cmdCall() {
  const method = need('method');
  const channel = String(arg('channel', 'bridge'));
  const timeoutMs = Number(arg('timeout-ms', 5000));
  let args = [];
  if (arg('args')) { try { args = JSON.parse(arg('args')); } catch { throw new Error('--args must be a JSON array'); } }
  if (!Array.isArray(args)) args = [args];
  const { s } = await sessionFor(arg('page', DEFAULT_PAGE));
  const out = await s.eval(`(async () => {
    const consumer = window.quantum.ipc.consume("IPC_CLOUDDRIVE_BRIDGE");
    const p = consumer.invoke({ channel: ${S(channel)}, method: ${S(String(method))}, args: ${S(args)} });
    const timeout = new Promise((r) => setTimeout(() => r({ __timeout: true }), ${Math.max(100, timeoutMs)}));
    const r = await Promise.race([p, timeout]);
    return JSON.stringify(r && r.__timeout ? { ok: false, error: 'timeout', method: ${S(String(method))} } : { ok: true, method: ${S(String(method))}, result: r });
  })()`);
  s.close();
  return JSON.parse(out);
}

async function cmdReactClick() {
  const text = need('text');
  const event = String(arg('event', 'click')); // click | mousedown | dblclick
  const prop = 'on' + event.charAt(0).toUpperCase() + event.slice(1);
  const { s } = await sessionFor(arg('page', DEFAULT_PAGE));
  const out = await s.eval(`(() => {
    const want = ${S(String(text))};
    const prop = ${S(prop)};
    const cands = Array.from(document.querySelectorAll('body *')).filter((el) => {
      const own = (el.innerText || '').trim();
      return own === want || (el.children.length === 0 && (el.textContent || '').trim() === want);
    });
    if (!cands.length) return JSON.stringify({ ok: false, error: 'no element with text ' + want });
    const area = (el) => { const r = el.getBoundingClientRect(); return Math.max(1, r.width) * Math.max(1, r.height); };
    cands.sort((a, b) => area(a) - area(b));
    const el = cands[0];
    const rk = Object.keys(el).find((k) => k.startsWith('__reactProps'));
    const props = rk ? el[rk] : null;
    const keys = props ? Object.keys(props).filter((k) => /^on[A-Z]/.test(k)) : [];
    const handler = props && props[prop];
    if (typeof handler !== 'function') {
      return JSON.stringify({ ok: false, error: 'no ' + prop + ' handler', tag: el.tagName, cls: String(el.className || '').slice(0, 80), handlers: keys });
    }
    const fake = {
      type: ${S(event)},
      target: el, currentTarget: el,
      nativeEvent: {}, button: 0, buttons: 1, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false,
      stopPropagation() {}, preventDefault() {}, persist() {},
      isDefaultPrevented: () => false, isPropagationStopped: () => false
    };
    try {
      const ret = handler(fake);
      return JSON.stringify({ ok: true, tag: el.tagName, cls: String(el.className || '').slice(0, 80), handlers: keys, returned: ret === undefined ? null : typeof ret });
    } catch (e) {
      return JSON.stringify({ ok: false, error: 'handler threw: ' + (e && (e.message || e)) });
    }
  })()`);
  s.close();
  return JSON.parse(out);
}

async function cmdEval() {
  const file = arg('file', '');
  const expr = arg('expr', '');
  let code = expr;
  if (file) code = fs.readFileSync(String(file), 'utf8');
  if (!code) throw new Error('eval needs --expr or --file');
  const { s } = await sessionFor(arg('page', DEFAULT_PAGE));
  const out = await s.eval(code);
  s.close();
  return { result: out };
}

// ------------------------------------------------------------------ main

async function main() {
  const cmd = process.argv[2];
  const commands = { targets: cmdTargets, state: cmdState, files: cmdFiles, search: cmdSearch, download: cmdDownload, wait: cmdWait, jobs: cmdJobs, launch: cmdLaunch, restart: cmdLaunch, doctor: cmdDoctor, prefs: cmdPrefs, 'notify-enable': cmdNotifyEnable, dispatch: cmdDispatch, call: cmdCall, 'react-click': cmdReactClick, eval: cmdEval };
  const fn = commands[cmd];
  if (!fn) {
    console.error('usage: cdp-bridge.js <' + Object.keys(commands).join('|') + '> [options]');
    process.exit(2);
  }
  const out = await fn();
  console.log(JSON.stringify(out, null, 1));
  // Give libuv a moment to drain WebSocket close callbacks, then force-exit as a safety net.
  setTimeout(() => process.exit(0), 300).unref();
}

main().catch((e) => { console.error('ERROR ' + e.message); process.exit(1); });
