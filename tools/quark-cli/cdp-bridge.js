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
 *   node cdp-bridge.js download --name "夸克网盘使用指南.pdf" --save-path D:\tmp\dl
 * landed the file byte-for-byte (1,028,784 bytes) while the client window stayed
 * off-screen and unfocused.
 *
 * Commands:
 *   targets                                   list CDP page targets
 *   state                                     login + folder + task summary
 *   files [--filter <substr>] [--limit N]      list current folder entries (fid/name/size)
 *   download --fid <fid> | --name <substr>
 *            --save-path <dir> [--source <s>] [--wait <seconds>]
 *   dispatch --model <name> --action <name> [--args <json-array>]
 *   call     --method <ipc method> [--channel bridge] [--args <json-array>] [--timeout-ms N]
 *   react-click --text <label> [--event click|mousedown|dblclick]
 *   eval --expr <js> | --file <path.js>
 *
 * Global: --page <url/title substring> (default index.html), CDP_HOST / CDP_PORT.
 * Every command prints one JSON object.
 */
'use strict';
const fs = require('node:fs');

const HOST = process.env.CDP_HOST || '127.0.0.1';
const PORT = Number(process.env.CDP_PORT || 9222);
const DEFAULT_PAGE = 'index.html';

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
      ws.addEventListener('open', () => resolve(this));
      ws.addEventListener('error', () => reject(new Error('websocket error')));
      ws.addEventListener('message', (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
      });
      setTimeout(() => reject(new Error('websocket timeout')), 8000);
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)));
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('timeout: ' + method)); } }, 30000);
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
    const list = (st.allFiles && st.allFiles.list) || [];
    const f = ${S(filter)};
    const rows = list.filter((x) => !f || (x.file_name || '').includes(f)).slice(0, ${limit})
      .map((x) => ({ fid: x.fid, name: x.file_name, size: x.size, dir: !!x.dir, type: x.file_type }));
    return JSON.stringify({ path: (st.allFiles.pathList || []).map((p) => p.text), total: list.length, rows });
  })()`);
  s.close();
  const parsed = JSON.parse(out);
  return parsed;
}

async function cmdDownload() {
  const fid = arg('fid', '');
  const name = arg('name', '');
  const savePath = need('save-path');
  const source = String(arg('source', 'agent-cdp-bridge'));
  const waitSec = Number(arg('wait', 60));
  if (!fid && !name) throw new Error('download needs --fid or --name');

  const { s, page } = await sessionFor(arg('page', DEFAULT_PAGE));
  const out = await s.eval(`(async () => {
    const st = window.store.getState();
    const list = (st.allFiles && st.allFiles.list) || [];
    const fid = ${S(String(fid))};
    const name = ${S(String(name))};
    const f = fid ? list.find((x) => x.fid === fid) : list.find((x) => (x.file_name || '').includes(name));
    if (!f) return JSON.stringify({ ok: false, error: 'file not found in current folder', available: list.map((x) => x.file_name).slice(0, 30) });
    const info = Object.assign({}, f, { dir_fid: f.pdir_fid, file: !!f.file });
    const before = window.store.getState().downloadTask;
    try {
      await window.store.dispatch.downloadTask.create({
        savePath: ${S(String(savePath))},
        infos: [info],
        source: ${S(source)},
        extraParams: {}
      });
    } catch (e) {
      return JSON.stringify({ ok: false, error: 'dispatch threw: ' + (e && (e.message || e)) });
    }
    const after = window.store.getState().downloadTask;
    return JSON.stringify({
      ok: true,
      fid: f.fid,
      name: f.file_name,
      size: f.size,
      isDir: !!f.dir,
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
  const commands = { targets: cmdTargets, state: cmdState, files: cmdFiles, download: cmdDownload, dispatch: cmdDispatch, call: cmdCall, 'react-click': cmdReactClick, eval: cmdEval };
  const fn = commands[cmd];
  if (!fn) {
    console.error('usage: cdp-bridge.js <' + Object.keys(commands).join('|') + '> [options]');
    process.exit(2);
  }
  const out = await fn();
  console.log(JSON.stringify(out, null, 1));
}

main().catch((e) => { console.error('ERROR ' + e.message); process.exit(1); });
