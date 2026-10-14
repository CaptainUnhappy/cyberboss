# The database inbound channel (`wechat-db`)

Read a personal WeChat account's own conversations **from its database**, without
WeFlow, without a UIA bridge, and without looking at the screen.

- reader: `scripts/wechat-db-inbox-read.py` (pure Python; vendored crypto in
  `scripts/wechat_db_reader/`)
- transport: `src/integrations/wechat-db/worker.js` (one long-lived child, JSON
  lines over stdio)
- source: `src/integrations/wechat-db/inbox.js` (poll, dedup, baseline, hand to
  the app)
- sending is unchanged: replies still go out through the CUA writer
  (`wechat-cua`), so this channel only replaces the *reader*.

## Why it exists

| reader | sees | costs |
| --- | --- | --- |
| WeFlow bridge | full rows, ids, direction | dead: its licence server stopped answering (`wcdb_init -1000`) |
| CUA screenshots | conversation rows only: one line per chat, truncated, direction inferred from pixels | ~150ms per driver call, and a foreground click to open a chat (`--deep-read`) |
| **this channel** | every message row: sender wxid, server id, full body, real direction, unread counts, chats nobody opened | ~1.3s cold, 5-50ms warm; zero foreground |

The CUA reader is kept for the case where the key cannot be extracted; the two
must not run at once (every message would arrive twice under two different ids
and be answered twice), so enabling this one skips the CUA inbox with a log line
saying why.

## Configuration

```ini
CYBERBOSS_ENABLE_WECHAT_DB_INBOX=true
CYBERBOSS_WECHAT_DB_KEY=<64 hex chars>
CYBERBOSS_WECHAT_DB_DIR=D:\xwechat_files        # parent of the wxid_* folders
CYBERBOSS_WECHAT_DB_WXID=wxid_ty69l7hjiqt012   # optional; the key decides if unset
CYBERBOSS_WECHAT_DB_INBOX_CHATS=wxid_...,filehelper,wxid_...
CYBERBOSS_WECHAT_DB_POLL_MS=2000               # optional
CYBERBOSS_WECHAT_DB_HISTORY_LIMIT=50           # optional
CYBERBOSS_WECHAT_DB_PYTHON=python              # optional
```

| variable | meaning |
| --- | --- |
| `CYBERBOSS_WECHAT_DB_INBOX_CHATS` | which conversations to read. Display names or wxids. Falls back to `CYBERBOSS_WEFLOW_INBOX_CHATS`/`_CHAT`; **empty means nobody**, never "everybody" |
| `CYBERBOSS_WECHAT_DB_KEY` | the account's database key. Required: without it the channel logs an error and stays off |
| `CYBERBOSS_WECHAT_DB_DIR` | the folder holding `wxid_*` account directories (`WECHAT_DATA_DIR`/`WXID` are also honoured) |
| `CYBERBOSS_WECHAT_DB_ACCOUNT_DIR` | pin the exact `wxid_xxx_abcd` directory |
| `CYBERBOSS_WECHAT_DB_REPLAY_ON_START` | default false: the first poll only establishes a baseline. Set true to answer the newest `CYBERBOSS_WECHAT_DB_REPLAY_LIMIT` incoming messages (default 20) after a boot |
| `CYBERBOSS_WECHAT_DB_CACHE_DIR` | where decrypted snapshots are written (default `$CYBERBOSS_STATE_DIR/wechat-db-cache`) |

Running more than one Cyberboss against the same account? Give each a different
`CYBERBOSS_WECHAT_DB_CACHE_DIR`: two processes writing the same snapshot files on
Windows collide (`WinError 5`).

### Where the key comes from

The key is derived from key material that lives in the **running** WeChat
process's memory; it is not in any file, and it changes when the account is
re-logged-in. Two ways to get it:

1. `wx-assist` (the fork, run from source): onboarding step 1 extracts it and
   writes `WCDB_KEY` into its `.env`. Copy that value.
2. Any memory-scan tool with the same routine. Cyberboss itself does **not**
   scan memory.

When the key no longer opens the database the channel says so explicitly
(`KeyMismatchError: 密钥与数据库不匹配`) instead of going quiet - see
"Failure modes" below.

## Operating it

```sh
# one snapshot, exactly what the app would read (no sending, no turn)
python scripts/wechat-db-inbox-read.py --chat 柳毓琳 --limit 5

# the whole chain as the app builds it (config -> worker -> reader -> source)
node scripts/wechat-db-read-probe.js

# what the reader puts on disk for every picture in the watched chats
node scripts/wechat-db-image-report.js
```

Startup lines to look for:

```
[cyberboss] wechat-db inbox enabled chats=[...] pollMs=800 limit=50 replayOnStart=false
[cyberboss] wechat-db reader: [wechat-db] opened D:\xwechat_files\wxid_..._f2b4 (cache ...)
[cyberboss] wechat-db inbox stats polls=30 delivered=1 suppressed=2 deferred=0 errors=0 lastPollMs=37 ... imageOriginal=6 imageThumbnail=0
[cyberboss] cua inbox skipped: the wechat-db inbox reads the same conversations with more detail
```

`suppressed` counts outgoing rows this bot sent (they are in the CUA echo
ledger). An outgoing row the ledger does **not** know is the operator typing in
the same account: it is delivered as `self_manual` and answered.

### One serving reader per cache directory

The decrypted snapshots are a **single-writer** resource: on Windows a file that
another process holds open cannot be replaced, so two serving readers on one cache
directory both fail every `os.replace` with `WinError 5` and then **both keep
serving the copy already on disk**. Because a reader only re-decrypts on demand,
nothing notices: measured 2026-10-13, the snapshots froze at 00:48 while WeChat
kept writing to the source, `delivered` stayed flat, and no message was answered.
The `.part -> .db` rename is what fails - the cache directory itself is writable
(the `.part` file was written successfully).

The worker only knows the child it spawned; a reader that outlives its worker
generation (or a kill that did not take) is invisible to it. So a `--serve` reader
registers itself in `<cache_dir>/.reader-lock.json` and, at startup, decides what
to do about the previous holder (`scripts/wechat_reader_lock.py`):

| previous holder | what the newcomer does |
| --- | --- |
| no record / unreadable / pid gone / pid now belongs to another program | takes the record over, kills nothing |
| a live python whose parent is **this reader's own parent** (an earlier generation of the same worker), or whose parent is already gone | terminates it, then takes the record |
| a live reader with a **different live parent** (a probe, another checkout) | leaves it alone, logs `another live reader owns this cache dir` and shares the cache |
| reap disabled (`CYBERBOSS_WECHAT_DB_READER_REAP=0`) | takes the record over, kills nothing |

One-shot `--chat` runs (probes, timing scripts) never register and never kill.

What to look at when the channel goes quiet:

```sh
# 1. was the reader restarted, and who ended it? (worker lifecycle lines, stdout)
findstr /C:"wechat-db reader started" /C:"wechat-db reader exited" /C:"kill did not take" %USERPROFILE%\.cyberboss\cyberboss.service.*.out.log
# 2. who owns the cache right now?
type %USERPROFILE%\.cyberboss\wechat-db-cache\cyberboss-wechat-db\.reader-lock.json
# 3. freshness: the snapshots must be minutes old, not hours (compare with the source)
dir /tc %USERPROFILE%\.cyberboss\wechat-db-cache\cyberboss-wechat-db\*.db
```

## Image probes

| script | what it answers |
| --- | --- |
| `scripts/wechat-db-image-e2e.js [png] [chatLabel]` | the whole chain for ONE picture in one timeline: sends it through the clipboard, reads the row back, prints quality/pixels/source and the file, then finds the matching line in the production log. Positional arguments on purpose - Windows argument handling has eaten `--image <path>` twice in this repo |
| `scripts/wechat-db-image-report.js` | for every picture in the watched chats: quality, pixels, which variant won, plus the reader's own media counters |
| `scripts/wechat-db-timing-probe.py` | where a poll spends its time, per chat and per picture, twice in a row (so "the wait is paid on every poll" is visible instead of guessed) |
| `scripts/wechat-db-image-arrival-probe.js <png>` | sends a real picture through the clipboard and watches, per 2s, which `<md5>*_?.dat` files the client writes and when |
| `scripts/wechat-db-image-redownload-probe.js <talker> <md5> [--open]` | hides a picture's original and watches whether the client ever brings it back (it does not - see above); `--restore` puts the files back |
| `scripts/wechat-db-image-upgrade-poll-probe.js <talker> [localId] [--hide-original]` | the whole production poll with one picture reported as a preview: opens the chat through Cua, waits, re-reads, prints the envelope and the counters |

All of them are read-mostly: the only writes are to `tmp/`, and the two that
touch the account directory tell you how to undo it.

### Why the reader does not wait on every poll

The bounded wait for an original is spent **once per picture per disk state**, not
once per poll. Without that rule, a picture whose original is a permanently blank
HEVC frame - `4b4cad98…` on this machine - made every poll wait the full 8
seconds, forever, on a warm cache (measured: `slow poll costMs=8200`; the same
chat's next poll after the fix: **16ms**). If nothing on disk has changed since
the last look, waiting again cannot produce a different answer.

The same change retired a second trap: a blank-frame marker used to be written
into the cache and, being newer than the `.png` published from the `_h` variant,
it invalidated the cached answer on every poll. ffmpeg results are now cached under
a name no candidate list looks at (`<md5><suffix>.hevc[.png]`), and freshness is
decided by comparing the **payload bytes** rather than a timestamp - so a re-sent
picture is judged again and an unchanged one is never decoded twice. When a cached
decision is used, the losing published copy is deleted, so "original or preview?"
has exactly one answer on disk.

Measured on a warm cache, three passes per chat: 柳毓琳 15-32ms, 文件传输助手
63-93ms, Azzy 15-32ms (production `lastPollMs`: 120-133ms for all three chats and
their nine pictures).

## Images

Images are delivered as real files, not as `[图片]`. The chain, all measured on
this machine on 2026-10-03:

1. the row's `packed_info_data` carries the image md5 (and the body XML carries
   `aeskey`, `length`, `cdnthumburl`/`cdnbigimgurl` locators);
2. the file lives at `<account>/msg/attach/<md5(talker)>/<YYYY-MM>/Img/<md5><suffix>.dat`;
3. the `.dat` is WeChat's V2 container:
   `[07 08 'V2' 08 07][aes_size][xor_size][pad][AES-128-ECB][raw][XOR tail]`;
4. the AES key is **derived, not scanned**:
   `aes_key = md5(f"{uin}{wxid_base}")[:16]`, `xor_key = uin & 0xFF`, with `uin`
   read from the filenames in `%APPDATA%\Tencent\xwechat\net\kvcomm`;
5. the decoded file is written under `<cache>/media/` and handed to the app as an
   attachment, which persists it into `<state>/inbox/<date>/` and attaches it to
   the turn.

### The original is not always on disk yet

Two measurements, and they disagree - so both are written down rather than one
being called "the" behaviour:

- 2026-10-03, a peer's picture in this account: `<md5>_t.dat` (the preview) was
  stored on arrival and the full picture only appeared **22 seconds later**,
  exactly when the bot opened the chat to reply.
- 2026-10-03, a controlled send (`scripts/wechat-db-image-arrival-probe.js`, a
  real picture through the clipboard, filesystem polled every 2s): `.dat`,
  `_h.dat` and `_t.dat` all landed within **2 seconds** of the send, i.e. there
  was no preview-only window to observe at all.

What is certain either way: reading pixels cannot fetch what the client has not
downloaded. So three things happen, in this order:

1. the reader waits a bounded moment for the original
   (`CYBERBOSS_WECHAT_DB_IMAGE_WAIT_MS`, default 8s, one budget per snapshot, and
   only once per picture per disk state - see below);
2. the message is **delivered immediately** with whatever the reader has, preview
   included. Delivery is what sends the acknowledgement ("处理中"), and that must
   not wait for a picture;
3. a picture that was delivered as a preview goes on a watch list. Every poll
   re-reads it, and when the original lands the app is told
   (`onImageUpgraded`), which **swaps the attachment into the turn that has not
   started yet**. No second message, no second answer:

   ```
   [cyberboss] wechat-db inbox image chat=Azzy quality=thumbnail size=157x210 source=abc_t.dat
   [cyberboss] wechat-db image upgrade chat=Azzy improved=1 size=157x210->1280x1706 source=abc.dat
   [cyberboss] image upgrade swapped into the pending turn chat=Azzy size=1280x1706 file=…/inbox/2026-10-04/abc.png
   ```

   If the turn has already started, the same code says so instead of inventing a
   second turn (`image upgrade arrived too late to swap … waitedMs=10062`), and an
   entry that never improves is dropped after `imageUpgradeDeadlineMs` (90s) with
   a warning. Switch the whole path off with
   `CYBERBOSS_WECHAT_DB_IMAGE_UPGRADE=false`.

**The original has to be caught as it lands.** Opening the conversation is not a
re-download button: measured 2026-10-03, after moving a picture's `<md5>.dat` away
and opening the chat through Cua, the file did **not** come back within 2 minutes
(`scripts/wechat-db-image-redownload-probe.js`). So the upgrade can rescue a
picture the client is still fetching - which is the common case (a preview was
measured arriving **14 seconds** before its original) - and nothing can rescue one
the client no longer has.

Fetching the original straight from WeChat's CDN does **not** work: the locator in
the message body (`cdnthumburl`, the same on all three sizes here) answers
`HTTP 400` on `novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=…` for
every parameter shape, host and user agent tried, direct and through the proxy
(2026-10-03). The official iLink channel's `/download?encrypted_query_param=` path
in `src/adapters/channel/weixin/media-receive.js` is a different contract - and
that adapter now also accepts a **local file** (`path` / `absolutePath` / `file://`),
because the database reader decrypts the picture itself and hands over a path
rather than a URL. Before that branch existed, every picture from this channel was
dropped with `attachment did not include a supported download reference`, which is
how the bot could log `quality=original size=900x1400` and still show the model
nothing.

Suffix handling is the part that bites. `_t` is the **thumbnail** (measured
180x102 for a 720x240 original, and 171x180 for a picture whose original is
1280x1356), the bare name is often a `wxgf` container (WeChat's HEVC wrapper), and
a `_h` variant may or may not exist. Two rules were tried and both were wrong in
production:

| rule | what it did |
| --- | --- |
| thumbnail first (`_t`, ``, `_h`) | handed over a 180x102 image for a 720x240 original |
| "a directly readable image beats a container" | handed over a **171x180** thumbnail for a picture whose `wxgf` original decodes to 1280x1356 |

So selection is by **pixels, not by file format**: every variant is decoded
(directly, or through ffmpeg when it is a `wxgf` container), blank frames are
dropped, and the variant with the largest area wins - the original preferred on a
tie. `wxgf` payloads are decoded with ffmpeg (`-f hevc`, after cutting to the
first NAL start code). Thumbnails only win when nothing else exists, and the
published cache name then carries `_thumb` so the fact survives.

A blank `wxgf` frame is a real case, not a hypothetical: a sender's cut-off upload
leaves a `<md5>.dat` that decrypts fine and whose only frame is an empty canvas
(`4b4cad98…` on this machine, 42KB). Measuring that as "area 0" is what makes the
`_h` frame next to it win - otherwise a broken original would beat a perfectly
good 1280x1355 picture.

The published file under `<cache>/media/` is only reused while the variant it came
from still exists **and** is not newer than it. Both halves matter: comparing
timestamps alone let a published original outlive the file it came from, and the
reader then kept answering `original` for a picture whose original was gone
(2026-10-03).

Every decoded picture is also reported on the message itself - `imageQuality`
(`original` / `fallback` / `thumbnail` / `missing`), `imageSize` (`1280x1356`) and
`imageSource` (which `.dat` won) - and the inbox counts them:

```
[cyberboss] wechat-db inbox image chat=Azzy quality=original size=1280x1356 source=abc_h.dat
[cyberboss] wechat-db inbox stats polls=30 … imageUpgrades=1 imageUpgraded=1 imageOriginal=6 imageFallback=0 imageThumbnail=0 imageMissing=0
```

`quality=thumbnail` and `quality=missing` are logged at warn level on purpose:
those are the two cases where the model did not get the picture, and "did the bot
get the original?" has to be answerable from the log alone.

| setting | meaning |
| --- | --- |
| `CYBERBOSS_WECHAT_DB_IMAGE_KEY` | pin the AES key instead of deriving it (`CYBERBOSS_WECHAT_CLI_IMAGE_AES_KEY` is also honoured) |
| `CYBERBOSS_WECHAT_DB_IMAGE_XOR_KEY` | pin the XOR byte (`CYBERBOSS_WECHAT_CLI_IMAGE_XOR_KEY` is also honoured) |
| `CYBERBOSS_WECHAT_DB_IMAGE_WAIT_MS` | how long one snapshot waits for an original that has not landed (default 8000) |
| `CYBERBOSS_WECHAT_DB_FFMPEG` | ffmpeg path; default is whatever `ffmpeg` resolves to on `PATH` |
| `CYBERBOSS_WECHAT_DB_EXPAND_FETCH` | click expandable messages (a video with no body, a merged-forward card missing pictures) once **before** delivery, then re-read. On by default; `false` switches it off. Needs `CYBERBOSS_ENABLE_WECHAT_CUA=true` |
| `CYBERBOSS_WECHAT_DB_EXPAND_FETCH_WAIT_MS` | how long one expand attempt waits for the client to write the bytes before re-reading (default 5000); one attempt per chat per 60s cooldown |

## Videos

A received video has two lives, and the reader tells them apart.

The **cover** is written the moment the message lands:
`<account>/msg/video/<YYYY-MM>/<32hex>_thumb.jpg`. The **body** is downloaded by WeChat
when the video is PLAYED - not on arrival, and not by us: fetching it from the CDN by
hand answers `HTTP 400` for every parameter shape (measured 2026-10-04, same dead end as
images). So `resolve_video()` looks for the body first and falls back to the cover, and
the message says which one it is holding:
| what was found | attachment | text |
| --- | --- | --- |
| `<cover-stem>.mp4` (or its `_raw` variant) in the same month folder | `kind: "video"`, the file itself | `[视频]（35s / 8.6MB 的视频本体，来自 …）` |
| only `<32hex>_thumb.jpg` | `kind: "image"`, the cover | `[视频]（这是封面 224x398；… 视频本体没有下载到本地 …）` |
| neither | none | `[视频]（本地文件未取到：<why>）` |

Three fields carry the same answer on the message: `videoQuality`
(`original` / `cover` / `missing`), `videoSource` (which file won) and `videoFile`.

**The name of the body comes from the row's own `packed_info_data`.** Measured 2026-10-10 by
clicking a real received video on this machine: the row declared `md5=68df0471…`,
`newmd5=488a9ead…` and a UUID `60e045b8-…` inside its CDN locator, while its
`packed_info_data` blob carried the ASCII stem `2255534b2079e0716a550bf59da0ccd5` - and that
is exactly the file WeChat wrote when the video was played
(`2255534b….mp4`, 1,304,047 B = the row's `<length>`, plus a same-stem `.jpg` still frame).
The cover uses the same stem (`52bdfe95…` for the 10-04 video, whose `.mp4` and `_thumb.jpg`
sit side by side), so a cover-stem search is kept as a fallback, and `<md5>.mp4` is tried
first because it is cheap. The blob is hex-encoded protobuf: decode it to ASCII before
looking for the stem, because hex-encoding turns one ASCII character into two hex digits.

Two rules are deliberate:

* **the name is evidence, the size is the check.** The row's own `<length>` has to agree
  within 64 bytes, or the file is not handed over; `*.part` / `*.tmp` downloads are refused
  for the same reason. A row with neither `md5` nor a cover gets nothing.
* **the cover lookup is unchanged in shape, stricter in effect.** Which file is "this row's
  cover" is answered by same month + closest mtime + the row's own `cdnthumblength` /
  `cdnthumbwidth` / `cdnthumbheight`, within 30 minutes of the message and claimed by only
  ONE video row per snapshot. Real case that forced it: two videos six hours apart declared
  identical cover numbers while only one cover existed, and both used to be handed it -
  i.e. one showed the other's cover. Now the second row reports no cover instead of a
  borrowed one; two equally close candidates mean no cover at all.

If the body is missing, the shortest path to it is not a re-read: the client only
fetches on play. Ask the sender to re-send it as a **file** - file messages keep their
own name under `msg/file/<YYYY-MM>/` and resolve on the spot.

What the model actually receives for `videoQuality=original` is the video FILE, as a
local path: `buildDshContentBlocks()` inlines only supported images, so an mp4 reaches the
turn as the text line `[attachment] <path>` rather than as a video block. The reader's job
stops at handing over the bytes; reading them is the model's problem.

### Test hooks

Both are for probes only; neither is set in production.

| hook | what it does |
| --- | --- |
| `--force-thumbnail-md5 <md5>` / `CYBERBOSS_WECHAT_DB_FORCE_THUMBNAIL_MD5` | report that one picture as a preview even though its original is on disk. The genuine state cannot be produced from this machine (only the peer's device can), so the upgrade path would otherwise never be exercised end to end. The reader says `FORCED thumbnail mode for …` on stderr when it is set |
| `python scripts/wechat-db-inbox-read.py --serve` + `{"cmd":"stats"}` | what the reader did with every picture it touched: `resolved`, `thumbnailOnly`, `blankFrames`, `missing`, `keyFailures`, `waitedMs`, and the last decision |

Voice attachments are **not** resolved yet: a voice message still arrives as `[语音]`.
Video (cover, or the body once the client has played it) and file messages are resolved -
see "Videos" above.

## Failure modes

| symptom | cause | what happens |
| --- | --- | --- |
| `CYBERBOSS_WECHAT_DB_KEY is empty` | not configured | the channel is off; the bot stays up on whatever else is enabled |
| `KeyMismatchError: 密钥与数据库不匹配` | account re-logged-in, key rotated | every poll logs the error; re-extract the key |
| `does not open any account on this machine` | the key belongs to the *other* WeChat account on this machine | set `CYBERBOSS_WECHAT_DB_WXID`, or use the right key |
| `reader exited (code=1 ...)` | Python missing a module (`pycryptodome`, `zstandard`) or a crash | polls fail loudly, the worker restarts after a 5s cooldown |
| `reader did not answer within 20000ms` | a stuck decrypt | the child is killed so the next poll starts clean |
| `reader exited pid=… (request timeout)` / `kill did not take: pid=…` | the reader was replaced, or refused to go | the kill that will not take is the way an orphan is born; watch for it, the next reader also reaps it |
| `another live reader owns this cache dir` | two serving readers on one cache directory | the newcomer shares instead of killing; give each bot its own `CYBERBOSS_WECHAT_DB_CACHE_DIR` |
| snapshots stop changing (`.db` mtime hours old) while `stats` keeps ticking | every re-decrypt is losing to a file another reader holds | check `.reader-lock.json`; a leftover reader is reaped by the next spawn, or kill it by hand |
| quiet chat, `stats` still ticking | genuinely nothing new | `delivered`/`suppressed` stay flat, `lastPollMs` moves |

## Tests

```sh
node --test test/wechat-db-inbox.test.js    # baseline, dedup, echo, deferral
node --test test/wechat-db-worker.test.js   # framing, correlation, restart, stop
node scripts/wechat-db-selfcheck.js 文件传输助手   # live: type -> read -> turn -> reply
```
