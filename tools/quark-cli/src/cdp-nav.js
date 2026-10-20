#!/usr/bin/env node
/**
 * cdp-nav.js - browse Quark "转存的内容" folders over CDP (no mouse, no focus).
 *
 * 转存的内容 root is a virtual list (window.store.saveFiles.saveasList); folders open
 * through the normal hash route (#/list/all/<fid>) and then live in window.store.allFiles.
 * This script hides that difference: ls / cd / pwd / back / tree / find.
 *
 * State is kept in <tool>/tmp/quark-nav.json so separate CLI calls know where they are.
 *
 * Commands:
 *   pwd
 *   ls [--filter <substr>] [--limit N]
 *   cd --name <substr> | --fid <fid> | --root
 *   back
 *   tree [--depth 2] [--max-dirs 8] [--limit 300]
 *   find --name <substr> [--depth 3] [--limit 400]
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
const NAV_FILE = process.env.QUARK_NAV_FILE || path.join(__dirname, '..', 'tmp', 'quark-nav.json');
const ROOT_HASH = '#/list/saveas';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
function need(name) { const v = arg(name, undefined); if (v === undefined) throw new Error('missing --' + name); return v; }

async function targets() {
  const res = await fetch('http://' + HOST + ':' + PORT + '/json');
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
          clearTimeout(t); this.pending.delete(m.id); res(m);
        }
      });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('timeout: ' + method)); } }, 30000);
      this.pending.set(id, { timer, resolve: (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)) });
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
async function sessionFor(page) {
  const list = await targets();
  const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const hit = pages.find((p) => (p.url || '').includes(page) || (p.title || '').includes(page));
  if (!hit) throw new Error('no page target matching ' + page + '; have: ' + pages.map((p) => p.title).join(' ; '));
  return new Session(hit.webSocketDebuggerUrl).open();
}

function readNav() { try { return JSON.parse(fs.readFileSync(NAV_FILE, 'utf8')); } catch { return null; } }
function writeNav(nav) { fs.mkdirSync(path.dirname(NAV_FILE), { recursive: true }); fs.writeFileSync(NAV_FILE, JSON.stringify(nav, null, 1)); }
function defaultNav() { return { stack: [{ name: '转存的内容', fid: '0', hash: ROOT_HASH, mode: 'saveas' }], updatedAt: new Date().toISOString() }; }
function currentNav() { return readNav() || defaultNav(); }

const VIEW_EXPR = "(function(){var st=window.store.getState();var h=location.hash;var m=h.indexOf('/list/saveas')>=0?'saveas':(h.indexOf('/list/all/')>=0?'folder':'other');var sf=st.saveFiles||{},af=st.allFiles||{};function rows(a){return (a||[]).filter(function(x){return x&&(x.file_name||x.name);}).map(function(x){return {name:x.file_name||x.name,fid:x.fid,dir:!!(x.dir||x.file_type===0),size:x.size||0};});}return JSON.stringify({hash:h,mode:m,allFiles:{fid:af.currentFid,loading:!!af.loading,total:af.total,rows:rows(af.list)},saveFiles:{listType:sf.listType,loading:!!sf.loading,total:sf.saveAsTotal,rows:rows(sf.saveasList)}});})()";
async function readView(s) { return JSON.parse(await s.eval(VIEW_EXPR)); }

async function navigate(s, hash, mode, fid) {
  await s.eval('(function(){location.hash=' + JSON.stringify(hash) + ';return location.hash;})()');
  const started = Date.now();
  let view = await readView(s);
  while (Date.now() - started < 20000) {
    await sleep(400);
    view = await readView(s);
    if (mode === 'saveas') {
      if (view.mode === 'saveas' && !view.saveFiles.loading) {
        if (view.saveFiles.listType === 'saveAs' || view.saveFiles.rows.length) return view;
        // lost root list (e.g. deep link after folder browsing): reload once
        await s.eval('(function(){location.reload();return "reload";})()');
        await sleep(9000);
        const t0 = Date.now();
        while (Date.now() - t0 < 15000) {
          await sleep(600);
          view = await readView(s).catch(() => null);
          if (view && view.mode === 'saveas' && !view.saveFiles.loading && (view.saveFiles.listType === 'saveAs' || view.saveFiles.rows.length)) return view;
        }
        return view;
      }
    } else {
      if (view.mode === 'folder' && String(view.allFiles.fid) === String(fid) && !view.allFiles.loading) return view;
    }
  }
  return view;
}

function rowsOf(view) {
  if (view.mode === 'saveas') return view.saveFiles.rows;
  return view.allFiles.rows;
}
function normRows(rows, filter, limit) {
  const f = String(filter || '');
  return (rows || []).filter((x) => !f || String(x.name).includes(f)).slice(0, Number(limit || 100));
}

async function cmdPwd() {
  const s = await sessionFor(DEFAULT_PAGE);
  try {
    const view = await readView(s);
    const nav = currentNav();
    return { ok: true, path: nav.stack.map((x) => x.name), mode: view.mode, hash: view.hash, loaded: { total: view.mode === 'saveas' ? view.saveFiles.total : view.allFiles.total, rows: rowsOf(view).length }, navFile: NAV_FILE };
  } finally { s.close(); }
}

async function cmdLs() {
  const s = await sessionFor(DEFAULT_PAGE);
  try {
    const view = await readView(s);
    const nav = currentNav();
    const rows = rowsOf(view);
    return { ok: true, path: nav.stack.map((x) => x.name), mode: view.mode, hash: view.hash, total: view.mode === 'saveas' ? view.saveFiles.total : view.allFiles.total, rows: normRows(rows, arg('filter', ''), arg('limit', 100)) };
  } finally { s.close(); }
}

async function cmdCd() {
  const s = await sessionFor(DEFAULT_PAGE);
  try {
    const view = await readView(s);
    const nav = currentNav();
    let target = null;
    if (arg('root', false)) {
      await navigate(s, ROOT_HASH, 'saveas');
      nav.stack = [{ name: '转存的内容', fid: '0', hash: ROOT_HASH, mode: 'saveas' }];
      target = nav.stack[0];
    } else {
      const rows = rowsOf(view);
      if (arg('fid', '')) {
        const fid = String(arg('fid'));
        target = rows.find((x) => x.fid === fid) || { fid, name: fid, dir: true, size: 0 };
      } else {
        const name = String(need('name'));
        const hits = rows.filter((x) => String(x.name).includes(name));
        if (!hits.length) return { ok: false, error: 'folder not found: ' + name, available: rows.map((x) => x.name).slice(0, 30) };
        target = hits[0];
      }
      if (!target.dir) return { ok: false, error: 'not a folder: ' + target.name, fid: target.fid };
      const hash = '#/list/all/' + target.fid;
      await navigate(s, hash, 'folder', target.fid);
      nav.stack.push({ name: target.name, fid: String(target.fid), hash, mode: 'folder' });
      target = nav.stack[nav.stack.length - 1];
    }
    nav.updatedAt = new Date().toISOString();
    writeNav(nav);
    const after = await readView(s);
    return { ok: true, path: nav.stack.map((x) => x.name), mode: after.mode, hash: after.hash, rows: normRows(rowsOf(after), '', 100) };
  } finally { s.close(); }
}

async function cmdBack() {
  const nav = currentNav();
  if (nav.stack.length <= 1) return { ok: false, error: 'already at root' };
  nav.stack.pop();
  const top = nav.stack[nav.stack.length - 1];
  const s = await sessionFor(DEFAULT_PAGE);
  try {
    await navigate(s, top.hash, top.mode, top.fid);
    nav.updatedAt = new Date().toISOString();
    writeNav(nav);
    const view = await readView(s);
    return { ok: true, path: nav.stack.map((x) => x.name), mode: view.mode, hash: view.hash, rows: normRows(rowsOf(view), '', 100) };
  } finally { s.close(); }
}

async function walk(opts) {
  const s = await sessionFor(DEFAULT_PAGE);
  const nav = currentNav();
  const start = nav.stack[nav.stack.length - 1];
  const depth = Number(opts.depth || 2);
  const maxDirs = Number(opts.maxDirs || 8);
  const maxNodes = Number(opts.limit || 300);
  const nodes = [];
  try {
    const view = await readView(s);
    const startRows = rowsOf(view);
    const queue = [{ fid: String(start.fid), path: [], depth: 0, rows: startRows }];
    const visited = new Set();
    while (queue.length && nodes.length < maxNodes) {
      const cur = queue.shift();
      if (visited.has(cur.fid)) continue;
      visited.add(cur.fid);
      let rows = cur.rows;
      if (!rows) {
        const v = await navigate(s, '#/list/all/' + cur.fid, 'folder', cur.fid);
        rows = v.allFiles.rows;
      }
      let dirs = 0;
      for (const item of rows || []) {
        if (nodes.length >= maxNodes) break;
        const pathArr = cur.path.concat(item.name);
        nodes.push({ path: pathArr, name: item.name, fid: item.fid, dir: item.dir, size: item.size });
        if (item.dir && cur.depth < depth && dirs < maxDirs) { queue.push({ fid: item.fid, path: pathArr, depth: cur.depth + 1, rows: null }); dirs++; }
      }
      // keep navigation deterministic: restore the start route after each folder is read
      if (cur.depth > 0) await navigate(s, start.hash, start.mode, start.fid);
    }
    await navigate(s, start.hash, start.mode, start.fid);
    return { ok: true, start: nav.stack.map((x) => x.name), depth, nodes };
  } finally { s.close(); }
}

async function cmdTree() {
  const r = await walk({ depth: arg('depth', 2), maxDirs: arg('max-dirs', 8), limit: arg('limit', 300) });
  return { ok: true, start: r.start, depth: r.depth, count: r.nodes.length, nodes: r.nodes };
}

async function cmdFind() {
  const name = String(need('name'));
  const r = await walk({ depth: arg('depth', 3), maxDirs: arg('max-dirs', 10), limit: arg('limit', 400) });
  return { ok: true, query: name, start: r.start, matches: r.nodes.filter((n) => String(n.name).includes(name)), scanned: r.nodes.length };
}

async function main() {
  const cmd = process.argv[2];
  const commands = { pwd: cmdPwd, ls: cmdLs, cd: cmdCd, back: cmdBack, tree: cmdTree, find: cmdFind };
  const fn = commands[cmd];
  if (!fn) { console.error('usage: cdp-nav.js <' + Object.keys(commands).join('|') + '> [options]'); process.exit(2); }
  const out = await fn();
  console.log(JSON.stringify(out, null, 1));
  setTimeout(() => process.exit(0), 300).unref();
}
main().catch((e) => { console.error('ERROR ' + e.message); process.exit(1); });
