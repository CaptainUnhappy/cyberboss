#!/usr/bin/env node
/**
 * A merged-forward card ("聊天记录") must reach the model as the record it IS, not as
 * WeChat's four-line preview.
 *
 * Why this exists (measured 2026-10-09, 柳毓琳 localId=191 in production): the operator
 * forwarded a card holding twenty pictures and asked "发生了什么 adhd"; the turn saw
 * only `[合并转发] 成品率啊的聊天记录` plus five `[图片]` lines, because the reader
 * emitted `<des>` - WeChat's own truncated preview - and never opened `<recorditem>`,
 * which held all twenty `<dataitem>` entries with sender, time and `fullmd5`. The
 * WeFlow reader this replaced had expanded them since 2026-08-07, so this is a gap the
 * channel migration left behind, not a new feature.
 *
 * Two facts the test pins down that reading the code cannot:
 *
 *   * a card's pictures belong to the conversation they were forwarded FROM, so the
 *     lookup has to widen past the receiving talker's own attach folder;
 *   * one card must stay ONE message: `MAX_PENDING_INBOUND_BATCH_ATTACHMENTS` in
 *     src/core/app.js splits anything holding more than ten attachments, and a split
 *     means two answers to one forwarded card.
 *
 * No WeChat and no database key are needed: the reader is exercised on a synthetic
 * account directory, and the `.dat` container is built by hand (V2 layout, pinned AES
 * key) exactly as `test/wechat-db-media-resolver.test.js` does.
 *
 * Run: node --test test/wechat-db-merged-forward.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
// 16 ASCII bytes: `decode_dat` uses the key string as raw AES-128 key material.
const AES_KEY = "cyberboss-probe1";
const RECEIVING_CHAT = "wxid_receiving_chat";
const FORWARDED_FROM = "wxid_forwarded_from";
const CARD_TYPE = 81604378673; // base type 49 (appmsg), app_type 19 (chat record)
const CREATE_TIME = 1_791_528_656; // 2026-10-09 09:10 +08:00, so months land in 2026-10

function pythonCommand() {
  for (const candidate of [process.env.CYBERBOSS_WECHAT_DB_PYTHON, "python", "python3"]) {
    if (!candidate) continue;
    const probe = spawnSync(candidate, ["-c", "import Crypto, zstandard"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return "";
}

const PYTHON = pythonCommand();

let crcTable = null;
function crc32(buffer) {
  if (!crcTable) {
    crcTable = [];
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A real PNG of `width`x`height`, uniform colour. */
function png(width, height, rgb = [10, 120, 200]) {
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 3);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 3] = rgb[0];
      raw[row + 2 + x * 3] = rgb[1];
      raw[row + 3 + x * 3] = rgb[2];
    }
  }
  const chunk = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0);
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * A V2 `.dat` holding `payload`.
 *
 * The AES section cannot be skipped: the reader treats "the AES header decrypted to
 * something that looks like an image" as its proof that the key is right, so a zero
 * `aes_size` is a corrupted file to it.
 */
function dat(payload) {
  const header = Buffer.from([0x07, 0x08, 0x56, 0x32, 0x08, 0x07]);
  const head = payload.subarray(0, 15);
  const cipher = crypto.createCipheriv("aes-128-ecb", Buffer.from(AES_KEY, "ascii"), null);
  cipher.setAutoPadding(true);
  const encrypted = Buffer.concat([cipher.update(head), cipher.final()]);
  const sizes = Buffer.alloc(8);
  sizes.writeUInt32LE(head.length, 0); // aes_size: the real plaintext length
  sizes.writeUInt32LE(0, 4);           // xor_size: no XOR tail
  return Buffer.concat([header, sizes, Buffer.alloc(1), encrypted, payload.subarray(15)]);
}

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wxdb-card-"));
  const account = path.join(root, "wxid_probe_account");
  fs.mkdirSync(account, { recursive: true });
  return { root, account, cache: path.join(root, "cache") };
}

/** `<account>/msg/attach/<md5(talker)>/<month>/Img` - the layout WeChat writes. */
function attachFolder(box, talker, month = "2026-10") {
  const folder = path.join(
    box.account, "msg", "attach",
    crypto.createHash("md5").update(talker).digest("hex"), month, "Img",
  );
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

/**
 * `<account>/msg/attach/<md5(talker)>/<month>/Rec/<recordId>/Img` - where WeChat writes
 * the pictures of a chat record that has been OPENED, named `0`, `1`, `2` … (no
 * extension) instead of after their md5. Measured 2026-10-09 on 柳毓琳 localId=191.
 */
function recordFolder(box, talker, recordId = "9ca92578c8b711e4", month = "2026-10") {
  const folder = path.join(
    box.account, "msg", "attach",
    crypto.createHash("md5").update(talker).digest("hex"), month, "Rec", recordId, "Img",
  );
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

const escapeXml = (value) => String(value)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;");

/**
 * A card row, in the shape the database stores it: `<recorditem>` holds the record as
 * ESCAPED markup inside the appmsg XML (`&lt;recordinfo&gt;…`), which is why reading
 * the child element's text is not the same thing as reading the record.
 */
function cardXml({ title = "测试群聊天记录", des = "预览摘要", items = [], recorditem = null } = {}) {
  const record = recorditem !== null ? recorditem : [
    "<recordinfo>",
    `<title>${escapeXml(title)}</title>`,
    `<desc>${escapeXml(des)}</desc>`,
    `<datalist count="${items.length}">`,
    ...items,
    "</datalist>",
    "</recordinfo>",
  ].join("");
  return [
    "<msg><appmsg>",
    `<title>${escapeXml(title)}</title>`,
    `<des>${escapeXml(des)}</des>`,
    "<type>19</type>",
    `<recorditem>${escapeXml(record)}</recorditem>`,
    "</appmsg></msg>",
  ].join("");
}

function textItem(sender, time, body) {
  return `<dataitem datatype="1"><sourcename>${escapeXml(sender)}</sourcename>`
    + `<sourcetime>${escapeXml(time)}</sourcetime>`
    + `<datadesc>${escapeXml(body)}</datadesc></dataitem>`;
}

function imageItem(sender, time, md5, datasize = 0) {
  return `<dataitem datatype="2" dataid="${md5}"><sourcename>${escapeXml(sender)}</sourcename>`
    + `<sourcetime>${escapeXml(time)}</sourcetime>`
    + `<fullmd5>${md5}</fullmd5>`
    + (datasize ? `<datasize>${datasize}</datasize>` : "")
    + "<datafmt>jpg</datafmt></dataitem>";
}

/** Run the reader's own `summarize_message` over a synthetic card and print JSON. */
function summarizeCard(box, xml, { talker = RECEIVING_CHAT, localId = 4242 } = {}) {
  const cardPath = path.join(box.root, `card-${localId}.xml`);
  fs.writeFileSync(cardPath, xml, "utf8");
  const script = `
import importlib.util, json, sys
from pathlib import Path
root, account, cache, talker, local_id, create_time, aes_key, card_path = sys.argv[1:9]
spec = importlib.util.spec_from_file_location("ir", str(Path(root) / "scripts" / "wechat-db-inbox-read.py"))
ir = importlib.util.module_from_spec(spec); spec.loader.exec_module(ir)
media = ir.MediaResolver(Path(account), Path(cache), aes_key=aes_key, xor_key=-1, ffmpeg="")
row = {"local_id": int(local_id), "local_type": 81604378673,
       "create_time": int(create_time), "content": Path(card_path).read_text(encoding="utf-8")}
out = ir.summarize_message(row, "wxid_probe_account", talker, media)
print(json.dumps({"text": out.get("text"), "kind": out.get("kind"), "title": out.get("title"),
                  "attachments": out.get("attachments"), "stats": media.stats}))
`;
  const result = spawnSync(PYTHON, [
    "-c", script, ROOT, box.account, box.cache, talker, String(localId),
    String(CREATE_TIME), AES_KEY, cardPath,
  ], { encoding: "utf8", cwd: ROOT });
  if (result.status !== 0) {
    throw new Error(`reader run failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout.trim().split("\n").pop());
}

test("a card is expanded into an ordered transcript, not a preview", { skip: !PYTHON }, () => {
  const box = sandbox();
  const xml = cardXml({
    title: "项目群聊天记录",
    des: "A: 第一条\nB: 第二条...",
    items: [
      textItem("A", "2026-08-07 10:00", "第一条"),
      // An unknown datatype must NOT be guessed into text: the reader has only ever
      // observed 1 (text) and 2 (image), and a wrong label inside a prompt is worse
      // than "[未知类型 9]".
      '<dataitem datatype="9"><sourcename>B</sourcename>'
        + '<sourcetime>2026-08-07 10:01</sourcetime>'
        + "<datatitle>方案</datatitle><datadesc>第二条</datadesc></dataitem>",
    ],
  });
  const out = summarizeCard(box, xml);
  const lines = out.text.split("\n");
  assert.equal(lines[0], "[合并转发] 项目群聊天记录");
  assert.equal(lines[1], "[2026-08-07 10:00] A: 第一条");
  assert.equal(lines[2], "[2026-08-07 10:01] B: [未知类型 9] 方案 — 第二条");
  assert.doesNotMatch(out.text, /预览摘要/, "the four-line preview must not be what was handed over");
  assert.equal(out.kind, "link", "the card's kind is unchanged - it is still an appmsg row");
});

test("a picture is found in the conversation the card was forwarded FROM", { skip: !PYTHON }, () => {
  const box = sandbox();
  const mine = "d".repeat(32);
  const abroad = "e".repeat(32);
  // `mine` sits in the receiving chat's own folder; `abroad` only exists under the
  // OTHER conversation - which is the normal case for a forwarded card, and the case
  // the single-folder lookup could never resolve.
  fs.writeFileSync(path.join(attachFolder(box, RECEIVING_CHAT), `${mine}.dat`), dat(png(640, 480)));
  fs.writeFileSync(path.join(attachFolder(box, "wxid_someone_else"), `${abroad}.dat`), dat(png(800, 600)));

  const xml = cardXml({ items: [imageItem("A", "2026-10-09 09:05", mine),
                               imageItem("A", "2026-10-09 09:05", abroad)] });
  const out = summarizeCard(box, xml);
  assert.equal(out.attachments.length, 2, JSON.stringify(out.attachments));
  for (const attachment of out.attachments) {
    assert.equal(attachment.kind, "image");
    assert.ok(fs.statSync(attachment.path).isFile(), `${attachment.path} must be readable`);
  }
  assert.deepEqual(
    out.attachments.map((item) => item.attachmentRef),
    ["direct-4242-1", "direct-4242-2"],
    "each picture needs its own ref or the second one overwrites the first",
  );
  assert.match(out.text, /A: \[图片\]\n/,
    "a picture that WAS found must not carry a missing-picture note");
  assert.doesNotMatch(out.text, /本机没有/);
});

test("one card never carries more than ten pictures", { skip: !PYTHON }, () => {
  const box = sandbox();
  const folder = attachFolder(box, FORWARDED_FROM);
  const md5s = Array.from({ length: 12 }, (_, index) => `${index}`.padStart(2, "0").repeat(16));
  for (const md5 of md5s) {
    // All twelve exist on disk: the cap must be the only reason any is left out.
    fs.writeFileSync(path.join(folder, `${md5}.dat`), dat(png(320, 240)));
  }
  const xml = cardXml({
    items: md5s.map((md5) => imageItem("A", "2026-10-09 09:05", md5)),
  });
  const out = summarizeCard(box, xml);
  assert.equal(out.attachments.length, 10,
    "more than ten attachments makes the inbound batcher split one card into two turns");
  const lines = out.text.split("\n");
  // lines[0] is the title, so the eleventh and twelfth items are 11 and 12.
  assert.match(lines[11], /\[图片\]（未随本条送出）$/);
  assert.match(lines[12], /\[图片\]（未随本条送出）$/);
});

/**
 * An OPENED card stores its pictures under the receiving chat's own folder, but NOT
 * named after their md5 and NOT in the ordinary `Img` folder:
 *
 *   <attach>/<md5(talker)>/<YYYY-MM>/Rec/<recordId>/Img/<index>     (no extension)
 *
 * Measured 2026-10-09 by opening 柳毓琳's real card with the CUA client: files `0`..`4`
 * appeared, 505365 / 461369 / 489367 / 136509 / 111584 bytes = the card's own `datasize`
 * + the 31-byte container header, and each decrypted to exactly `datasize` bytes of JPEG.
 * A reader that only knows the md5 name finds nothing at all here - which is what the
 * production answer ("本机没有这张图") was built on before this existed.
 */
test("an opened card's pictures are found by their record index, not by md5", { skip: !PYTHON }, () => {
  const box = sandbox();
  const folder = recordFolder(box, RECEIVING_CHAT);
  const declared = [];
  [png(700, 1200), png(640, 480)].forEach((payload, index) => {
    const bytes = dat(payload);
    fs.writeFileSync(path.join(folder, String(index)), bytes);
    declared.push(bytes.length - 31); // what the card's `<datasize>` says
  });
  const out = summarizeCard(box, cardXml({
    title: "成品率啊的聊天记录",
    items: [
      imageItem("A", "2026-10-09 09:05", "a".repeat(32), declared[0]),
      imageItem("A", "2026-10-09 09:05", "b".repeat(32), declared[1]),
    ],
  }));
  assert.equal(out.attachments.length, 2, JSON.stringify(out.attachments));
  for (const attachment of out.attachments) {
    const pixels = fs.statSync(attachment.path).size;
    assert.ok(pixels > 0, `${attachment.path} must be a real file`);
  }
  assert.doesNotMatch(out.text, /本机没有/,
    "a picture found in the record folder must not be reported as missing");
});

test("a record file whose size disagrees with the card is not handed over", { skip: !PYTHON }, () => {
  const box = sandbox();
  const folder = recordFolder(box, RECEIVING_CHAT);
  const bytes = dat(png(700, 1200));
  fs.writeFileSync(path.join(folder, "0"), bytes);
  // The card claims a picture 4 KB larger than the file named `0`: that file belongs to
  // another record/item, and handing it over would put a stranger's picture in the turn.
  const out = summarizeCard(box, cardXml({
    items: [imageItem("A", "2026-10-09 09:05", "c".repeat(32), (bytes.length - 31) + 4096)],
  }));
  assert.equal(out.attachments.length, 0, JSON.stringify(out.attachments));
  assert.match(out.text, /\[图片\]（本机没有）/);
});

test("an unparseable record falls back to the preview instead of losing the card", { skip: !PYTHON }, () => {
  const box = sandbox();
  const out = summarizeCard(box, cardXml({
    title: "群聊的聊天记录",
    des: "A: 摘要第一条\nB: 摘要第二条",
    recorditem: "this is not xml at all",
  }));
  assert.equal(out.text, "[合并转发] 群聊的聊天记录\nA: 摘要第一条\nB: 摘要第二条");
  assert.equal(out.attachments.length, 0);
});

test("a card WeChat truncated says how many entries it lost", { skip: !PYTHON }, () => {
  const box = sandbox();
  const record = [
    "<recordinfo><datalist count=\"5\">",
    '<dataitem datatype="1"><sourcename>A</sourcename><sourcetime>2026-10-09 09:05</sourcetime>'
      + "<datadesc>只有两条被写进卡片</datadesc></dataitem>",
    '<dataitem datatype="1"><sourcename>A</sourcename><sourcetime>2026-10-09 09:05</sourcetime>'
      + "<datadesc>这是第二条</datadesc></dataitem>",
    "</datalist></recordinfo>",
  ].join("");
  const out = summarizeCard(box, cardXml({ title: "被截断的记录", recorditem: record }));
  assert.match(out.text, /（转发共 5 条，微信只把 2 条写进了卡片）$/,
    "a silently short record is how a model concludes the conversation ended");
});

/**
 * The cap is not a taste: it is whatever `takeBoundedPendingInboundMessages` refuses to
 * put in one turn. Above its `maxAttachments` the batcher SPLITS the message, and a
 * split card means two answers to one forwarded message. Nothing exports that constant,
 * so the coupling is asserted against the source rather than left to a comment - moving
 * either number without the other turns this red.
 */
test("the card's picture cap equals the inbound batcher's attachment limit", () => {
  const app = fs.readFileSync(path.join(ROOT, "src", "core", "app.js"), "utf8");
  const batchCap = Number(/MAX_PENDING_INBOUND_BATCH_ATTACHMENTS\s*=\s*(\d+)/.exec(app)?.[1] || 0);
  const reader = fs.readFileSync(path.join(ROOT, "scripts", "wechat-db-inbox-read.py"), "utf8");
  const cardCap = Number(/MAX_MERGED_FORWARD_IMAGES\s*=\s*(\d+)/.exec(reader)?.[1] || 0);
  assert.ok(batchCap > 0, "the batcher's limit must be findable in src/core/app.js");
  assert.equal(cardCap, batchCap,
    "a card with more attachments than the batcher allows is split into two turns");
});
