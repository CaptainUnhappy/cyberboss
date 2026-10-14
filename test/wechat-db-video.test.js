#!/usr/bin/env node
/**
 * A video message must not claim "the body was never downloaded" once the body IS on
 * disk.
 *
 * The rule this pins down was measured on 2026-10-04 (柳毓琳 localId=77, a real
 * 35-second / 8.6 MB video): the row carries CDN co-ordinates and the video's own
 * `md5`, WeChat downloads the body only when the video is PLAYED, and fetching it
 * from the CDN by hand answers HTTP 400 for every parameter shape. That produced the
 * old behaviour - `resolve_video()` globbed `msg/video/<month>/*_thumb.jpg` and
 * nothing else, so it handed over the cover and told the operator the body was
 * missing. Correct then, wrong the moment somebody plays the video: the body lands in
 * the same folder and the reader kept saying it was not there.
 *
 * What is deliberately NOT assumed here: the NAME of a downloaded video. The other
 * account on this machine holds 20+ real mp4s named `<32hex>.mp4`, but no message row
 * has ever been matched to one, and the cover taught the opposite lesson (its stem is
 * neither `md5` nor `newmd5`). So the reader tries candidate names and the row's
 * `<length>` decides - which is what these tests assert.
 *
 * No WeChat and no database key are needed: the reader runs on a synthetic account
 * directory. The mp4 payload is not a real video on purpose - the reader must hand
 * over the bytes without decoding them, and a test that needs a codec would hide that.
 *
 * Run: node --test test/wechat-db-video.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const TALKER = "wxid_video_chat";
const VIDEO_LOCAL_TYPE = 43;

function pythonCommand() {
  for (const candidate of [process.env.CYBERBOSS_WECHAT_DB_PYTHON, "python", "python3"]) {
    if (!candidate) continue;
    const probe = spawnSync(candidate, ["-c", "import Crypto, zstandard"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return "";
}

const PYTHON = pythonCommand();

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wxdb-video-"));
  const account = path.join(root, "wxid_probe_account");
  fs.mkdirSync(account, { recursive: true });
  return { root, account, cache: path.join(root, "cache") };
}

/** `<account>/msg/video/<YYYY-MM>` - the one folder a video and its cover live in. */
function videoFolder(box, month = "2026-10") {
  const folder = path.join(box.account, "msg", "video", month);
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

/** A month folder as the reader names it, from the message's own `create_time`. */
function monthOf(epochSeconds) {
  const date = new Date(epochSeconds * 1000);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 7);
}

/** Bytes that stand in for a video: the reader must copy them, never decode them. */
function mp4(size) {
  const buffer = Buffer.alloc(size, 0);
  buffer.write("ftypisom", 4, "ascii");
  return buffer;
}

/** An 8x8 JPEG, the shape `_image_size` can measure (the cover path needs real pixels). */
const JPEG_8x8 = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a"
  + "HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAIAAgBAREA/8QAHwAAAQUBAQEB"
  + "AQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1Fh"
  + "ByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZ"
  + "WmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXG"
  + "x8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+v//Z",
  "base64",
);

/**
 * A video row in the shape the database stores it. The reader only needs the XML's
 * numbers (`length`, `playlength`, `md5`, `cdnthumb*`) and the row's `local_type`.
 */
function videoRow({ md5 = "d".repeat(32), length = 0, createTime = 1_791_300_000, localId = 77 } = {}) {
  const xml = [
    "<msg><videomsg",
    ` md5="${md5}"`,
    ` newmd5="1f0d0c0b-0a09-0807-0605-0403020100ff"`,
    ` length="${length}"`,
    ' playlength="35"',
    ' cdnvideourl="305f0201aabbccddeeff00112233445566"',
    ' aeskey="0123456789abcdef0123456789abcdef"',
    ` cdnthumblength="${JPEG_8x8.length}"`,
    ' cdnthumbwidth="8"',
    ' cdnthumbheight="8"',
    "/></msg>",
  ].join("");
  return { local_id: localId, local_type: VIDEO_LOCAL_TYPE, create_time: createTime, content: xml };
}

/**
 * A cover as WeChat writes it: same month folder, and its mtime is when the message
 * landed - which is what binds it to one row instead of another.
 */
function writeCover(box, { name, at, month = "2026-10" }) {
  const file = path.join(videoFolder(box, month), name);
  fs.writeFileSync(file, JPEG_8x8);
  fs.utimesSync(file, at, at);
  return file;
}

/** Run the reader's own `summarize_message` over a synthetic account and print JSON. */
function summarizeVideo(box, row) {
  const rowPath = path.join(box.root, `row-${row.local_id}.json`);
  fs.writeFileSync(rowPath, JSON.stringify(row), "utf8");
  const script = `
import importlib.util, json, sys
from pathlib import Path
root, account, cache, talker, row_path = sys.argv[1:6]
spec = importlib.util.spec_from_file_location("ir", str(Path(root) / "scripts" / "wechat-db-inbox-read.py"))
ir = importlib.util.module_from_spec(spec); spec.loader.exec_module(ir)
media = ir.MediaResolver(Path(account), Path(cache), aes_key="", xor_key=-1, ffmpeg="")
row = json.loads(Path(row_path).read_text(encoding="utf-8"))
out = ir.summarize_message(row, "wxid_probe_account", talker, media)
print(json.dumps({"text": out.get("text"), "kind": out.get("kind"),
                  "attachments": out.get("attachments"), "videoQuality": out.get("videoQuality"),
                  "videoSource": out.get("videoSource"), "videoFile": out.get("videoFile"),
                  "stats": media.stats}))
`;
  const result = spawnSync(PYTHON, [
    "-c", script, ROOT, box.account, box.cache, TALKER, rowPath,
  ], { encoding: "utf8", cwd: ROOT });
  if (result.status !== 0) {
    throw new Error(`reader run failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout.trim().split("\n").pop());
}

/**
 * Run SEVERAL rows through ONE snapshot, the way a poll does: same resolver, same
 * `start_snapshot_budget()`. Cover claiming only exists inside a snapshot, so a test
 * that ran the rows one-per-process could not see it.
 */
function summarizeSnapshot(box, rows) {
  const rowsPath = path.join(box.root, "rows.json");
  fs.writeFileSync(rowsPath, JSON.stringify(rows), "utf8");
  const script = `
import importlib.util, json, sys
from pathlib import Path
root, account, cache, talker, rows_path = sys.argv[1:6]
spec = importlib.util.spec_from_file_location("ir", str(Path(root) / "scripts" / "wechat-db-inbox-read.py"))
ir = importlib.util.module_from_spec(spec); spec.loader.exec_module(ir)
media = ir.MediaResolver(Path(account), Path(cache), aes_key="", xor_key=-1, ffmpeg="")
rows = json.loads(Path(rows_path).read_text(encoding="utf-8"))
out = []
media.start_snapshot_budget()
try:
    for index, row in enumerate(rows):
        message = ir.summarize_message(row, "wxid_probe_account", talker, media)
        out.append({"i": index, "text": message.get("text"), "videoQuality": message.get("videoQuality"),
                    "videoSource": message.get("videoSource"),
                    "attachments": [a.get("path") for a in message.get("attachments") or []]})
finally:
    media.end_snapshot_budget()
print(json.dumps({"rows": out, "stats": media.stats}))
`;
  const result = spawnSync(PYTHON, [
    "-c", script, ROOT, box.account, box.cache, TALKER, rowsPath,
  ], { encoding: "utf8", cwd: ROOT });
  if (result.status !== 0) {
    throw new Error(`reader run failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout.trim().split("\n").pop());
}

test("a played video is handed over as the video itself, not as its cover", { skip: !PYTHON }, () => {
  const box = sandbox();
  const md5 = "a1b2c3d4".repeat(4);
  const payload = mp4(64_000);
  fs.writeFileSync(path.join(videoFolder(box), `${md5}.mp4`), payload);
  writeCover(box, { name: `${md5}_thumb.jpg`, at: 1_791_300_000 }); // the cover is there too

  const out = summarizeVideo(box, videoRow({
    md5, length: payload.length, createTime: 1_791_300_000,
  }));

  assert.equal(out.videoQuality, "original");
  assert.equal(out.videoSource, `${md5}.mp4`);
  assert.equal(out.attachments.length, 1);
  assert.equal(out.attachments[0].kind, "video", "the body is a video, not a picture of one");
  assert.ok(out.attachments[0].path.endsWith(`${md5}.mp4`), out.attachments[0].path);
  assert.equal(fs.readFileSync(out.attachments[0].path).length, payload.length,
    "the bytes handed over must be the video");
  assert.doesNotMatch(out.text, /没有下载到本地/, "the body IS here - do not say it is not");
  assert.equal(out.stats.videos, 1);
});

test("a video nobody played still hands over its cover and says so", { skip: !PYTHON }, () => {
  const box = sandbox();
  const md5 = "b".repeat(32);
  const createTime = 1_791_300_000;
  // The cover, exactly as measured 2026-10-04: 10,312 B / 224x398 on the real machine,
  // 333 B / 8x8 here, matching the row's own `cdnthumblength` / `cdnthumbwidth` /
  // `cdnthumbheight`. No mp4 anywhere. Its mtime is the moment the message landed.
  writeCover(box, { name: "52bdfe950b85ea9b2b254a065fe4a474_thumb.jpg", at: createTime });

  const out = summarizeVideo(box, videoRow({ md5, length: 9_000_000, createTime }));

  assert.equal(out.videoQuality, "cover");
  assert.equal(out.attachments.length, 1);
  assert.equal(out.attachments[0].kind, "image", "a cover is a picture and must not be passed off as the video");
  assert.match(out.text, /没有下载到本地/);
  assert.match(out.text, /8\.6MB/, "the row's own size belongs in the message");
  assert.equal(out.stats.videoThumbs, 1);
  assert.equal(out.stats.videos, 0);
});

test("an mp4 whose size disagrees with the row is not handed over", { skip: !PYTHON }, () => {
  const box = sandbox();
  const md5 = "c".repeat(32);
  const createTime = 1_791_300_000;
  // Same name, wrong video: 4 KB off the row's own `<length>`.
  fs.writeFileSync(path.join(videoFolder(box), `${md5}.mp4`), mp4(4_000));
  writeCover(box, { name: `${md5}_thumb.jpg`, at: createTime });

  const out = summarizeVideo(box, videoRow({ md5, length: 8_000, createTime }));

  assert.equal(out.videoQuality, "cover", "a size mismatch falls back to the cover, it does not guess");
  assert.equal(out.attachments.length, 1);
  assert.equal(out.attachments[0].kind, "image");
  assert.match(out.attachments[0].path, /_thumb\.jpg$/, "the cover, not the wrong mp4");
});

test("the body is found when its name is upper-case md5", { skip: !PYTHON }, () => {
  const box = sandbox();
  const md5 = "de".repeat(16);
  const folder = videoFolder(box);
  const payload = mp4(2_048);
  // Hex case in a file name is not a contract, so the reader must not be case-blind.
  fs.writeFileSync(path.join(folder, `${md5.toUpperCase()}.mp4`), payload);

  const out = summarizeVideo(box, videoRow({ md5, length: payload.length, createTime: 1_791_300_000 }));

  assert.equal(out.videoQuality, "original");
  assert.equal(out.attachments.length, 1);
  assert.equal(out.attachments[0].kind, "video");
});

test("a video with neither body nor cover says what it looked for", { skip: !PYTHON }, () => {
  const box = sandbox();
  videoFolder(box); // the folder exists and is empty
  const out = summarizeVideo(box, videoRow({ md5: "e".repeat(32), length: 1_000, createTime: 1_791_300_000 }));

  assert.equal(out.videoQuality, "missing");
  assert.equal(out.attachments.length, 0);
  assert.match(out.text, /\[视频\]（本地文件未取到：/);
  assert.match(out.text, /played/, "the reason has to name the actual trigger: playback");
});

test("the body is looked for in the month the video was created in", { skip: !PYTHON }, () => {
  const box = sandbox();
  const createTime = 1_791_300_000; // 2026-10-09 +08:00
  const month = monthOf(createTime);
  assert.equal(month, "2026-10", "fixture month drifted - the assertion below would be vacuous");
  const md5 = "f".repeat(32);
  const payload = mp4(1_024);
  fs.writeFileSync(path.join(videoFolder(box, month), `${md5}.mp4`), payload);

  const out = summarizeVideo(box, videoRow({ md5, length: payload.length, createTime }));
  assert.equal(out.videoQuality, "original");
});

test("one cover file is never handed to two video rows", { skip: !PYTHON }, () => {
  // The real case (柳毓琳 localId=77 at 16:34 and localId=86 at 22:57): both rows declare
  // the same cover numbers, the account holds exactly ONE `_thumb.jpg`, and the old
  // reader handed that file to both - so one of the two messages showed the other
  // video's cover with no way to tell which. "No cover" is the honest answer instead.
  const box = sandbox();
  const first = 1_791_300_000;          // 2026-10-09, the row the cover belongs to
  const second = first + 6 * 3600;      // six hours later, a different video
  writeCover(box, { name: "52bdfe950b85ea9b2b254a065fe4a474_thumb.jpg", at: first });

  const out = summarizeSnapshot(box, [
    videoRow({ md5: "11".repeat(16), length: 9_000_000, createTime: first, localId: 77 }),
    videoRow({ md5: "22".repeat(16), length: 11_000_000, createTime: second, localId: 86 }),
  ]);

  const qualities = out.rows.map((row) => row.videoQuality);
  assert.deepEqual(qualities, ["cover", "missing"],
    "exactly one row may claim the single cover; the other must say it has none");
  assert.equal(out.rows[1].attachments.length, 0);
  assert.match(out.rows[1].text, /spoken for/, "the second row names the real reason");
  assert.equal(out.stats.videoThumbs, 1);
});

test("two videos with their own covers each get theirs, in one snapshot", { skip: !PYTHON }, () => {
  // The claim rule must not throw away covers that genuinely belong to different rows:
  // mtime is what binds a cover to its message, so each row takes the closer file.
  const box = sandbox();
  const first = 1_791_300_000;
  const second = first + 600; // ten minutes later
  writeCover(box, { name: "aa11".repeat(8) + "_thumb.jpg", at: first });
  writeCover(box, { name: "bb22".repeat(8) + "_thumb.jpg", at: second });

  const out = summarizeSnapshot(box, [
    videoRow({ md5: "11".repeat(16), length: 9_000_000, createTime: first, localId: 77 }),
    videoRow({ md5: "22".repeat(16), length: 11_000_000, createTime: second, localId: 86 }),
  ]);

  assert.deepEqual(out.rows.map((row) => row.videoQuality), ["cover", "cover"]);
  assert.notEqual(out.rows[0].videoSource, out.rows[1].videoSource,
    "the same file must not be reported as two different videos' covers");
  assert.match(out.rows[0].videoSource, /^aa11/);
  assert.match(out.rows[1].videoSource, /^bb22/);
});

test("a cover from another day is not borrowed", { skip: !PYTHON }, () => {
  const box = sandbox();
  const messageTime = 1_791_300_000;
  // Four hours away: same declared numbers, different message. Handing it over would
  // put an unrelated picture in the prompt and call it this video.
  writeCover(box, { name: "cc33".repeat(8) + "_thumb.jpg", at: messageTime - 4 * 3600 });

  const out = summarizeVideo(box, videoRow({ md5: "33".repeat(16), length: 9_000_000, createTime: messageTime }));

  assert.equal(out.videoQuality, "missing");
  assert.equal(out.attachments.length, 0);
});

test("a played video is found even though its file is not named after the row's md5", { skip: !PYTHON }, () => {
  // The real shape: the row says `b0254b22…`, and both its cover and (once played) its
  // video are named `52bdfe95…`. Measured on the other account 2026-10-10: 45 of its 50
  // mp4s sit next to a `*_thumb.jpg` with the SAME stem in the SAME folder. A reader that
  // only tried `<md5>.mp4` would hand over the cover and claim the body was missing.
  const box = sandbox();
  const rowMd5 = "b0254b229585ea90347303173fbcbef0";
  const fileStem = "52bdfe950b85ea9b2b254a065fe4a474";
  const createTime = 1_791_300_000;
  const payload = mp4(8_610_009);
  writeCover(box, { name: `${fileStem}_thumb.jpg`, at: createTime });
  fs.writeFileSync(path.join(videoFolder(box), `${fileStem}.mp4`), payload);

  const out = summarizeVideo(box, videoRow({ md5: rowMd5, length: payload.length, createTime }));

  assert.equal(out.videoQuality, "original");
  assert.equal(out.videoSource, `${fileStem}.mp4`);
  assert.equal(out.attachments.length, 1);
  assert.equal(out.attachments[0].kind, "video");
  assert.doesNotMatch(out.text, /没有下载到本地/);
});

test("a same-stem mp4 of the wrong size is refused like any other", { skip: !PYTHON }, () => {
  // The stem is evidence, not proof: the size check still has the last word.
  const box = sandbox();
  const fileStem = "52bdfe950b85ea9b2b254a065fe4a474";
  const createTime = 1_791_300_000;
  writeCover(box, { name: `${fileStem}_thumb.jpg`, at: createTime });
  fs.writeFileSync(path.join(videoFolder(box), `${fileStem}.mp4`), mp4(500_000));

  const out = summarizeVideo(box, videoRow({
    md5: "b0254b229585ea90347303173fbcbef0", length: 8_610_009, createTime,
  }));

  assert.equal(out.videoQuality, "cover");
  assert.equal(out.attachments.length, 1);
  assert.match(out.attachments[0].path, /_thumb\.jpg$/);
});
