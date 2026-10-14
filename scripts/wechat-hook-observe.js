/**
 * Outbound-message observer for WeChat 4.x (Windows), injected with Frida.
 *
 * What it gives you
 * -----------------
 * 1. A verified byte-level view of every outgoing text message. The generic
 *    protobuf serialize core (0x657a00) is called with the message object in rcx
 *    and the output std::string in rdx. When that object's first qword is the
 *    SendMsgRequestNew descriptor (0x8b18448) the message is a text send, and the
 *    serialized bytes are captured verbatim.
 * 2. A low-noise liveness signal on the small three-field request parser
 *    (0x2d5ca70).
 *
 * Why the serialize core and not the descriptor's own slots: hooking the
 * descriptor slots required knowing which slot is the serializer, and two earlier
 * guesses were wrong. The core is identified by an embedded source path
 * (mars-private/mars/protobuf/google/protobuf/message_lite.cc) and was confirmed
 * on real traffic (a CUA-driven send) instead of by guessing.
 *
 * Read-only: Interceptor.attach only. Nothing is written to the target, no input
 * is injected.
 *
 * usage:
 *   frida -p <Weixin main pid> -l scripts/wechat-hook-observe.js
 *
 * ledgers (JSONL, in %USERPROFILE%\.cyberboss by default):
 *   hook-vtables.jsonl          (core, vtable) pairs for every protobuf message
 *   hook-outbound-bytes.jsonl   serialized bytes of SendMsgRequestNew sends
 */

'use strict';

var HOME = 'C:\\Users\\79388\\.cyberboss\\';
var VTABLE_LEDGER = HOME + 'hook-vtables.jsonl';
var BYTES_LEDGER = HOME + 'hook-outbound-bytes.jsonl';
var MAX_BYTES = 4096;

var SEND_MSG_REQUEST_NEW = 0x8b18448;

var files = {};
function append(pathName, record) {
  try {
    if (files[pathName] === undefined) files[pathName] = new File(pathName, 'a');
    files[pathName].write(JSON.stringify(record) + '\n');
    files[pathName].flush();
  } catch (e) {
    // a locked ledger must never break the client
  }
}

function rvaOf(addr) {
  var m = Process.findModuleByAddress(addr);
  if (m === null || m.name !== 'Weixin.dll') return null;
  return addr.sub(m.base);
}

function printableRuns(bytes) {
  var runs = [];
  var cur = '';
  for (var i = 0; i < bytes.length; i++) {
    var c = bytes[i];
    if (c >= 0x20 && c < 0x7f) {
      cur += String.fromCharCode(c);
    } else {
      if (cur.length >= 4) runs.push(cur);
      cur = '';
    }
  }
  if (cur.length >= 4) runs.push(cur);
  return runs.slice(0, 20);
}

function toHex(bytes, limit) {
  var out = '';
  var n = Math.min(bytes.length, limit);
  for (var i = 0; i < n; i++) {
    var h = bytes[i].toString(16);
    out += (h.length === 1 ? '0' : '') + h;
  }
  return out;
}

/**
 * Read the serialized payload out of the output std::string.
 *
 * Layout verified by disassembling the serialize core itself (0x657a00):
 *     mov rbx, rdx              ; rdx = the output std::string
 *     mov r14, [rdx + 0x10]     ; length lives at +0x10
 *     mov rax, [rbx + 0x18]     ; capacity lives at +0x18
 * That is MSVC's std::string: { union{ char buf[16]; char* ptr; }, size_t size,
 * size_t capacity }, so short strings keep their bytes inside the object.
 */
function readStdString(header) {
  var size = 0;
  try {
    size = header.add(0x10).readU64().toNumber();
  } catch (e) {
    return null;
  }
  if (size <= 0 || size > MAX_BYTES) return null;
  try {
    if (size < 16) {
      return new Uint8Array(header.readByteArray(size)); // inline SSO buffer
    }
    var strPtr = header.readPointer();
    if (strPtr === null || strPtr.isNull()) return null;
    return new Uint8Array(strPtr.readByteArray(size));
  } catch (e) {
    return null;
  }
}

var weixin = Process.getModuleByName('Weixin.dll');
send('observer armed: Weixin.dll base=' + weixin.base);
send('api probe: Memory.readByteArray=' + typeof Memory.readByteArray +
     ' Memory.readU8=' + typeof Memory.readU8 +
     ' Memory.readUtf8String=' + typeof Memory.readUtf8String +
     ' ptr=' + typeof ptr +
     ' NativePointer.readByteArray=' + (function () {
       try { return typeof ptr(0).readByteArray; } catch (e) { return 'n/a'; }
     })());

var seenPairs = {};

// ---- 1. catalog every (core, vtable) pair crossing the serialize core ----------
try {
  Interceptor.attach(weixin.base.add(0x657a00), {
    onEnter: function (args) {
      var msg = args[0];
      var outHeader = args[1];
      var vt = null;
      try {
        vt = msg.readPointer();
      } catch (e) {}
      var rva = vt === null ? null : rvaOf(vt);
      var key = 'serialize|' + (rva === null ? 'null' : '0x' + rva.toString(16));
      if (seenPairs[key] === undefined) {
        seenPairs[key] = 1;
        append(VTABLE_LEDGER, {
          ts: Date.now(),
          iso: new Date().toISOString(),
          core: 'serialize_core',
          tid: this.threadId,
          vtable_rva: rva === null ? null : '0x' + rva.toString(16),
          obj: msg.toString(),
        });
      }
      if (rva === null || !rva.equals(ptr(SEND_MSG_REQUEST_NEW))) return;
      // this is a text send: capture the bytes right after the call returns
      var self = this;
      this._capture = function () {
        var bytes = readStdString(outHeader);
        if (bytes !== null) {
          append(BYTES_LEDGER, {
            ts: Date.now(),
            iso: new Date().toISOString(),
            tid: self.threadId,
            len: bytes.length,
            hex: toHex(bytes, MAX_BYTES),
            strings: printableRuns(bytes),
          });
          return;
        }
        // diagnostic: show what the output argument actually looks like
        var diag = { out: outHeader.toString(), dump: null, read_error: null };
        try {
          diag.dump = toHex(new Uint8Array(outHeader.readByteArray(0x40)), 0x40);
        } catch (e) {
          diag.read_error = String(e);
        }
        append(BYTES_LEDGER, {
          ts: Date.now(),
          iso: new Date().toISOString(),
          tid: self.threadId,
          bytes: null,
          note: 'output string unreadable',
          diag: diag,
        });
      };
    },
    onLeave: function () {
      if (this._capture) this._capture();
    },
  });
  send('installed serialize_core with byte capture');
} catch (e) {
  send('FAILED serialize_core: ' + e);
}

// ---- 2. low-noise liveness signal ---------------------------------------------
try {
  Interceptor.attach(weixin.base.add(0x2d5ca70), {
    onEnter: function () {
      var key = 'small-request-parser|' + this.threadId;
      if (seenPairs[key] === undefined) {
        seenPairs[key] = 1;
        append(VTABLE_LEDGER, {
          ts: Date.now(),
          iso: new Date().toISOString(),
          core: 'small_request_parser',
          tid: this.threadId,
        });
      }
    },
  });
  send('installed small_request_parser');
} catch (e) {
  send('FAILED small_request_parser: ' + e);
}

send('observer ready');
