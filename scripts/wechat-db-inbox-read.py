#!/usr/bin/env python3
"""Read a filtered snapshot of local WeChat 4.x conversations, without the DLL.

Why this exists
---------------
The WeFlow bridge is dead (its cloud licence server stopped answering), and the
`wx-cli` reader cannot load a key on Windows. What is left is the database
itself: WeChat 4.x stores standard SQLCipher 4 files, so `db_crypto` +
`db_reader` (vendored under `scripts/wechat_db_reader/`, MIT, from the
wx-assist fork) can decrypt and query them with nothing but pycryptodome and
zstandard.

This script emits the SAME JSON contract as `wechat-cli-inbox-read.py`, so the
existing inbox source can consume it unchanged, plus a few honest extras a real
database row provides and a screenshot cannot: the peer's wxid, the sender's
wxid, the server id, and a direction that is read rather than guessed.

Two modes
---------
one shot:  --chat <wxid|display name> --limit N     -> one snapshot on stdout
serve:     --serve                                  -> JSON-lines request/response
           request  {"id":1,"cmd":"snapshot","chat":"...","limit":50}
           response {"id":1,"ok":true,"snapshot":{...}}
           also:   {"cmd":"sessions"} / {"cmd":"ping"} / {"cmd":"stop"}
           serve 进程还会在 <cache_dir>/.reader-lock.json 里登记自己，并回收
           同一个父进程留下的旧 reader（见 scripts/wechat_reader_lock.py）

Serve mode exists because a fresh process re-decrypts every page it touches;
keeping one process alive keeps the plaintext snapshot cache warm, so a poll
costs milliseconds instead of a full decrypt.

Secrets never leave this process: the key is used here and never echoed back.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import re
import shutil
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

# Windows consoles default to a legacy code page, and one emoji in a display
# name (a real one: 「小窝👫」) then kills an otherwise healthy read with
# UnicodeEncodeError. Force UTF-8 on both streams before anything is printed.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

from wechat_db_reader.content_codec import decompress_content  # noqa: E402
from wechat_db_reader.db_reader import WeChatDbReader  # noqa: E402

try:  # 同目录的自有模块：缺失或损坏时只降级成"不登记"，不拖垮读库
    import wechat_reader_lock as reader_lock  # noqa: E402
except Exception:  # noqa: BLE001
    reader_lock = None

MAX_TEXT = 8000
MAX_TITLE = 500
MAX_URL = 2000

#: local_type -> kind, for the types Cyberboss actually renders.
KIND_BY_TYPE = {
    1: "text",
    3: "image",
    34: "voice",
    43: "video",
    47: "emoji",
    48: "unknown",
    49: "link",
    50: "call",
    10000: "system",
}

PLACEHOLDER = {
    "image": "[图片]",
    "voice": "[语音]",
    "video": "[视频]",
    "file": "[文件]",
    "emoji": "[表情]",
    "call": "[通话]",
    "link": "[链接]",
    "system": "",
    "unknown": "",
}

# `<dataitem datatype=…>` inside a merged-forward card's `<recorditem>`. Only the two
# values seen in this account's real cards are mapped (measured 2026-10-09: localId=170
# held one item with datatype 1, localId=191 held twenty with datatype 2). Everything
# else renders as "[未知类型 N]" on purpose - guessing what "datatype 4" means is how a
# wrong label ends up inside a prompt.
RECORD_ITEM_TEXT = 1
RECORD_ITEM_IMAGE = 2

# How many pictures ONE merged-forward card may hand over. Mirrors
# MAX_PENDING_INBOUND_BATCH_ATTACHMENTS in src/core/app.js: past that number the inbound
# batcher splits the message, and one forwarded card has to stay one turn (a split means
# two answers to one message).
MAX_MERGED_FORWARD_IMAGES = 10

# What a WeChat V2 `.dat` adds on top of the payload it carries: a 15-byte header
# (magic + aes_size + xor_size + flags) plus one padded AES block. Measured 2026-10-09 on
# five chat-record pictures written by opening a card: file size = `datasize` + 31, and
# `decode_dat` returned exactly `datasize` bytes for each. Used as a SIZE CHECK, never as
# a decode shortcut - a wrong `datasize` must fail the check, not corrupt a picture.
V2_CONTAINER_OVERHEAD_BYTES = 31

# How close a video file's size has to be to the `<length>` its row declares before the
# reader will hand it over (see `_pick_video_file`). The size is what actually decides,
# exactly as `datasize` does for a chat-record picture and `<totallen>` does for a file
# message: measured 2026-10-10, a played video's file was 8,610,009 B against a declared
# 8,610,009 - exact - so 64 bytes is slack for container bookkeeping, not for a
# different video.
VIDEO_SIZE_TOLERANCE_BYTES = 64

# How far a cover's mtime may sit from its video's `create_time` and still be handed
# over as THAT video's cover. The client writes the cover as the message lands (measured
# 2026-10-04: 5 seconds off), but the exact figure is not the point - the point is that
# two videos can share identical declared cover numbers while only one cover file exists
# (real case: 柳毓琳 localId=77 at 16:34 and localId=86 at 22:57, one 10,312 B cover on
# disk). Beyond this window the file is a different message's cover, and "no cover" is
# the honest answer - see `_pick_video_cover`.
VIDEO_COVER_WINDOW_SECONDS = 1800


def log(message: str) -> None:
    print(f"[wechat-db] {message}", file=sys.stderr, flush=True)


def clean(value: object, limit: int = MAX_TEXT, *, keep_newlines: bool = False) -> str:
    text = str(value if value is not None else "")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if not keep_newlines:
        text = " ".join(text.split())
    else:
        text = "\n".join(line.rstrip() for line in text.split("\n")).strip()
    if len(text) <= limit:
        return text
    return text[: max(0, limit - 3)] + "..."


def int_value(value: object, fallback: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


def base_type_of(local_type: int) -> int:
    return int_value(local_type) & 0xFFFFFFFF


def xml_root(content: str):
    text = str(content or "").strip()
    if not text:
        return None
    try:
        return ET.fromstring(text)
    except ET.ParseError:
        return None


def xml_text(node, path: str) -> str:
    if node is None:
        return ""
    return clean(node.findtext(path) or "", MAX_TEXT, keep_newlines=True)


def parse_app_message(content: str) -> dict:
    """Parse an appmsg payload (links, files, quotes, merged forwards)."""
    root = xml_root(content)
    appmsg = root.find(".//appmsg") if root is not None else None
    if appmsg is None:
        return {"app_type": 0, "title": "", "description": "", "url": "", "appmsg": None}
    return {
        "app_type": int_value(xml_text(appmsg, "type")),
        "title": clean(xml_text(appmsg, "title"), MAX_TITLE),
        "description": clean(xml_text(appmsg, "des"), MAX_TEXT, keep_newlines=True),
        "url": clean(xml_text(appmsg, "url"), MAX_URL),
        "appmsg": appmsg,
    }


def parse_refermsg(appmsg) -> list[dict]:
    """The quoted message inside a type-57 appmsg, in Cyberboss's shape."""
    if appmsg is None:
        return []
    ref = appmsg.find(".//refermsg")
    if ref is None:
        return []
    ref_type = int_value(xml_text(ref, "type"))
    ref_content = ref.findtext("content") or ""
    display_name = clean(xml_text(ref, "displayname"), MAX_TITLE)
    kind = KIND_BY_TYPE.get(base_type_of(ref_type), "unknown")
    text = ""
    title = ""
    url = ""
    if base_type_of(ref_type) == 1:
        text = clean(decompress_content(ref_content))
    elif base_type_of(ref_type) == 49:
        parsed = parse_app_message(ref_content)
        kind = "file" if int_value(parsed.get("app_type")) == 6 else "link"
        title = parsed.get("title") or display_name
        text = parsed.get("description") or parsed.get("title") or ""
        url = parsed.get("url") or ""
    elif kind in {"image", "voice", "video", "file"}:
        title = display_name or PLACEHOLDER.get(kind, "")
    else:
        text = clean(decompress_content(ref_content))
    return [{
        "kind": kind,
        "title": title,
        "text": clean(text),
        "url": url,
        "attachmentRefs": [],
    }]


def parse_record_items(recorditem: str) -> tuple:
    """A merged-forward card's `<recorditem>` -> (ordered items, declared count).

    The card's `<des>` is WeChat's own four-line preview; `<recorditem>` is the record
    itself. Measured 2026-10-09 on 柳毓琳 localId=191: `count="20"` and twenty
    `<dataitem>` children, each carrying `sourcename` / `sourcetime` / `fullmd5` /
    `datasize` - none of which reached the message before this existed.

    A record that cannot be parsed is not an error: the caller falls back to `<des>`.
    """
    text = recorditem or ""
    if not text.strip():
        return [], 0
    root = None
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        # Some clients double-escape the payload (`&amp;lt;recordinfo&amp;gt;`), which
        # XML decoding turns back into entities. One more decode is what fixes those.
        try:
            root = ET.fromstring(html.unescape(text))
        except ET.ParseError:
            return [], 0
    datalist = root.find(".//datalist")
    if datalist is None:
        datalist = root if root.tag == "datalist" else None
    if datalist is None:
        return [], 0
    items = []
    for node in datalist.findall("dataitem"):
        items.append({
            # The real cards carry this as an ATTRIBUTE (`<dataitem datatype="2">`);
            # reading the child element first is what produced 20 lines of
            # "[未知类型 0]" the first time this ran against localId=191.
            "datatype": int_value(node.get("datatype") or node.findtext("datatype")),
            "sender": clean(node.findtext("sourcename") or "", MAX_TITLE),
            "time": clean(node.findtext("sourcetime") or "", MAX_TITLE),
            "title": clean(node.findtext("datatitle") or "", MAX_TITLE),
            "desc": clean(node.findtext("datadesc") or "", MAX_TEXT, keep_newlines=True),
            # The picture's own id, and the only key this reader can look it up by:
            # the card's CDN coordinates are not fetchable (see `resolve_video`).
            "md5": clean(node.findtext("fullmd5") or "", 64).lower(),
            # How big the picture is. This is what binds a `Rec/<id>/Img/<index>` file
            # to its item when the card has been opened (see `resolve_card_image`).
            "size": int_value(node.findtext("datasize")),
        })
    return items, int_value(datalist.get("count"))


def summarize_record_items(items: list, local_id: int, media: "MediaResolver | None",
                           talker: str, create_time: int) -> tuple:
    """The card's items -> (lines, attachments, trailing notes, picture counts).

    The line shape is not invented here: it is what the retired WeFlow reader produced
    (`parseCombinedForward` in `src/integrations/weflow-inbox.js`) and what
    `<state>/weixin-instructions.md` promises - "展开为带发送人、时间和正文的有序记录".
    An item whose picture is not on disk says so in its own line, because "[图片]" alone
    is exactly the answer the operator rejected on 2026-10-02 - and the reasons WHY the
    pictures are missing are stated once at the end instead of twenty times.

    The fourth element is what the Node side needs to decide whether the card is worth
    OPENING in the client (`cardPictures` / `cardPicturesMissing`): a card whose pictures
    are all on disk must not cost a foreground click, and a card whose pictures are not
    there is exactly the case where WeChat has to be asked to render it.
    """
    lines = []
    attachments = []
    images = 0
    missing = 0
    # Where an opened card's pictures were written, resolved once per card rather than
    # once per picture: it is the same folder for all of them (or there is none).
    record_folders = media.card_record_folders(talker) if media is not None else []
    for position, item in enumerate(items):
        prefix = " ".join(filter(None, [
            f"[{item['time']}]" if item["time"] else "",
            f"{item['sender']}:" if item["sender"] else "",
        ]))
        if item["datatype"] == RECORD_ITEM_IMAGE:
            images += 1
            body = PLACEHOLDER["image"]
            if images > MAX_MERGED_FORWARD_IMAGES:
                body = f"{body}（未随本条送出）"
            elif media is None:
                pass
            else:
                # Two names to try, in order:
                #  1. the picture's own md5 - how ordinary received pictures are named;
                #  2. `<index>` inside the record folder - how WeChat names an OPENED
                #     card's pictures (measured 2026-10-09, see `card_record_folders`).
                # Both indices are tried, because it is not observable from one all-image
                # card whether WeChat counts every item or only the pictures; the
                # `datasize` check in `resolve_card_image` rejects a wrong hit instead of
                # handing over a neighbouring picture.
                path, reason = "", ""
                if item["md5"]:
                    path, reason = media.resolve_image(
                        item["md5"], talker, create_time, wait=False, search_all=True)
                if not path and record_folders:
                    path, reason = media.resolve_card_image(
                        record_folders, [position, images - 1], item["size"])
                if path:
                    attachments.append({
                        "kind": "image",
                        "path": path,
                        "fileName": os.path.basename(path),
                        "origin": "direct",
                        "attachmentRef": f"direct-{local_id}-{images}",
                    })
                elif "canvas" in reason:
                    # A file IS here and it is broken - a different, actionable fact
                    # from "the client never downloaded it", so it is said out loud.
                    body = f"{body}（本地文件有问题：{reason}）"
                    missing += 1
                else:
                    body = f"{body}（本机没有）"
                    missing += 1
        elif item["datatype"] == RECORD_ITEM_TEXT:
            body = " — ".join(filter(None, [item["title"], item["desc"]])) or "[空]"
        else:
            body = f"[未知类型 {item['datatype']}]"
            extra = " — ".join(filter(None, [item["title"], item["desc"]]))
            if extra:
                body = f"{body} {extra}"
        lines.append(" ".join(filter(None, [prefix, body])).strip())
    notes = []
    if missing:
        notes.append(
            "（合并转发里的图片，微信只在客户端打开这张卡片时才下载到本机；"
            "本机没有的那些这次给不了）")
    return lines, attachments, notes, images, missing


def strip_group_prefix(content: str) -> str:
    """Group rows are stored as `wxid:\\n文本`; the real sender is already known."""
    return re.sub(r"^[A-Za-z0-9_@.\-]+:\n?", "", content, count=1)


# ── images ──────────────────────────────────────────────────────────────
#
# WeChat 4.x keeps chat images as `<md5>.dat` under
# `msg/attach/<md5(talker)>/<YYYY-MM>/Img/`, encrypted with the same V2 scheme
# the cache files use:
#
#   [6B 07 08 'V2' 08 07] [4B aes_size LE] [4B xor_size LE] [1B pad]
#   [PKCS7-aligned AES-128-ECB block] [raw] [xor_size bytes XORed with uin & 0xFF]
#
# and the AES key is DERIVED, not scanned:
#
#   aes_key = md5(f"{uin}{wxid_base}")[:16]      uin from the filenames in
#   xor_key = uin & 0xFF                         %APPDATA%\Tencent\xwechat\net\kvcomm
#
# Verified on this machine 2026-10-03: a real message's `_t` file decrypts to a
# 1280x1355 JPEG. The full-size file can be a `wxgf` container (WeChat's HEVC
# wrapper) instead, which only ffmpeg can turn into a picture, so the suffixes
# are tried in order and the first one a model can actually read wins.

V2_MAGIC = b"\x07\x08V2\x08\x07"
V1_MAGIC = b"\x07\x08V1\x08\x07"
V1_AES_KEY = "cfcd208495d565ef"  # md5("0")[:16], the fixed V1 key

IMAGE_MAGIC = (
    (b"\xff\xd8\xff", ".jpg"),
    (b"\x89PNG\r\n\x1a\n", ".png"),
    (b"GIF8", ".gif"),
    (b"RIFF", ".webp"),
    (b"BM", ".bmp"),
    (b"wxgf", ".hevc"),
)

IMAGE_TAIL = {
    ".jpg": b"\xff\xd9",
    ".png": b"IEND\xaeB\x60\x82",
    ".gif": b"\x3b",
}


def _image_extension(header: bytes) -> str:
    for magic, extension in IMAGE_MAGIC:
        if header.startswith(magic):
            return extension
    return ""


def _infer_xor_key(tail: bytes, extension: str):
    """Recover the XOR byte from the file's own end marker."""
    marker = IMAGE_TAIL.get(extension)
    if not marker or len(tail) < len(marker):
        return None
    chunk = tail[-len(marker):]
    key = chunk[0] ^ marker[0]
    if all((chunk[index] ^ key) == marker[index] for index in range(len(marker))):
        return key
    return None


def _looks_complete(decoded: bytes, extension: str) -> bool:
    """Soft check: is the format's end marker somewhere in the last stretch?"""
    marker = IMAGE_TAIL.get(extension)
    if not marker:
        return True
    return marker in decoded[-64:]


def _image_size(data: bytes) -> tuple:
    """(width, height) for a PNG or JPEG, (0, 0) when it cannot be told."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if data[:3] == b"\xff\xd8\xff":
        index = 2
        while index < len(data) - 9:
            if data[index] == 0xFF and data[index + 1] in (0xC0, 0xC1, 0xC2, 0xC3):
                height = int.from_bytes(data[index + 5:index + 7], "big")
                width = int.from_bytes(data[index + 7:index + 9], "big")
                return width, height
            index += 1
    return 0, 0


def _is_blank_png(path: Path, min_bytes_per_pixel: float = 0.01) -> bool:
    """Is this PNG an (almost) uniform canvas?

    Measured 2026-10-03: a wxgf original decoded to a 1280x1356 PNG of 4526
    bytes - 0.0026 bytes per pixel, i.e. an empty frame. Real pictures of any
    content land far above 1%.
    """
    try:
        data = path.read_bytes()
        if data[:8] != b"\x89PNG\r\n\x1a\n":
            return False
        width = int.from_bytes(data[16:20], "big")
        height = int.from_bytes(data[20:24], "big")
        pixels = width * height
        if pixels <= 0:
            return False
        return (len(data) / pixels) < min_bytes_per_pixel
    except OSError:
        return False


def derive_image_keys(account_name: str) -> list:
    """Candidate (aes_key, xor_key) pairs for this account."""
    wxid_base = account_name.rsplit("_", 1)[0] if account_name.count("_") > 1 else account_name
    uins = []
    # 多账号时 kvcomm 里只有部分账号的 uin，缺失的账号用环境变量补：
    #   CYBERBOSS_WECHAT_IMAGE_UINS=246794235,3472089850
    for extra in (os.environ.get("CYBERBOSS_WECHAT_IMAGE_UINS") or "").split(","):
        extra = extra.strip()
        if extra.isdigit():
            uins.append(int(extra))
    # Multi-instance WeChat keeps one network profile per client: net/kvcomm for the
    # first client, net_1/kvcomm and net_2/kvcomm for the others. Reading only the
    # first one meant the second account's uin never entered the candidate list, so
    # every picture received by that account failed with "no image key decrypted this
    # file" (measured 2026-11-30: Ally's uin 246794235 lived in net_1 while net/
    # only carried Azzy's 3472089850).
    kvcomm_root = Path(os.environ.get("APPDATA", "")) / "Tencent" / "xwechat"
    kvcomm_dirs = []
    if kvcomm_root.is_dir():
        for child in sorted(kvcomm_root.glob("net*")):
            candidate = child / "kvcomm"
            if candidate.is_dir():
                kvcomm_dirs.append(candidate)
    for kvcomm in kvcomm_dirs:
        for entry in kvcomm.iterdir():
            for pattern in (r"key_0_(\d{9,11})_", r"key_(\d{9,11})_\d+_", r"monitordata_(\d{9,11})_"):
                match = re.search(pattern, entry.name)
                if match:
                    uins.append(int(match.group(1)))
    return [
        (hashlib.md5(f"{uin}{wxid_base}".encode("utf-8")).hexdigest()[:16], uin & 0xFF)
        for uin in dict.fromkeys(uins)
    ]


def _folder_holds_md5(folder: Path, md5: str) -> bool:
    """Does this attach folder hold any variant of `md5`?

    A pure existence check: it decides WHICH folder to look in, never which file
    wins (`_pick_variant` still weighs pixels). `*/Img/` matches the months WeChat
    writes into, and the three suffixes are the original and its two previews.
    """
    if not folder.is_dir():
        return False
    for suffix in ("", "_b", "_h", "_t"):
        try:
            if next(folder.glob(f"*/Img/{md5}{suffix}.dat"), None) is not None:
                return True
        except OSError:
            return False
    return False


class MediaResolver:
    """Turn an image row's md5 into a file a model can actually look at."""

    def __init__(self, account_dir: Path, cache_dir: Path, aes_key: str = "", xor_key: int = -1,
                 ffmpeg: str = "", force_thumbnail_md5: str = ""):
        self.account_dir = Path(account_dir)
        self.cache_dir = Path(cache_dir) / "media"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.extra_key = (aes_key.strip(), xor_key) if aes_key.strip() else None
        self.ffmpeg = ffmpeg or os.environ.get("CYBERBOSS_WECHAT_DB_FFMPEG", "") or shutil.which("ffmpeg") or ""
        self._keys = None
        self._timing = os.environ.get("CYBERBOSS_WECHAT_DB_TIMING") == "1"
        # Test hook: report ONE picture as a preview even though its original is on
        # disk. The genuine state - a peer's picture whose original WeChat has not
        # downloaded yet - cannot be produced on this machine (only the peer's
        # device can), so a probe has to force the condition to exercise the
        # upgrade path end to end. Never set in production; the reader says so on
        # stderr when it is set.
        self.force_thumbnail_md5 = (force_thumbnail_md5 or "").strip().lower()
        if self.force_thumbnail_md5:
            log(f"FORCED thumbnail mode for {self.force_thumbnail_md5} (test hook, not production)")
        # How long to wait for an original that WeChat has not downloaded yet.
        # Measured 2026-10-03: WeChat writes `<md5>_t.dat` (the thumbnail) the
        # moment the message arrives and the original `<md5>.dat` **22 seconds
        # later** - the sender's upload, or this client's background download,
        # simply was not there yet. The reader used to deliver the 94x210
        # thumbnail in that window and the turn ran with it forever.
        try:
            self.image_wait_ms = int(os.environ.get("CYBERBOSS_WECHAT_DB_IMAGE_WAIT_MS", "8000"))
        except ValueError:
            self.image_wait_ms = 8000
        self._wait_budget_ms = 0
        self._in_snapshot = False
        self.stats = {"resolved": 0, "missing": 0, "keyFailures": 0, "ffmpeg": 0, "thumbnailOnly": 0,
                      "blankFrames": 0, "noSource": 0, "waitedMs": 0, "lastReason": "", "lastChosen": "",
                      "videoThumbs": 0, "videos": 0, "videoMissing": 0, "files": 0, "fileMissing": 0}
        # HD fetch requests already issued (key -> monotonic seconds), so a 2 s poll
        # cannot queue the same download thirty times.
        self._hd_requests = {}
        self._hd_request_ttl_s = 1800
        # Facts about what was chosen for one picture, so `summarize_message` can
        # report them on the MESSAGE. A single `last_quality` field on the resolver
        # was a bug waiting to happen: the moment a snapshot holds two pictures the
        # second one's quality is what the first one reports, and "which picture
        # did the operator actually get" is the one question this file exists to
        # answer (measured 2026-10-03: imageUpgraded counted improvements that were
        # really the neighbouring picture's).
        self.last_source = ""      # "4b4cad98..._h.dat" or "(cache)"
        self.resolution: dict = {}
        # HEVC payloads ffmpeg already rendered as an empty canvas, and the
        # pictures whose wait has been paid for. Both are per-process on purpose:
        # neither may become a second file on disk whose mtime can invalidate the
        # published answer (see `_convert_wxgf`).
        self._wxgf_blank: set = set()
        # `(md5, folder, newest source mtime) already waited for - see `resolve_image`.
        self._image_seen: set = set()
        # Cover files already handed to a video row in THIS snapshot. Two video rows can
        # declare identical cover numbers while only one cover exists on disk (real case:
        # 柳毓琳 localId=77 / localId=86), and handing the same file to both means one of
        # them is showing the other's cover. Reset per snapshot - see
        # `_pick_video_cover`.
        self._claimed_covers: set = set()
        # Path -> (width, height) for cover files, so two video rows examining the same
        # cover decode it once.
        self._cover_pixels_cache: dict = {}

    def start_snapshot_budget(self) -> None:
        """Reset the per-snapshot wait budget: a snapshot waits at most this long
        in total, however many pictures are in it."""
        self._wait_budget_ms = max(0, self.image_wait_ms)
        self._in_snapshot = True
        self._claimed_covers = set()

    def end_snapshot_budget(self) -> None:
        self._in_snapshot = False

    def keys(self):
        if self._keys is None:
            candidates = []
            if self.extra_key:
                candidates.append(self.extra_key)
            candidates.extend(derive_image_keys(self.account_dir.name))
            self._keys = candidates
        return self._keys

    def decode_dat(self, data: bytes):
        """Decrypt a `.dat` payload -> (bytes, extension), or (b"", "") when it cannot."""
        if data[:6] == V1_MAGIC:
            keys = [(V1_AES_KEY, -1)]
        elif data[:6] == V2_MAGIC:
            keys = self.keys()
        else:
            extension = _image_extension(data)
            return (data, extension) if extension else (b"", "")
        if not keys:
            return b"", ""

        aes_size = int.from_bytes(data[6:10], "little")
        xor_size = int.from_bytes(data[10:14], "little")
        # PKCS7 always pads, even a block-aligned payload, so the AES section is
        # aes_size rounded up plus one full block; `aes_size` itself is the real
        # plaintext length.
        aligned = aes_size + (16 - aes_size % 16 if aes_size % 16 else 16)
        aes_start = 15
        body_start = aes_start + aligned
        tail_start = len(data) - xor_size
        if aes_size <= 0 or xor_size < 0 or tail_start < body_start:
            return b"", ""

        ciphertext = data[aes_start:body_start]
        raw = data[body_start:tail_start]      # unencrypted middle section
        tail = data[tail_start:]               # XOR-encrypted end
        for aes_key, xor_key in keys:
            try:
                from Crypto.Cipher import AES

                plain = AES.new(aes_key.encode("ascii"), AES.MODE_ECB).decrypt(ciphertext)
            except Exception as error:  # noqa: BLE001
                log(f"image key {aes_key} unusable: {error}")
                continue
            plain = plain[:aes_size]
            extension = _image_extension(plain)
            if not extension:
                continue
            attempts = []
            if xor_key >= 0:
                attempts.append(xor_key)
            inferred = _infer_xor_key(tail, extension)
            if inferred is not None and inferred not in attempts:
                attempts.append(inferred)
            attempts.append(0x88)  # the long-standing default
            fallback = b""
            for key in attempts:
                decoded = plain + raw + bytes(byte ^ key for byte in tail)
                if not fallback:
                    fallback = decoded
                if _looks_complete(decoded, extension):
                    return decoded, extension
            # The AES header proves the key; WeChat sometimes ends a payload
            # without the format's final marker, so a missing one is not a
            # reason to throw away a picture that decodes fine.
            return fallback, extension
        return b"", ""

    def attach_folders(self, talker: str, md5: str) -> list:
        """Every attach folder this picture could be in, the talker's own first.

        One folder used to be enough, because a row's picture is always a picture of
        THAT conversation. A merged-forward card breaks that: the card arrives in one
        conversation, but the pictures inside it belong to the conversation they were
        forwarded FROM, and the client stores them under that other chat's folder -
        whose wxid this reader has no way to learn (the card carries display names).

        So the folder whose hash matches the talker stays the fast path (a hit there
        ends the search), and only a miss widens to every folder under `msg/attach`.
        Measured 2026-10-09 on the real card: nothing to find (the 20 pictures are
        nowhere on this machine), so this changes no answer today - it is what makes
        the answer possible when the card comes from a chat this account already has.
        """
        root = self.account_dir / "msg" / "attach"
        primary = root / hashlib.md5(talker.encode("utf-8")).hexdigest()
        if not md5 or not root.is_dir():
            return [primary]
        if _folder_holds_md5(primary, md5):
            return [primary]
        try:
            others = [
                entry for entry in sorted(root.iterdir())
                if entry.is_dir() and entry != primary and _folder_holds_md5(entry, md5)
            ]
        except OSError as error:
            log(f"attach folder scan failed: {error}")
            others = []
        if others:
            return others
        return [primary]

    def resolve_image(self, md5: str, talker: str, create_time: int,
                      wait: bool = True, search_all: bool = False):
        """Locate, decrypt and cache one image -> (path, failure reason).

        Which variant wins is decided by PIXELS, not by file format. Both earlier
        rules were wrong in production:

          * "thumbnail first" (`_t`, ``, `_h`) handed the operator a 180x102 image
            for a 720x240 original;
          * "a directly readable image beats a container" handed them a **171x180**
            thumbnail for a picture whose `wxgf` original decodes (ffmpeg) to
            1280x1356 - the operator's exact complaint on 2026-10-03: "好像没有
            正常获取原始图片".

        So every variant is decoded (directly, or through ffmpeg when it is a
        `wxgf` container), blank frames are dropped, and the one with the largest
        area wins - with the original preferred on a tie. Thumbnails only win when
        nothing else exists, which is the case that made this necessary.

        What was chosen is recorded in `self.resolution` (quality / pixels / which
        variant), for the MESSAGE that asked - see the note in `__init__`.

        `search_all` widens the lookup from "the talker's own folder" to every attach
        folder - see `attach_folders`. `wait` gives up the per-picture wait for an
        original that has not landed; a merged-forward card's pictures are not still
        downloading, they are waiting for the client to open the card, so waiting
        there buys nothing and 20 of them would cost 20 waits.
        """
        self.resolution = {}
        if not md5 or len(md5) != 32:
            self.stats["missing"] += 1
            self.stats["lastReason"] = "the row carries no image id"
            return "", self.stats["lastReason"]
        folders = self.attach_folders(talker, md5) if search_all else [
            self.account_dir / "msg" / "attach" / hashlib.md5(talker.encode("utf-8")).hexdigest()
        ]
        folders = [folder for folder in folders if folder.is_dir()]
        if not folders:
            self.stats["missing"] += 1
            self.stats["lastReason"] = "no media folder for this chat"
            return "", self.stats["lastReason"]
        months = []
        if create_time:
            months.append(datetime.fromtimestamp(create_time).strftime("%Y-%m"))
        for folder in folders:
            months.extend(
                entry.name for entry in folder.iterdir() if entry.is_dir() and entry.name not in months)

        # A previously chosen winner is reused as long as it is newer than every
        # source file: a two-second poll must not re-decode (or re-run ffmpeg on)
        # the same picture forever.
        cached = self._cached_winner(md5, folders, months)
        if cached is not None:
            quality, source, published, width, height = cached
            self.stats["resolved"] += 1
            self.stats["lastReason"] = ""
            self._prune_stale(md5, keep=quality)
            self._record(published, quality, source, width, height)
            return str(published), ""

        # The newest mtime among this picture's sources: the identity of "the
        # state of the disk" for the wait decision below.
        tried_mtime = max(
            (candidate.stat().st_mtime for candidate in self._variant_files(md5, folders, months).values()),
            default=0.0,
        )

        # Wait - within this snapshot's budget - for an original that has not
        # landed yet, instead of shipping the thumbnail the next poll would see.
        # Measured 2026-10-03 with a real send: the client writes `<md5>_t.dat`,
        # `<md5>_h.dat` and `<md5>.dat` within ~2 seconds, so this wait normally
        # costs nothing; it exists for the case where it does not.
        #
        # It is spent ONCE per picture per source state, not on every poll. The
        # alternative was measured: a picture whose original is a permanently
        # blank HEVC frame (4b4cad98 on this machine) had the reader wait the full
        # 8 seconds on every single poll - `slow poll costMs=8200`, forever, on a
        # warm cache. If nothing on disk has changed since the last look, waiting
        # again cannot produce a different answer.
        folder_key = (md5, "|".join(str(item) for item in folders), tried_mtime)
        waiting = wait and folder_key not in self._image_seen
        budget_ms = (self._wait_budget_ms if self._in_snapshot else max(0, self.image_wait_ms)) if waiting else 0
        deadline = time.monotonic() + (budget_ms / 1000.0)
        chosen = None
        tried = {}
        while True:
            chosen, tried = self._pick_variant(md5, folders, months)
            if chosen and (chosen["rank"] < 2 or time.monotonic() >= deadline):
                break
            if not chosen and time.monotonic() >= deadline:
                break
            spent = 500
            budget_ms = max(0, budget_ms - spent)
            if self._in_snapshot:
                self._wait_budget_ms = budget_ms
            self.stats["waitedMs"] += spent
            time.sleep(spent / 1000.0)
            deadline = min(deadline, time.monotonic() + (budget_ms / 1000.0))
        self._image_seen.add(folder_key)

        if not chosen:
            self.stats["missing"] += 1
            if tried.get("blank"):
                self.stats["blankFrames"] += 1
                self.stats["lastReason"] = (
                    "the only copy on disk is a HEVC stream that decodes to an empty canvas "
                    "(a cut-off upload); opening the conversation does not bring it back "
                    "- measured 2026-10-03"
                )
            elif tried.get("unreadable"):
                self.stats["noSource"] += 1
                self.stats["lastReason"] = (
                    f"{tried['unreadable']} is not an image format this reader can weigh"
                )
            else:
                self.stats["lastReason"] = self.stats["lastReason"] or "no readable image file on disk"
            self._record(None, "missing", "", 0, 0)
            return "", self.stats["lastReason"]

        # Publish under a suffix-free name so the next poll finds it without
        # re-deciding. A thumbnail is published with `_thumb` in the name, because
        # "we only have the thumbnail" has to survive the cache and reach the
        # message text (otherwise a low-resolution picture is passed off as the
        # picture, which is precisely what the operator complained about).
        published, quality = self._publish(md5, chosen)
        width, height = _image_size(chosen["decoded"])
        self._record(published, quality, chosen["source"], width, height)
        if self._timing:
            log(f"image {md5[:8]} chose {self.stats['lastChosen']}")
        return str(published), ""

    def _publish(self, key: str, chosen: dict) -> tuple:
        """Put the winning bytes where the app can read them -> (path, quality).

        Extracted from `resolve_image` so a merged-forward card's pictures go through
        exactly the same publication rules (a preview keeps `_thumb` in its name, and
        `force_thumbnail_md5` still reports a real original as a preview).
        """
        stem = f"{key}_thumb" if chosen["rank"] == 2 else key
        published = self.cache_dir / f"{stem}{chosen['suffix']}{chosen['extension']}"
        raw = chosen["decoded"]
        if not published.is_file() or published.stat().st_size != len(raw):
            published.write_bytes(raw)
        self.stats["resolved"] += 1
        self.stats["lastReason"] = ""
        quality = "original" if chosen["rank"] == 0 else ("thumbnail" if chosen["rank"] == 2 else "fallback")
        if self.force_thumbnail_md5 and key.lower() == self.force_thumbnail_md5:
            # Test hook: same file, reported as a preview so the Node side runs its
            # upgrade path (open the chat, wait, re-read) against a live client.
            quality = "thumbnail"
        if chosen["rank"] == 2:
            self.stats["thumbnailOnly"] += 1
        return published, quality

    def _prune_stale(self, md5: str, keep: str) -> None:
        """Drop the published copy of the variant that did NOT win.

        A cached decision must be the ONLY decision: while `4b4cad98…_thumb.jpg`
        (written when the picture looked like a preview) was still on disk next to
        `4b4cad98….png`, "which one is published?" depended on two timestamps
        instead of on the pixels, and the picture was reported as a preview again
        (visible in the field: `quality=original` and "本地文件未取到" in the same
        message). Removing the loser makes the answer deterministic.
        """
        losers = (md5,) if keep == "thumbnail" else (f"{md5}_thumb",)
        for stem in losers:
            for extension in (".png", ".jpg", ".gif", ".webp", ".bmp"):
                path = self.cache_dir / f"{stem}{extension}"
                if path.is_file():
                    try:
                        path.unlink()
                    except OSError:
                        pass

    def _record(self, path, quality: str, source: str, width: int, height: int) -> None:
        """One place that writes `self.resolution` - a second writer is how the
        cached branch lost its path and reported a picture it had just handed over
        as "no local file" (found 2026-10-03 by the image report)."""
        self.last_source = source
        self.resolution = {
            "path": str(path) if path else "",
            "quality": quality,
            "source": source,
            "width": width,
            "height": height,
        }
        size = f"{width}x{height}" if width and height else "unknown"
        self.stats["lastChosen"] = f"{source or '(none)'} {size} ({quality})"
        # An HD copy that landed AFTER the message was delivered: the app still
        # holds the old plain-name path, so refresh that file too. A re-read of
        # the message then sees the real picture instead of the 64x800 preview
        # (measured 2026-10-22: the bot kept answering with the tiny copy while
        # the HD sat next to it under a different name).
        try:
            if source.endswith("_h.dat") and path:
                stem = Path(source).name[: -len("_h.dat")]
                target = self.cache_dir / f"{stem}{Path(path).suffix}"
                if target.is_file() and target.stat().st_size != Path(path).stat().st_size:
                    target.write_bytes(Path(path).read_bytes())
        except OSError:
            pass

    def _pick_variant(self, md5: str, folders: list, months: list):
        """Best variant among the ones on disk right now -> (best, notes).

        `rank` is the suffix that won (0 = the original, 2 = the `_t` preview) and
        `source` names the file it came from, because "which file was this
        actually?" is the question that took a day to answer on 2026-10-03.

        Every month folder is weighed, not just the first one that has a file: a
        picture can be re-sent and land in a second month folder, and the older
        copy must not win by being found first.

        An undecodable original is the interesting case: when the sender's upload
        is cut off, `<md5>.dat` exists but holds a truncated HEVC stream whose
        first frame ffmpeg renders as an empty canvas. That is worse than the
        `_h` frame next to it, so a blank result must lose on pixels - otherwise
        a broken original would beat a perfectly good 1280x1355 image.
        """
        return self._pick_from_variants(self._variant_files(md5, folders, months), md5)

    def _pick_from_variants(self, variants: dict, key: str):
        """`_pick_variant` over an explicit `{suffix: path}` map.

        Split out because a merged-forward card's pictures are not named after their md5
        at all (see `resolve_card_image`), so the caller has to supply the files. `key` is
        only the cache stem, and it must be unique per picture.
        """
        candidates = []
        notes = {}
        for suffix, candidate in variants.items():
            decoded, extension = self._decode_variant(candidate, key, suffix)
            if not decoded:
                notes["blank" if extension == ".hevc" else "failed"] = candidate.name
                continue
            width, height = _image_size(decoded)
            area = width * height if width and height else 0
            if not area:
                # An image format `_image_size` cannot read (a HEIC, say). It
                # still beats nothing, but it must never outrank a real
                # picture, so it is not even a candidate.
                notes["unreadable"] = candidate.name
                continue
            candidates.append({
                "area": area,
                "rank": ("", "_b", "_h", "_t").index(suffix),
                "suffix": suffix,
                "extension": extension,
                "decoded": decoded,
                "source": candidate.name,
                "width": width,
                "height": height,
            })
        if not candidates:
            return None, notes
        # Largest area wins; on a tie the original (`""`, then `_h`) is preferred,
        # which is what `rank` orders.
        candidates.sort(key=lambda item: (-item["area"], item["rank"]))
        return candidates[0], notes

    def card_record_folders(self, talker: str) -> list:
        """Where an OPENED chat-record card's pictures are written, newest month first.

        Not `.../<month>/Img/` - that is where an ordinary received picture lands, named
        after its md5. A chat record gets its own folder:
        `<attach>/<md5(talker)>/<YYYY-MM>/Rec/<recordId>/Img/<index>`, with NO extension.
        Measured 2026-10-09 on 柳毓琳 localId=191 by opening the card: files `0`..`4`,
        505365 / 461369 / 489367 / 136509 / 111584 bytes, i.e. the card's own `datasize`
        plus the 31-byte container header, and `decode_dat` returned exactly `datasize`
        bytes of JPEG each. Both surprises matter: these pictures are never named after
        their md5, and the folder belongs to the RECEIVING conversation - the card itself
        carries only display names, so there is nothing to derive a wxid from.
        """
        h = hashlib.md5(talker.encode("utf-8")).hexdigest()
        root = self.account_dir / "msg" / "attach" / h
        if not root.is_dir():
            return []
        folders = []
        try:
            months = sorted((entry for entry in root.iterdir() if entry.is_dir()),
                            key=lambda entry: entry.name, reverse=True)
        except OSError:
            return []
        for month in months:
            rec = month / "Rec"
            if not rec.is_dir():
                continue
            try:
                for entry in sorted(rec.iterdir()):
                    image_dir = entry / "Img"
                    if image_dir.is_dir():
                        folders.append(image_dir)
            except OSError:
                continue
        return folders

    def request_hd_download(self, msgid, md5="", create_time=0, max_age_s=7200):
        """Ask the injected bridge to make the client fetch this picture HD copy.

        WeChat keeps the sender compressed copy on disk (<md5>.dat) and downloads the
        HD variant (<md5>_h.dat) only when the message is opened. The bridge can start
        that download without any UI: outbox command type 27 with dl_type=3
        (measured 2026-10-22: 1,488,053 B landed where hdlength declared 1,488,022).

        Deduped per picture for 30 minutes, skipped when the outbox already holds a
        command (the text sender owns that file and must not be clobbered), and only
        for recent messages - old history is not worth a download.
        """
        if not msgid:
            return False
        key = str(md5 or msgid)
        now = time.monotonic()
        last = self._hd_requests.get(key)
        if last is not None and now - last < self._hd_request_ttl_s:
            return False
        if create_time:
            age = time.time() - create_time
            if age > max_age_s or age < -60:
                return False
        root = os.environ.get("CYBERBOSS_WECHAT_BRIDGE_ROOT") or str(
            Path(__file__).resolve().parent.parent / "tools" / "jqr" / "wx_hook_bridge")
        outbox = Path(root) / "bridge" / "outbox" / "next.txt"
        try:
            if outbox.exists() and outbox.stat().st_size > 0:
                return False
            outbox.parent.mkdir(parents=True, exist_ok=True)
            seq = str(int(time.time() * 1000))
            line = "\t".join([seq, "27", str(msgid), "3", "1", "1", "8000", "260"])
            temp = outbox.with_suffix(".tmp")
            temp.write_text(line, encoding="utf-8")
            os.replace(temp, outbox)
        except OSError:
            return False
        self._hd_requests[key] = now
        self.stats["hdRequested"] = self.stats.get("hdRequested", 0) + 1
        return True

    def resolve_card_image(self, folders: list, indices: list, declared_size: int = 0):
        """Picture of a merged-forward card -> (path, failure reason).

        `indices` are the file stems to try, in order: the item's 0-based position in the
        card's own `<datalist>`, and its 0-based position among the card's pictures. Which
        one WeChat uses is not observable from an all-image card, so both are tried and
        `declared_size` (that item's `datasize`) decides: the file must be that many bytes
        plus the container header, or it belongs to another record folder / another item and
        is not handed over.

        No waiting: these files appear when the OPERATOR opens the card, not on any
        schedule this reader can wait for.
        """
        self.resolution = {}
        if not folders:
            self.stats["missing"] += 1
            self.stats["lastReason"] = "no opened chat-record folder for this chat"
            return "", self.stats["lastReason"]
        for folder in folders:
            for index in indices:
                variants = {}
                for suffix in ("", "_t"):
                    candidate = folder / f"{index}{suffix}"
                    if candidate.is_file():
                        variants[suffix] = candidate
                if not variants:
                    continue
                if declared_size > 0 and not any(
                    abs(path.stat().st_size - (declared_size + V2_CONTAINER_OVERHEAD_BYTES)) <= 16
                    for path in variants.values()
                ):
                    continue
                key = f"rec-{folder.parent.name}-{index}"
                chosen, notes = self._pick_from_variants(variants, key)
                if not chosen:
                    self.stats["lastReason"] = (
                        f"the chat-record file for item {index} does not decode ({notes})")
                    continue
                published, quality = self._publish(key, chosen)
                width, height = _image_size(chosen["decoded"])
                self._record(published, quality, chosen["source"], width, height)
                return str(published), ""
        self.stats["missing"] += 1
        self.stats["lastReason"] = self.stats["lastReason"] or (
            "this card's pictures are not on disk (WeChat writes them when the card is opened)")
        return "", self.stats["lastReason"]

    # ── 视频：播过就有本体，没播过只有封面 ──────────────────────────

    def resolve_video(self, content: str, packed_hex: str, create_time: int):
        """A video row -> (path, quality, failure reason, source).

        `quality` is `original` (the video FILE is on disk), `cover` (only the
        thumbnail), or `missing` (neither). The name is aligned with `imageQuality`
        on purpose: "did the operator get the thing itself?" is one question, and it
        should not be spelled two ways.

        Measured 2026-10-04 (柳毓琳 localId=77, a real 35-second video):

          * the row's XML gives CDN co-ordinates (`cdnvideourl`, `aeskey`,
            `length=8610009`) and two ids, `md5` and `newmd5`;
          * the only file on disk then was
            `<account>/msg/video/<YYYY-MM>/<32hex>_thumb.jpg` - 10,312 B and 224x398,
            exactly what `cdnthumblength`/`cdnthumbwidth`/`cdnthumbheight` promise;
          * the 8.6 MB video itself was **nowhere** on the machine, and that is not a
            bug in this reader: WeChat downloads a received video when it is PLAYED,
            and it had never been played. Fetching it from the CDN does not work
            either - `novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=…`
            answers HTTP 400 for every parameter shape (same as images; one host even
            replies `file not exist`).

        That measurement produced "hand over the cover and say the body is not here".
        What it did NOT produce - and what this method now covers - is the state after
        somebody plays the video: the body lands in the same folder, and the reader
        used to keep handing over the cover and keep saying the body was missing. So
        the body is looked for FIRST, and the cover is the fallback.

        What the name turns out to be (measured 2026-10-10, after localId=77 was played
        on this machine): the body lands in the same folder **under the cover's stem** -
        `52bdfe95…mp4`, 8,610,009 B, next to `52bdfe95…_thumb.jpg`, with the row declaring
        `<length>` 8,610,009. That stem is neither the row's `md5` nor its `newmd5` nor the
        UUID in `cdnvideourl`, which is why the cover is the thing to name the file after -
        see `_pick_video_file`, which still takes candidate names and lets `declared_size`
        decide. The cover path below is unchanged.
        """
        want_size = int((re.search(r'cdnthumblength="(\d+)"', content) or [0, "0"])[1] or 0)
        want_width = int((re.search(r'cdnthumbwidth="(\d+)"', content) or [0, "0"])[1] or 0)
        want_height = int((re.search(r'cdnthumbheight="(\d+)"', content) or [0, "0"])[1] or 0)
        declared = int((re.search(r'length="(\d+)"', content) or [0, "0"])[1] or 0)
        root = self.account_dir / "msg" / "video"
        if not root.is_dir():
            self.stats["videoMissing"] += 1
            self.stats["lastReason"] = "no msg/video folder in this account"
            return "", "missing", self.stats["lastReason"], ""
        months = []
        if create_time:
            months.append(datetime.fromtimestamp(create_time).strftime("%Y-%m"))
        months.extend(entry.name for entry in root.iterdir() if entry.is_dir() and entry.name not in months)
        md5 = (re.search(r'md5="([0-9a-fA-F]{32})"', content) or [None, ""])[1]
        # Candidate names for the body, strongest first.
        #
        # `packed_info_data` is the winner, and it was measured rather than guessed
        # (2026-10-10): the row's own protobuf blob carries the file stem as plain ASCII
        # hex - localId=211 held `2255534b2079e0716a550bf59da0ccd5` and the client wrote
        # `2255534b2079e0716a550bf59da0ccd5.mp4` (1,304,047 B, exactly `<length>`) when
        # that video was played; localId=77 held `52bdfe95…` and the same holds. A row
        # whose cover was never written (the message arrived while the chat was not
        # rendered) has no cover to borrow a stem from, so this is the binding that
        # actually names the file.
        stems = []
        packed = str(packed_hex or "")
        if len(packed) % 2:
            packed = packed[:-1]
        # The stem is ASCII text inside the blob, and the blob arrives as hex - so the
        # TEXT has to be decoded first. Searching the hex string itself does not work:
        # ASCII '2' is the byte 0x32, so every character shows up as two hex digits and a
        # 32-char stem looks like 64 hex digits split every 16 characters (measured: a
        # naive regex over the hex returned three useless fragments and this lookup
        # silently found nothing).
        try:
            packed_text = bytes.fromhex(packed).decode("ascii", "ignore")
        except ValueError:
            packed_text = ""
        for run in re.findall(r"[0-9a-f]{32}", packed_text.lower()):
            if run not in stems:
                stems.append(run)
        for month in months:
            folder = root / month
            if not folder.is_dir():
                continue
            for path in folder.glob("*_thumb.jpg"):
                stem = path.name[: -len("_thumb.jpg")].lower()
                if stem not in stems:
                    stems.append(stem)
        body, rejected = self._pick_video_file(md5, months, declared, stems)
        if body is not None:
            published = self.cache_dir / f"{body.name}"
            if not published.is_file() or published.stat().st_size != body.stat().st_size:
                published.write_bytes(body.read_bytes())
            self.stats["videos"] += 1
            self.stats["lastReason"] = ""
            self.stats["lastChosen"] = f"{body.name} {body.stat().st_size}B (video body)"
            self.last_source = body.name
            self.resolution = {
                "path": str(published),
                "quality": "original",
                "source": body.name,
                "width": 0,
                "height": 0,
            }
            return str(published), "original", "", body.name
        # Which file is this row's cover? See `_pick_video_cover` for the rule and for
        # the duplicate rule that the real chat at 柳毓琳 forced (localId=77 and 86 are
        # ten minutes apart and there is exactly ONE cover file on disk).
        thumb, cover_reason = self._pick_video_cover(root, months, want_size, want_width,
                                                     want_height, create_time)
        if thumb is None:
            self.stats["videoMissing"] += 1
            self.stats["lastReason"] = cover_reason or rejected or "WeChat stored neither the video nor its cover"
            return "", "missing", self.stats["lastReason"], ""
        self._claimed_covers.add(thumb.name)
        stem = thumb.name[: -len("_thumb.jpg")]
        width, height = _image_size(thumb.read_bytes())
        published = self.cache_dir / f"{stem}_thumb.jpg"
        if not published.is_file() or published.stat().st_size != thumb.stat().st_size:
            published.write_bytes(thumb.read_bytes())
        self.stats["videoThumbs"] += 1
        self.stats["lastReason"] = ""
        self.stats["lastChosen"] = f"{thumb.name} {width}x{height} (video cover)"
        self.last_source = thumb.name
        self.resolution = {
            "path": str(published),
            "quality": "cover",
            "source": thumb.name,
            "width": width,
            "height": height,
        }
        return str(published), "cover", "", thumb.name

    def _pick_video_cover(self, root: Path, months: list, want_size: int, want_width: int,
                          want_height: int, create_time: int):
        """This row's cover -> (path, why-not).

        The three obvious keys do NOT work, and that was measured rather than assumed
        (2026-10-04, 柳毓琳 localId=77):
          * the file is `<md5>_thumb.jpg` or `<newmd5>_thumb.jpg`? No - the row says
            `b0254b22…` / `707de83a…` and the file is `52bdfe95…`;
          * the UUID inside `cdnvideourl` / `cdnthumburl`? No - that is `bcb732d9-…`,
            the same value in both, and not the file's stem either;
          * the row's `packed_info_data` md5? No.
        What IS true: the file sits in `msg/video/<YYYY-MM>/`, its size and pixels equal
        the row's own `cdnthumblength` / `cdnthumbwidth` / `cdnthumbheight` (10,312 B /
        224x398), and it is the closest in time to the row's `create_time`. So the binding
        is "same month, closest in time, confirmed by the row's own numbers".

        TWO rows can compete for ONE file, and on this machine they do: localId=77
        (16:34) and localId=86 (22:57) both declare 10,312 B / 224x398, and only one
        `*_thumb.jpg` exists for the whole account. Both used to be handed that same file
        - one of them was showing the other video's cover, and there is no way to tell
        which. Two rules fix that:

          * a cover more than `VIDEO_COVER_WINDOW_SECONDS` away from the row's
            `create_time` is not this row's cover at all;
          * within the window, a cover can be claimed by only ONE row per snapshot
            (`_claimed_covers`); the other row reports no cover instead of a borrowed one.

        The first row in the snapshot wins a contested cover, which is deterministic
        rather than correct - but "no cover" is a state the message explains, and a wrong
        cover is not.
        """
        candidates = []
        for month in months:
            folder = root / month
            if not folder.is_dir():
                continue
            for path in folder.glob("*_thumb.jpg"):
                if path.name in self._claimed_covers:
                    continue
                try:
                    stat = path.stat()
                except OSError:
                    continue
                if want_size and stat.st_size != want_size:
                    continue
                distance = abs(stat.st_mtime - create_time) if create_time else 0
                if create_time and distance > VIDEO_COVER_WINDOW_SECONDS:
                    continue
                width, height = self._cover_pixels(path)
                if want_width and want_height and (width, height) != (want_width, want_height):
                    continue
                candidates.append((distance, path))
        if not candidates:
            if self._claimed_covers:
                return None, "every cover on disk is already spoken for by another video in this snapshot"
            return None, ""
        candidates.sort(key=lambda item: (item[0], item[1].name))
        if len(candidates) > 1 and candidates[1][0] == candidates[0][0]:
            # Two covers equally close and both unclaimed: do not guess whose is whose.
            return None, "two thumbnails matched equally well"
        return candidates[0][1], ""

    def _cover_pixels(self, path: Path):
        """`_image_size(path)` with a per-process cache.

        A cover is examined once per video row that could claim it, and on this machine
        the same file is examined by two rows in one snapshot. The file cannot change
        while the reader runs, so re-decoding its header is pure cost.
        """
        key = str(path)
        cached = self._cover_pixels_cache.get(key)
        if cached is None:
            try:
                cached = _image_size(path.read_bytes())
            except OSError:
                cached = (0, 0)
            self._cover_pixels_cache[key] = cached
        return cached

    def _pick_video_file(self, md5: str, months: list, declared_size: int = 0, stems: list = None):
        """The video BODY on disk -> (path, why-not), or (None, why-not).

        WeChat downloads a received video when it is played and writes it into the same
        `<account>/msg/video/<YYYY-MM>/` folder as the cover. Names it uses, in the order
        this method tries them:

          1. `<md5>.mp4` / `<md5>_raw.mp4` - the row's own id. Kept as a cheap first try,
             though it has never been observed on this machine: the row says `b0254b22…`
             while the files next to it say `52bdfe95…` / `2255534b…`;
          2. `<packed_info_data-stem>.mp4` - **this is the binding**, measured 2026-10-10:
             the row's protobuf blob carries the stem as ASCII hex, and the client writes
             the body and the cover under exactly that stem (localId=211: blob says
             `2255534b…`, disk got `2255534b….mp4` at exactly `<length>` bytes; localId=77:
             blob says `52bdfe95…`, disk has both the `.mp4` and the `_thumb.jpg`);
          3. `<cover-stem>.mp4` for every cover still in the folder - a fallback that also
             holds on the machine's other account (45 of its 50 mp4s sit next to a
             same-stem cover in the same month folder, plus one `_raw` variant).

        Either way the row's `<length>` is what decides: a size that disagrees by more than
        `VIDEO_SIZE_TOLERANCE_BYTES` is not this row's video, same rule as `datasize` for a
        chat-record picture and `<totallen>` for a file message. An unfinished download
        (`*.part` / `*.tmp`) is never a candidate. A row with neither `md5` nor any cover
        stem gets nothing.

        Unlike a cover, a body may be handed to two rows: if two messages really carry the
        same video, the same file IS the right answer for both, and nothing is mislabeled
        by saying so.
        """
        if not md5 and not stems:
            return None, "the row carries no video md5 and no cover to name the file after"
        names = []
        if md5:
            stem = md5.lower()
            names.extend([f"{stem}.mp4", f"{stem}_raw.mp4"])
        for cover_stem in (stems or []):
            names.extend([f"{cover_stem}.mp4", f"{cover_stem}_raw.mp4"])
        tried = set()
        for month in months:
            folder = self.account_dir / "msg" / "video" / month
            if not folder.is_dir():
                continue
            for name in names:
                if name in tried:
                    continue
                tried.add(name)
                path = folder / name
                if not path.is_file():
                    continue
                try:
                    size = path.stat().st_size
                except OSError:
                    continue
                if size <= 0:
                    continue
                if declared_size and abs(size - declared_size) > VIDEO_SIZE_TOLERANCE_BYTES:
                    self.stats["lastReason"] = (
                        f"{name} is {size}B but the row declares {declared_size}B")
                    continue
                return path, ""
        return None, "this video's body is not on disk (WeChat writes it when the video is played)"

    # ── 文件消息：同名文件就在 msg/file/<YYYY-MM>/ ──────────────────

    def resolve_file(self, content: str, create_time: int):
        """An appmsg file row -> (path, failure reason).

        Measured 2026-10-04 by sending a real file (`file-attach-probe-<stamp>.txt`,
        57 B) into the self-chat and reading the row back:

          * the row's `<title>` IS the file's name on disk, and the file sits at
            `<account>/msg/file/<YYYY-MM>/<title>` - no hashing, no `.dat` container;
          * the row also carries `<md5>` and `<totallen>`, which make it possible to
            refuse a same-named file that is obviously not this one.

        Only the one file is opened, and the name is checked for path separators: a
        row's title comes from the peer's client, so it must never be able to point
        outside the media folder.
        """
        title = (re.search(r"<title>(.*?)</title>", content, re.S) or [None, ""])[1]
        title = title.strip().replace("\\", "/").split("/")[-1]
        if not title or title in {".", ".."}:
            return "", "the file row carries no usable name"
        want_length = int((re.search(r"<totallen>(\d+)</totallen>", content) or [0, "0"])[1] or 0)
        root = self.account_dir / "msg" / "file"
        if not root.is_dir():
            self.stats["fileMissing"] += 1
            return "", "no msg/file folder in this account"
        months = []
        if create_time:
            months.append(datetime.fromtimestamp(create_time).strftime("%Y-%m"))
        months.extend(entry.name for entry in root.iterdir() if entry.is_dir() and entry.name not in months)
        for month in months:
            candidate = root / month / title
            if not candidate.is_file():
                continue
            size = candidate.stat().st_size
            if want_length and size != want_length:
                # Same name, wrong size: not the file this row describes.
                self.stats["fileMissing"] += 1
                return "", f"a file named {title} exists but is {size}B, the row says {want_length}B"
            published = self.cache_dir / title
            if not published.is_file() or published.stat().st_size != size:
                published.write_bytes(candidate.read_bytes())
            self.stats["files"] += 1
            self.stats["lastChosen"] = f"{title} {size}B (file)"
            return str(published), ""
        self.stats["fileMissing"] += 1
        return "", f"{title} is not on disk yet (WeChat downloads it on demand)"

    def _variant_files(self, md5: str, folders: list, months: list) -> dict:
        """Every `<md5>*_?.dat` on disk right now, keyed by suffix ("" / "_b" / "_h" / "_t").

        `_b` is WeChat 4.x's "big" copy: measured 2026-12-02, a picture from Azzy
        had `_t` 108x180, `_b` 297x500, `_h` 681x1143 and a `.dat` that ffmpeg
        could not read at all. Ignoring `_b` would have thrown away a usable variant
        whenever it is the only readable full-size copy.
        """
        found = {}
        for suffix in ("", "_b", "_h", "_t"):
            for month in months:
                for folder in folders:
                    candidate = folder / month / "Img" / f"{md5}{suffix}.dat"
                    if candidate.is_file():
                        found[suffix] = candidate
                        break
                if suffix in found:
                    break
        return found

    def _cached_winner(self, md5: str, folders: list, months: list):
        """An earlier winner -> (quality, source, path, width, height), if current.

        "Current" is stricter than "newer than every source file": the source the
        answer came from must still exist. Comparing mtimes alone was wrong in a
        way that mattered on 2026-10-03 - the published copy is written into this
        cache, so once the client's own file went away the cache kept answering
        "original" from a picture whose source was gone, and the reader never got
        as far as noticing that only the preview was left. A picture that is no
        longer on disk must be re-decided, not remembered.
        """
        sources = self._variant_files(md5, folders, months)
        if not sources:
            return None
        newest_source = max(candidate.stat().st_mtime for candidate in sources.values())
        for stem in (md5, f"{md5}_thumb"):
            # What the name promises has to be there: an `md5.png` claims the
            # original, so `""`/`_h` must exist; an `md5_thumb.jpg` claims the
            # preview, which is `_t` alone.
            needed = ("_t",) if stem.endswith("_thumb") else ("", "_b", "_h")
            if not any(suffix in sources for suffix in needed):
                continue
            for extension in (".png", ".jpg", ".gif", ".webp", ".bmp"):
                published = self.cache_dir / f"{stem}{extension}"
                if published.is_file() and published.stat().st_mtime >= newest_source:
                    quality = "thumbnail" if stem.endswith("_thumb") else "original"
                    if self.force_thumbnail_md5 and md5.lower() == self.force_thumbnail_md5:
                        quality = "thumbnail"
                    # Measure what is actually on disk rather than trusting the
                    # name: the published file is the only thing the model sees.
                    try:
                        width, height = _image_size(published.read_bytes())
                    except OSError:
                        width, height = 0, 0
                    return quality, f"(cache) {published.name}", published, width, height
        return None

    def _decode_variant(self, candidate: Path, md5: str, suffix: str):
        """One `.dat` -> (image bytes, extension); containers go through ffmpeg."""
        for extension in (".png", ".jpg", ".gif", ".webp", ".bmp"):
            cached = self.cache_dir / f"{md5}{suffix}{extension}"
            if cached.is_file() and cached.stat().st_mtime >= candidate.stat().st_mtime:
                return cached.read_bytes(), extension
        try:
            data = candidate.read_bytes()
        except OSError as error:
            log(f"image {candidate.name} unreadable: {error}")
            return b"", ""
        decoded, extension = self.decode_dat(data)
        if not decoded:
            self.stats["keyFailures"] += 1
            self.stats["lastReason"] = "no image key decrypted this file"
            return b"", ""
        if extension != ".hevc":
            # `self.resolution` is deliberately NOT touched here: this is the
            # per-variant cache, not a decision about which variant won.
            (self.cache_dir / f"{md5}{suffix}{extension}").write_bytes(decoded)
            return decoded, extension
        # A wxgf (HEVC) container. Returning the payload together with the
        # `.hevc` marker is what lets the caller tell "this picture is a blank
        # frame, try the `_h` next to it" apart from "nothing decrypted at all".
        converted = self._convert_wxgf(decoded, md5, suffix)
        if not converted:
            return b"", ".hevc"
        self.stats["ffmpeg"] += 1
        return Path(converted).read_bytes(), ".png"

    def _convert_wxgf(self, payload: bytes, md5: str, suffix: str) -> str:
        """Decode a wxgf (HEVC) payload with ffmpeg.

        The payload is not a file ffmpeg recognises: it is a WeChat header plus a
        raw HEVC stream (the first NAL start code sits ~33 bytes in). Feeding the
        `.dat` itself to ffmpeg fails with "could not find codec parameters" -
        measured 2026-10-03.

        What this returns is cached on disk under a name no candidate list looks
        at (`<md5><suffix>.hevc[.png]`, never `<md5><suffix>.png`), and its
        freshness is decided by **comparing the payload**, not by timestamps.
        Both details were paid for: a marker file whose mtime was newer than the
        `.png` published from the `_h` variant invalidated the cached answer on
        every poll, and re-running ffmpeg on a permanently blank frame cost
        8 seconds of waiting per poll (measured `slow poll costMs=8200`).
        """
        if not self.ffmpeg:
            return ""
        source = self.cache_dir / f"{md5}{suffix}.hevc"
        try:
            if source.is_file() and source.read_bytes() == payload:
                out = self.cache_dir / f"{md5}{suffix}.hevc.png"
                # Same payload as last time: whatever ffmpeg said then still holds.
                return str(out) if out.is_file() else ""
        except OSError:
            pass
        body = payload
        for marker in (b"\x00\x00\x00\x01", b"\x00\x00\x01"):
            index = body.find(marker)
            if index > 0:
                body = body[index:]
                break
        out = self.cache_dir / f"{md5}{suffix}.hevc.png"
        try:
            result = subprocess.run(
                [self.ffmpeg, "-y", "-loglevel", "error", "-f", "hevc", "-i", "pipe:0",
                 "-frames:v", "1", str(out)],
                input=body,
                capture_output=True,
                timeout=60,
            )
            if result.returncode == 0 and out.is_file() and out.stat().st_size > 0:
                if _is_blank_png(out):
                    # A HEVC stream whose first frame is an empty canvas: worse
                    # than the thumbnail, so let the caller try the next suffix.
                    log(f"ffmpeg decoded {md5[:8]}{suffix} to a blank frame; trying another suffix")
                    out.unlink(missing_ok=True)
                    source.write_bytes(payload)
                    return ""
                source.write_bytes(payload)
                return str(out)
            log(f"ffmpeg could not decode {md5[:8]}{suffix}: "
                + result.stderr.decode("utf-8", "replace")[:160])
        except Exception as error:  # noqa: BLE001
            log(f"ffmpeg failed for {md5[:8]}{suffix}: {error}")
        return ""


def summarize_message(row: dict, my_wxid: str, talker: str, media: "MediaResolver | None" = None) -> dict:
    """One database row -> the snapshot message Cyberboss consumes."""
    local_id = int_value(row.get("local_id"))
    local_type = int_value(row.get("local_type"))
    create_time = int_value(row.get("create_time"))
    server_id = row.get("server_id")
    raw = decompress_content(str(row.get("content") or ""))
    base_type = base_type_of(local_type)
    kind = KIND_BY_TYPE.get(base_type, "unknown")
    text = ""
    title = ""
    url = ""
    quoted = []
    # A merged-forward card's picture census, filled in by the card branch below and read
    # by the returned message: `cardPicturesMissing > 0` is the Node side's signal that
    # OPENING the card in the client is what would bring those pictures down.
    card_pictures = 0
    card_pictures_missing = 0
    # Initialised here, not after the appmsg branches: a merged-forward card appends
    # its own items' pictures while those branches run.
    attachments = []

    if base_type == 1:
        text = clean(strip_group_prefix(raw), MAX_TEXT, keep_newlines=True)
    elif base_type == 49:
        parsed = parse_app_message(raw)
        app_type = int_value(parsed.get("app_type"))
        kind = "file" if app_type == 6 else "link"
        title = parsed.get("title") or ""
        url = parsed.get("url") or ""
        appmsg = parsed.get("appmsg")
        finder = appmsg.find(".//finderFeed") if appmsg is not None else None
        if finder is not None:
            # A WeChat Channels (视频号) share card. Its `<title>` is WeChat's own
            # downgrade notice ("当前版本不支持...") whenever the receiving client
            # cannot render the card - measured 2026-10-12 on two such cards in the
            # 美女 chat - while the real feed (author, caption, duration, media URL)
            # sits in `<finderFeed>`. The media URL is token-bearing and expires
            # (same probe: 206 on a fresh URL, 400 on a day-old one), so the URL is
            # handed to the model right away; downloading it in time is the model's
            # job, exactly like the douyin share links before it.
            nickname = clean(xml_text(finder, "nickname"), MAX_TITLE)
            description = clean(xml_text(finder, "desc"), MAX_TEXT, keep_newlines=True)
            duration = int_value(xml_text(finder, "mediaList/media/videoPlayDuration"))
            media_url = clean(xml_text(finder, "mediaList/media/url"), MAX_URL)
            duration_text = f"{duration // 60}:{duration % 60:02d}" if duration > 0 else ""
            headline = f"[视频号] {nickname}：{description}" if (nickname or description) else "[视频号]"
            if duration_text:
                headline = f"{headline}（{duration_text} 的视频）"
            if media_url:
                url = media_url
            text = "\n".join(filter(None, [headline, url])).strip()
        elif app_type == 57:
            quoted = parse_refermsg(appmsg)
            text = title or clean(parsed.get("description"))
        elif app_type == 19:
            # The card's `<des>` is a four-line preview; the record is in
            # `<recorditem>`. Expanding it is what `<state>/weixin-instructions.md`
            # already promises the model ("展开为带发送人、时间和正文的有序记录"), and
            # what the retired WeFlow reader did before the database channel replaced
            # it. A record that cannot be parsed falls back to the preview below.
            items, declared = parse_record_items(
                appmsg.findtext("recorditem") if appmsg is not None else "")
            card_lines, card_attachments, card_notes, card_pictures, card_pictures_missing = \
                summarize_record_items(items, local_id, media, talker, create_time)
            if card_lines:
                attachments.extend(card_attachments)
                body = list(card_lines)
                if declared > len(items):
                    body.append(
                        f"（转发共 {declared} 条，微信只把 {len(items)} 条写进了卡片）")
                body.extend(card_notes)
                text = "\n".join(filter(None, [
                    f"[合并转发] {title}" if title else "[合并转发]",
                    *body,
                ])).strip()
            else:
                text = "\n".join(filter(None, [
                    f"[合并转发] {title}" if title else "[合并转发]",
                    parsed.get("description") or "",
                ])).strip()
        elif kind == "file":
            text = "" if title else "[文件]"
        else:
            text = "\n".join(filter(None, [
                f"[链接] {title}" if title else "[链接]",
                url,
                parsed.get("description") or "",
            ])).strip()
    elif base_type == 10000:
        text = clean(raw, MAX_TEXT, keep_newlines=True)
    elif base_type in {3, 34, 43, 47, 50}:
        # The row names the kind. For an image we then try to put a real file on
        # disk, because "[图片]" is exactly the answer the operator complained
        # about: measured 2026-10-02, the bot told the user it "only got the two
        # characters 图片" while the picture sat decryptable on the same machine.
        text = PLACEHOLDER.get(kind, "")
    else:
        text = clean(raw, MAX_TEXT, keep_newlines=True) or PLACEHOLDER.get(kind, "")

    if kind == "image" and media is not None:
        packed_hex = str(row.get("packed_info_data") or "")
        packed = bytes.fromhex(packed_hex) if packed_hex else b""
        match = re.search(rb"[0-9a-fA-F]{32}", packed)
        md5 = match.group(0).decode("ascii").lower() if match else ""
        path, reason = media.resolve_image(md5, talker, create_time)
        # WeChat only downloads the HD copy when the message is opened; ask the
        # bridge to start it so the next poll can hand over the real picture
        # instead of the sender compressed copy.
        try:
            hd_match = re.search(r'hdlength="([0-9]+)"', raw or "")
            hd_len = int(hd_match.group(1)) if hd_match else 0
            hd_source = str((media.resolution or {}).get("source") or "")
            if hd_len > 0 and not hd_source.endswith("_h.dat"):
                media.request_hd_download(row.get("server_id"), md5, create_time=create_time)
        except Exception:
            pass
        # The facts belong to THIS picture: `media.resolution` is set by the call
        # above, so a snapshot holding several pictures cannot report one of them
        # under another's quality.
        facts = dict(media.resolution or {})
        quality = str(facts.get("quality") or ("missing" if not path else "fallback"))
        if path:
            attachments.append({
                "kind": "image",
                "path": path,
                "fileName": os.path.basename(path),
                "origin": "direct",
                "attachmentRef": f"direct-{local_id}-1",
            })
            width = int(facts.get("width") or 0)
            height = int(facts.get("height") or 0)
            if quality == "thumbnail":
                # Say it out loud: a 94x210 thumbnail passed off as "the picture"
                # made the operator ask why the bot could not read the original
                # (measured 2026-10-03). WeChat had simply not downloaded it yet.
                text = f"{PLACEHOLDER.get(kind, '[图片]')}（微信只下载了缩略图 {width}x{height}，原图尚未到达）"
            else:
                text = ""
        else:
            # Say WHY, in the message itself: an operator who sees only "[图片]"
            # cannot tell "the peer sent nothing" from "we lost it".
            text = f"{PLACEHOLDER.get(kind, '[图片]')}（本地文件未取到：{reason}）"
    elif kind == "video" and media is not None:
        # WeChat downloads a video's body only when it is PLAYED, so there are three
        # genuinely different states and the message has to say which one it is in:
        # the body is here (hand it over), only the cover is here (hand that over and
        # say the body is not), or neither (say what was looked for).
        # Measured 2026-10-04: the row's `length` was 8.6 MB and nothing that size
        # existed on the machine; the cover did.
        path, quality, reason, source = media.resolve_video(
            raw, str(row.get("packed_info_data") or ""), create_time)
        length = (re.search(r'length="(\d+)"', raw) or [None, ""])[1]
        play = (re.search(r'playlength="(\d+)"', raw) or [None, ""])[1]
        megabytes = f"{int(length) / 1_048_576:.1f}MB" if str(length).isdigit() else "unknown size"
        seconds = f"{play}s" if str(play).isdigit() else "unknown length"
        if path and quality == "original":
            attachments.append({
                "kind": "video",
                "path": path,
                "fileName": os.path.basename(path),
                "origin": "direct",
                "attachmentRef": f"direct-{local_id}-1",
            })
            text = f"[视频]（{seconds} / {megabytes} 的视频本体，来自 {source}）"
            video_facts = {"videoQuality": "original", "videoSource": source,
                           "videoFile": os.path.basename(path)}
        elif path:
            attachments.append({
                "kind": "image",
                "path": path,
                "fileName": os.path.basename(path),
                "origin": "direct",
                "attachmentRef": f"direct-{local_id}-1",
            })
            width, height = media.resolution.get("width") or 0, media.resolution.get("height") or 0
            text = (
                f"[视频]（这是封面 {width}x{height}；{seconds} / {megabytes} 的视频本体没有下载到本地——"
                "微信只在播放时才下载收到的视频，CDN 也取不到（HTTP 400）；"
                "需要原片的话请对方用「文件」方式重发一次）"
            )
            video_facts = {"videoQuality": "cover", "videoSource": source, "videoFile": ""}
        else:
            text = f"[视频]（本地文件未取到：{reason}）"
            video_facts = {"videoQuality": "missing", "videoSource": "", "videoFile": ""}
    elif kind == "file" and media is not None:
        # A file keeps its own name under `msg/file/<YYYY-MM>/` (measured). Hand it
        # over as an attachment so the model can read it, and only fall back to a
        # placeholder with a reason when it is genuinely not on disk yet.
        path, reason = media.resolve_file(raw, create_time)
        if path:
            attachments.append({
                "kind": "file",
                "path": path,
                "fileName": os.path.basename(path),
                "origin": "direct",
                "attachmentRef": f"direct-{local_id}-1",
            })
            text = title or os.path.basename(path)
        else:
            text = f"{PLACEHOLDER.get(kind, '[文件]')}（本地文件未取到：{reason}）"

    sender = str(row.get("sender_username") or "")
    is_group = talker.endswith("@chatroom")
    outgoing = bool(my_wxid and sender == my_wxid)
    if not is_group and not outgoing:
        # A one-to-one row whose sender is not us is the peer by construction.
        outgoing = False

    stable = "|".join([
        talker,
        str(local_id),
        str(local_type),
        str(create_time),
        str(server_id or ""),
    ])
    return {
        "id": hashlib.sha256(stable.encode("utf-8")).hexdigest()[:32],
        "localId": local_id,
        "serverId": str(server_id or ""),
        "timestamp": create_time,
        "receivedAt": datetime.fromtimestamp(create_time).astimezone().isoformat()
        if create_time else datetime.now().astimezone().isoformat(),
        "direction": "outgoing" if outgoing else "incoming",
        "kind": kind,
        "title": title,
        "text": text,
        "url": url,
        "quotedContexts": quoted,
        "attachments": attachments,
        # `original` when the picture itself was decoded, `thumbnail` when only
        # WeChat's preview exists on disk, `fallback` when the `_h` frame (or a
        # decodable non-original variant) is what the model will see, `missing`
        # when nothing readable is on disk. The Node side uses this to decide
        # whether it is worth opening the chat once so the original lands, then
        # re-reading.
        "imageQuality": quality if kind == "image" else "",
        # WHICH file and HOW BIG, on the message: without these two the operator
        # sees a picture and cannot tell 171x180 from 1280x1356 (measured
        # 2026-10-03: "好像没有正常获取原始图片" took a day to answer).
        "imageSize": f"{int(facts.get('width') or 0)}x{int(facts.get('height') or 0)}"
        if kind == "image" and path else "",
        "imageSource": str(facts.get("source") or "") if kind == "image" else "",
        # The same question for a video, spelled with the same three words: `original`
        # when the video FILE is on disk, `cover` when only WeChat's thumbnail is,
        # `missing` when neither. Three states, not one sentence - the reader used to
        # report "the body is not here" even after somebody had played the video.
        "videoQuality": str(video_facts.get("videoQuality") or "") if kind == "video" else "",
        "videoSource": str(video_facts.get("videoSource") or "") if kind == "video" else "",
        "videoFile": str(video_facts.get("videoFile") or "") if kind == "video" else "",
        # A merged-forward card's pictures can only be asked for by OPENING the card in the
        # client, so the Node side needs to know how many are missing before it decides to
        # spend a foreground click - and it needs the card's title to recognise the bubble.
        # `kind` is "link" for a card (base type 49), so these two fields are the only
        # signal that separates it from an ordinary link card.
        "cardTitle": title if kind == "link" and card_pictures else "",
        "cardPictures": card_pictures,
        "cardPicturesMissing": card_pictures_missing,
        # Extra fields the CLI contract never had; a database row knows them.
        "talker": talker,
        "senderId": sender,
        "isGroup": is_group,
        "localType": local_type,
    }


class SnapshotReader:
    """One decrypted account, queried on demand. Safe to keep alive."""

    def __init__(self, account_dir: str, key: str, cache_dir: str = "", my_wxid: str = "",
                 image_key: str = "", image_xor_key: int = -1, ffmpeg: str = "",
                 chat_cache_sec: float = 600.0, force_thumbnail_md5: str = ""):
        self.account_dir = Path(account_dir)
        self.key = key
        self.cache_dir = cache_dir
        self._wxid = my_wxid
        self._reader: WeChatDbReader | None = None
        self._sessions: list[dict] = []
        self._sessions_at = 0.0
        self._failed = ""
        # Resolving a chat (wxid + display name) needs session.db AND contact.db,
        # and each of those is re-decrypted whenever WeChat touches it - which it
        # does on every message, because the unread badge and the row summary
        # change. Measured 2026-10-03: a poll that re-decrypted all three files
        # cost 3-5s, which is what made "处理中" arrive seconds late. A chat's
        # identity does not change between polls, so it is cached and the steady
        # state only touches the message shard.
        self._chat_cache: dict[str, tuple] = {}
        self._chat_cache_sec = chat_cache_sec
        self._timing = os.environ.get("CYBERBOSS_WECHAT_DB_TIMING") == "1"
        self.media = MediaResolver(
            self.account_dir,
            Path(cache_dir) if cache_dir else Path(tempfile_root()) / "cyberboss-wechat-db",
            aes_key=image_key,
            xor_key=image_xor_key,
            ffmpeg=ffmpeg,
            force_thumbnail_md5=force_thumbnail_md5,
        )

    # ── lifecycle ───────────────────────────────────────────────────

    def open(self) -> None:
        if self._reader is not None:
            return
        cache_dir = self.cache_dir or str(Path(tempfile_root()) / "cyberboss-wechat-db")
        self._reader = WeChatDbReader(self.account_dir, self.key, cache_dir=cache_dir)
        self._reader.set_my_wxid(self._my_wxid())
        log(f"opened {self.account_dir} (cache {cache_dir})")

    def _my_wxid(self) -> str:
        if self._wxid:
            return self._wxid
        name = self.account_dir.name
        # Account directories are `wxid_xxx_abcd`; the wxid is everything before
        # the per-install suffix. Same rule the WeChat 4.x tooling uses.
        self._wxid = name.rsplit("_", 1)[0] if name.count("_") > 1 else name
        return self._wxid

    def close(self) -> None:
        if self._reader is not None:
            try:
                self._reader.close()
            except Exception:  # noqa: BLE001
                pass
            self._reader = None

    def drop_private_snapshots(self) -> None:
        """退出前删掉本进程独占的明文快照副本（被强杀时留给按 pid 清理）。"""
        reader = self._reader
        if reader is None:
            return
        try:
            reader.drop_private_snapshots()
        except Exception:  # noqa: BLE001
            pass
        self._reader = None

    # ── queries ─────────────────────────────────────────────────────

    def sessions(self, *, max_age: float = 2.0) -> list[dict]:
        now = time.monotonic()
        if self._sessions and (now - self._sessions_at) < max_age:
            return self._sessions
        self.open()
        self._sessions = self._reader.get_sessions(limit=1000)
        self._sessions_at = now
        return self._sessions

    def resolve_chat(self, want: str) -> dict:
        """Accept a wxid or a display name and return `{username, display_name}`.

        The answer is cached for `chat_cache_sec`: it costs session.db and
        contact.db, both of which WeChat invalidates on every incoming message,
        and neither of which changes the identity of a conversation.
        """
        target = str(want or "").strip()
        if not target:
            raise ValueError("chat is required")
        cached = self._chat_cache.get(target)
        if cached and (time.monotonic() - cached[0]) < self._chat_cache_sec:
            return cached[1]
        sessions = self.sessions()
        found = None
        for row in sessions:
            if row.get("username") == target:
                found = row
                break
        if found is None:
            lowered = target.lower()
            for row in sessions:
                names = [
                    row.get("display_name"), row.get("displayName"),
                    row.get("nickname"), row.get("displayname"),
                ]
                if any(str(name or "").strip().lower() == lowered for name in names):
                    found = row
                    break
        if found is None:
            for row in sessions:
                # A "chat" the user typed as a display name that is also someone
                # else's last message: only accept it if nothing better matched.
                if str(row.get("summary") or "").strip() == target:
                    found = row
                    break
        if found is None:
            raise ValueError(f"chat not found in this account: {target}")
        resolved = {
            "username": str(found.get("username") or ""),
            "display_name": str(found.get("display_name") or found.get("displayName") or ""),
            "unread_count": int_value(found.get("unread_count")),
        }
        self._chat_cache[target] = (time.monotonic(), resolved)
        self._chat_cache[resolved["username"]] = (time.monotonic(), resolved)
        return resolved

    def snapshot(self, chat: str, limit: int) -> dict:
        started = time.monotonic()
        self.open()
        session = self.resolve_chat(chat)
        talker = str(session.get("username") or "")
        resolved_at = time.monotonic()
        rows = self._reader.get_messages(talker, limit=limit)
        read_at = time.monotonic()
        messages = [summarize_message(row, self._my_wxid(), talker, self.media) for row in rows]
        display = str(session.get("display_name") or "")
        if self._timing:
            log(f"snapshot {talker}: resolve={(resolved_at - started) * 1000:.0f}ms "
                + f"read={(read_at - resolved_at) * 1000:.0f}ms "
                + f"summarize={(time.monotonic() - read_at) * 1000:.0f}ms rows={len(rows)}")
        return {
            "chat": display or talker,
            "chatUsername": talker,
            "talker": talker,
            "displayName": display,
            "unread": int_value(session.get("unread_count")),
            "messages": messages,
            "failures": [],
        }

    def snapshots(self, chats: list[str], limit: int) -> dict:
        # One wait budget for the whole snapshot, not per picture: a poll that
        # finds ten images must not sit there for a minute.
        self.media.start_snapshot_budget()
        try:
            return self._snapshots(chats, limit)
        finally:
            self.media.end_snapshot_budget()

    def _snapshots(self, chats: list[str], limit: int) -> dict:
        out = []
        failures = []
        for chat in chats:
            try:
                out.append(self.snapshot(chat, limit))
            except Exception as error:  # noqa: BLE001
                failures.append(f"{chat}: {error}")
        return {"chats": out, "failures": failures}


def tempfile_root() -> str:
    base = os.environ.get("CYBERBOSS_STATE_DIR") or os.path.join(
        os.path.expanduser("~"), ".cyberboss"
    )
    return os.path.join(base, "wechat-db-cache")


def account_dirs(base_dir: str) -> list[Path]:
    """Every `wxid_xxx_abcd` directory under the given (or default) data root."""
    roots: list[Path] = []
    if base_dir:
        roots.append(Path(base_dir))
    else:
        home = Path(os.path.expanduser("~"))
        roots.extend([
            home / "Documents" / "xwechat_files",
            home / "Documents" / "WeChat Files",
            Path("D:/xwechat_files"),
        ])
    found: list[Path] = []
    for root in roots:
        if not root.is_dir():
            continue
        if (root / "db_storage" / "session" / "session.db").exists():
            found.append(root)
        for entry in sorted(root.iterdir()):
            if entry.is_dir() and entry.name.startswith("wxid_"):
                if (entry / "db_storage" / "session" / "session.db").exists():
                    found.append(entry)
    return found


def locate_account(base_dir: str, wxid: str, key: str = "") -> Path:
    """Find the account directory whose databases THIS key opens.

    A machine can hold several WeChat accounts (this one has two). Picking the
    first `wxid_*` directory therefore hands back an account the key does not
    belong to, and every read fails with a mismatch that looks like a bad key.
    So: honour an explicit wxid, otherwise let the key decide.
    """
    dirs = account_dirs(base_dir)
    if not dirs:
        raise FileNotFoundError(
            f"no WeChat account directory found under {base_dir or 'the default locations'}"
        )
    if wxid:
        for entry in dirs:
            if entry.name == wxid or entry.name.startswith(wxid):
                return entry
        raise FileNotFoundError(f"account {wxid} not found among {[d.name for d in dirs]}")
    if key:
        from wechat_db_reader import db_crypto  # local import: only needed here

        try:
            material = db_crypto.parse_key(key)
        except Exception as error:  # noqa: BLE001
            raise RuntimeError(f"CYBERBOSS_WECHAT_DB_KEY is not a usable key: {error}") from error
        for entry in dirs:
            session_db = entry / "db_storage" / "session" / "session.db"
            try:
                if db_crypto.verify_key(material, session_db):
                    return entry
            except Exception:  # noqa: BLE001
                continue
        raise RuntimeError(
            "CYBERBOSS_WECHAT_DB_KEY does not open any account on this machine "
            f"(tried {[d.name for d in dirs]}); re-extract the key from the running WeChat"
        )
    return dirs[0]


def build_reader(args) -> SnapshotReader:
    key = (args.key or os.environ.get("CYBERBOSS_WECHAT_DB_KEY") or "").strip()
    if not key:
        raise RuntimeError(
            "CYBERBOSS_WECHAT_DB_KEY is required (64 hex chars, extracted from a "
            "running WeChat; see docs/wechat-db-inbox.md)"
        )
    base_dir = (args.data_dir or os.environ.get("CYBERBOSS_WECHAT_DB_DIR")
                or os.environ.get("WECHAT_DATA_DIR") or "").strip()
    wxid = (args.wxid or os.environ.get("CYBERBOSS_WECHAT_DB_WXID")
            or os.environ.get("WXID") or "").strip()
    account_dir = args.account_dir or os.environ.get("CYBERBOSS_WECHAT_DB_ACCOUNT_DIR") or ""
    account = Path(account_dir) if account_dir else locate_account(base_dir, wxid, key)
    cache_dir = (args.cache_dir or os.environ.get("CYBERBOSS_WECHAT_DB_CACHE_DIR") or "").strip()
    # The image key is derived from the account's uin by default; an explicit key
    # wins so an operator can pin a value that a future WeChat release changes.
    image_key = (args.image_key or os.environ.get("CYBERBOSS_WECHAT_DB_IMAGE_KEY")
                 or os.environ.get("CYBERBOSS_WECHAT_CLI_IMAGE_AES_KEY") or "").strip()
    image_xor = args.image_xor_key
    if image_xor is None:
        raw_xor = os.environ.get("CYBERBOSS_WECHAT_DB_IMAGE_XOR_KEY") or os.environ.get("CYBERBOSS_WECHAT_CLI_IMAGE_XOR_KEY") or ""
        try:
            image_xor = int(str(raw_xor), 0) if str(raw_xor).strip() else -1
        except ValueError:
            image_xor = -1
    return SnapshotReader(
        str(account), key,
        cache_dir=cache_dir,
        my_wxid=args.self_wxid or "",
        image_key=image_key,
        image_xor_key=image_xor,
        ffmpeg=args.ffmpeg or "",
        force_thumbnail_md5=args.force_thumbnail_md5 or os.environ.get("CYBERBOSS_WECHAT_DB_FORCE_THUMBNAIL_MD5", ""),
    )


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--chat", default="")
    parser.add_argument("--chats", default="")
    parser.add_argument("--limit", type=int, default=50)
    parser.add_argument("--serve", action="store_true")
    parser.add_argument("--key", default="")
    parser.add_argument("--data-dir", default="")
    parser.add_argument("--wxid", default="")
    parser.add_argument("--account-dir", default="")
    parser.add_argument("--cache-dir", default="")
    parser.add_argument("--self-wxid", default="")
    parser.add_argument("--image-key", default="")
    parser.add_argument("--image-xor-key", type=int, default=None)
    parser.add_argument("--ffmpeg", default="")
    parser.add_argument("--force-thumbnail-md5", default="")
    return parser.parse_args(argv)


def reader_cache_dir(reader: SnapshotReader) -> Path:
    """读库进程与 MediaResolver 共用的那份明文快照目录。"""
    return Path(reader.cache_dir or (Path(tempfile_root()) / "cyberboss-wechat-db"))


def acquire_reader_lock(reader: SnapshotReader):
    """登记这个 --serve 进程，必要时先回收上一代 reader。

    只有常驻模式参与：一次性 --chat 调用是探针，不该写登记、更不该杀进程。
    任何异常都只降级成"没有登记"，读库照常服务。
    """
    if reader_lock is None:
        return None
    try:
        return reader_lock.acquire(
            reader_cache_dir(reader), script=Path(__file__).name, log=log,
        )
    except Exception as error:  # noqa: BLE001
        log(f"reader lock unavailable ({type(error).__name__}: {error}); carrying on without it")
        return None


def prune_dead_snapshots(cache_dir: Path) -> None:
    """删掉死进程留下的私有快照与半成品（``<name>.pid<PID>``、``<name>.<PID>.part``）。

    进程被强杀时不会清理自己：2026-10-14 的现场里 ``.part`` 堆了几十个（每个
    659 KB），私有副本还会让后来者以为"快照被占着"。判据是"写下它的那个进程还
    在不在，而且还有可能是个读库进程"——pid 会被复用，所以"pid 活着"不够：只有
    它现在仍然是个 python 解释器时才放过（否则就是死 reader 留下的、被复用了
    pid 的垃圾）。文件内容、时间戳都不必信。任何异常都只降级成"没清"，不拖垮
    读库。
    """
    if reader_lock is None:
        return
    try:
        table = reader_lock.snapshot_processes()
    except Exception:  # noqa: BLE001
        return
    if not table:
        return
    self_exe = Path(sys.executable or "python").name
    pattern = re.compile(r"\.(?:pid)?(\d+)(?:\.part)?$")
    for entry in cache_dir.iterdir():
        try:
            if not entry.is_file():
                continue
        except OSError:
            continue
        match = pattern.search(entry.name)
        if not match:
            continue
        try:
            pid = int(match.group(1))
        except ValueError:
            continue
        owner = table.get(pid)
        if owner is not None and reader_lock.is_our_python(owner, self_exe):
            continue
        try:
            entry.unlink()
            log(f"removed a dead process's snapshot file: {entry.name}")
        except OSError:
            pass


def serve(reader: SnapshotReader) -> int:
    """常驻服务的外壳：登记 → 跑请求循环 → 摘牌。

    启动时登记自己（``<cache_dir>/.reader-lock.json``）：同一个缓存目录上只应
    有一个服务进程，被留下的旧 reader 在这里被回收——否则双方都会在
    ``os.replace`` 上撞 WinError 5，然后各自冻在一份旧快照上，机器人读到的
    是一份不再更新的库（2026-10-13 生产故障的形状）。
    见 scripts/wechat_reader_lock.py。

    登记之外还清一次死进程留下的文件：被强杀的 reader 既不会摘牌也不会删自己
    的私有副本，堆在那里只会让下一个 reader 更难以判断"这份快照能不能换"。
    """
    lock = acquire_reader_lock(reader)
    try:
        prune_dead_snapshots(reader_cache_dir(reader))
        return serve_loop(reader, lock)
    finally:
        if lock is not None:
            lock.release()
        # 退出前删掉本进程独占的副本；共享名那份留给下一个 reader 用。
        reader.drop_private_snapshots()


def serve_loop(reader: SnapshotReader, lock=None) -> int:
    """JSON-lines loop; one request per line, one response per line."""
    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        try:
            request = json.loads(raw)
        except json.JSONDecodeError as error:
            print(json.dumps({"ok": False, "error": f"bad request json: {error}"}), flush=True)
            continue
        request_id = request.get("id")
        if lock is not None:
            lock.touch()  # 心跳：登记文件的 mtime 说明"这个 reader 还在服务"
        command = str(request.get("cmd") or "snapshot")
        try:
            if command == "ping":
                payload = {"ok": True, "pong": True, "pid": os.getpid()}
            elif command == "sessions":
                payload = {"ok": True, "sessions": [
                    {
                        "username": row.get("username"),
                        "displayName": row.get("display_name") or row.get("displayName"),
                        "unread": int_value(row.get("unread_count")),
                        "lastTimestamp": int_value(row.get("last_timestamp")),
                    }
                    for row in reader.sessions(max_age=0)
                ]}
            elif command == "stats":
                # What the reader did with every picture it touched. Without this
                # the only way to answer "did the bot get the ORIGINAL?" is to
                # read the disk by hand, which is how a thumbnail passed for an
                # original for a whole day (2026-10-03).
                payload = {"ok": True, "media": dict(reader.media.stats),
                           "imageWaitMs": reader.media.image_wait_ms}
            elif command == "snapshot":
                limit = max(1, min(500, int_value(request.get("limit"), 50)))
                payload = {"ok": True, "snapshot": reader.snapshot(str(request.get("chat") or ""), limit)}
            elif command == "snapshots":
                chats = request.get("chats") if isinstance(request.get("chats"), list) else []
                limit = max(1, min(500, int_value(request.get("limit"), 50)))
                payload = {"ok": True, **reader.snapshots([str(c) for c in chats], limit)}
            elif command == "stop":
                print(json.dumps({"id": request_id, "ok": True}), flush=True)
                return 0
            else:
                payload = {"ok": False, "error": f"unknown command: {command}"}
        except Exception as error:  # noqa: BLE001
            payload = {"ok": False, "error": f"{type(error).__name__}: {error}"}
        payload["id"] = request_id
        print(json.dumps(payload, ensure_ascii=False), flush=True)
    return 0


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    reader = build_reader(args)
    if args.serve:
        return serve(reader)
    chats = [item for item in (args.chats or args.chat).split(",") if item.strip()]
    if not chats:
        raise SystemExit("--chat or --chats is required (or use --serve)")
    limit = max(1, min(500, int_value(args.limit, 50)))
    if len(chats) == 1:
        snapshot = reader.snapshot(chats[0], limit)
        print(json.dumps(snapshot, ensure_ascii=False))
        return 0
    print(json.dumps(reader.snapshots(chats, limit), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except SystemExit:
        raise
    except Exception as error:  # noqa: BLE001
        print(f"{type(error).__name__}: {error}", file=sys.stderr, flush=True)
        raise SystemExit(1)
