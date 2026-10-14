/**
 * Video-channels (视频号) decode-key capturer for Weixin 4.x (Windows) — read-only.
 *
 * Goal: while the user plays a 视频号 video in the desktop client, the playback
 * pipeline holds `/stodownload` URLs and their paired `decode_key` values in its
 * heap. Disk never sees a plaintext file (26 h scan: only databases), so memory
 * is the capture window. This script scans for the JSON field names and for the
 * `/stodownload` marker, and dumps a wide byte window so a hit shows the full
 * `"url":"…stodownload…","decode_key":"NNNNNNNNNN","url_token":"…"` context.
 *
 * Read-only: Memory.scanSync + reads. No writes, no input injection.
 *
 * usage:
 *   frida -p <Weixin main pid> -l scripts/wechat-hook-video.js
 *
 * ledger: %USERPROFILE%\.cyberboss\hook-video-scan.jsonl (JSONL, new hits only)
 */

'use strict';

var HOME = 'C:\\Users\\79388\\.cyberboss\\';
var LEDGER = HOME + 'hook-video-scan2.jsonl';
var SCAN_INTERVAL_MS = 30000;
var PATTERNS = ['decode_key', 'decodeKey', 'url_token', 'stodownload'];
// Sanity patterns: strings that MUST exist somewhere in this process if the
// scanner and its range coverage actually work. A zero on all of these means
// the instrument is wrong, not that the target is absent.
var SELFTEST = ['filehelper', 'Weixin.dll', 'Windows'];
var MAX_MATCHES_PER_RANGE = 40;
var MAX_RANGE_SIZE = 0x60000000; // skip regions > 1.5 GB (a single scan of such a region can hang)
var CTX_BACK = 400;
var CTX_LEN = 3000;

/**
 * Frida's Memory.scan patterns are unambiguous in hex-byte form ("57 65 …").
 * Handing it a raw string relies on literal-string parsing that this runtime
 * did not honor (a self-test for "Windows" found zero). Convert explicitly.
 * ASCII only; UTF-8 multi-byte needles are handled by the caller if needed.
 */
function toPattern(text) {
  var parts = [];
  for (var i = 0; i < text.length; i++) {
    var c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return null;
    var h = c.toString(16);
    parts.push(h.length === 1 ? '0' + h : h);
  }
  return parts.join(' ');
}

var seen = {};
var rounds = 0;
var lastScanMs = 0;

function append(record) {
  try {
    if (append.__file === undefined) {
      append.__file = new File(LEDGER, 'a');
    }
    append.__file.write(JSON.stringify(record) + '\n');
    append.__file.flush();
  } catch (e) {
    // a locked ledger must never break the target
  }
}

function asciiAround(addr, back, len) {
  try {
    var start = addr.sub(back);
    var buf = start.readByteArray(len);
    if (buf === null) return '';
    var arr = new Uint8Array(buf);
    var out = '';
    for (var i = 0; i < arr.length; i++) {
      var c = arr[i];
      out += (c >= 0x20 && c < 0x7f) ? String.fromCharCode(c) : '.';
    }
    return out;
  } catch (e) {
    return '';
  }
}

function moduleRva(addr) {
  try {
    var m = Process.findModuleByAddress(addr);
    if (m === null) return null;
    return m.name + '+0x' + addr.sub(m.base).toString(16);
  } catch (e) {
    return null;
  }
}

function scanAll() {
  rounds += 1;
  var scanStart = Date.now();
  var totalHits = 0;
  var ranges = [];
  var errors = [];
  try {
    ranges = Process.enumerateRanges({ protection: 'rw-', coalesce: true })
      .concat(Process.enumerateRanges({ protection: 'r--', coalesce: true }));
  } catch (e) {
    append({ t: new Date().toISOString(), note: 'enumerateRanges failed: ' + e });
    return;
  }

  for (var r = 0; r < ranges.length; r++) {
    var rng = ranges[r];
    if (rng.size < 0x1000 || rng.size > MAX_RANGE_SIZE) continue;
    for (var p = 0; p < PATTERNS.length; p++) {
      var pat = PATTERNS[p];
      var hexPat = toPattern(pat);
      if (hexPat === null) continue;
      var matches = [];
      try {
        matches = Memory.scanSync(rng.base, rng.size, hexPat);
      } catch (e) {
        if (errors.length < 3) errors.push(String(e));
        continue;
      }
      for (var m = 0; m < matches.length && m < MAX_MATCHES_PER_RANGE; m++) {
        var addr = matches[m].address;
        var key = addr.toString();
        if (seen[key] === true) continue;
        seen[key] = true;
        totalHits += 1;
        append({
          t: new Date().toISOString(),
          round: rounds,
          pattern: pat,
          addr: key,
          module: moduleRva(addr),
          ascii: asciiAround(addr, CTX_BACK, CTX_LEN)
        });
      }
    }
  }
  lastScanMs = Date.now() - scanStart;
  append({
    t: new Date().toISOString(),
    note: 'round-complete',
    round: rounds,
    newHits: totalHits,
    totalSeen: Object.keys(seen).length,
    elapsedMs: lastScanMs,
    diag: { rangeCount: ranges.length, errors: errors }
  });
}

/**
 * Counting scan used by the startup self-test: how many matches exist right now
 * for one pattern, without recording addresses.
 */
function countPattern(pat, cap) {
  var count = 0;
  var hexPat = toPattern(pat);
  if (hexPat === null) return -1;
  var ranges = [];
  try {
    ranges = Process.enumerateRanges({ protection: 'rw-', coalesce: true })
      .concat(Process.enumerateRanges({ protection: 'r--', coalesce: true }));
  } catch (e) {
    return -1;
  }
  for (var r = 0; r < ranges.length; r++) {
    var rng = ranges[r];
    if (rng.size < 0x1000 || rng.size > MAX_RANGE_SIZE) continue;
    try {
      var matches = Memory.scanSync(rng.base, rng.size, hexPat);
      count += matches.length;
    } catch (e) {
      continue;
    }
    if (count >= cap) return cap;
  }
  return count;
}

function selfTest() {
  for (var i = 0; i < SELFTEST.length; i++) {
    append({ t: new Date().toISOString(), note: 'selftest', pattern: SELFTEST[i], hits: countPattern(SELFTEST[i], 200) });
  }
}

append({
  t: new Date().toISOString(),
  note: 'observer armed',
  pid: Process.id,
  patterns: PATTERNS,
  intervalMs: SCAN_INTERVAL_MS
});
selfTest();
scanAll();
setInterval(scanAll, SCAN_INTERVAL_MS);
