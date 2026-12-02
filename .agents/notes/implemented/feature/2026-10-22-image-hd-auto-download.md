# Agent Note: 收到图片自动向客户端请求高清副本

Status: implemented

## Problem

2026-10-22 21:43 的一张竖屏截图，机器人只拿到 `103×1280 / 93 KB`（`localId=889`），用户连问两次为什么拿不到原图。

查下来的事实：这条图片消息的 XML 里同时写着 `length=93,273`（发送方的压缩图，已在本机）和 `hdlength=1,488,022` + `cdnbigimgurl`（高清版，在 CDN）。微信 PC 端只有在**打开**这张图时才下载高清副本；读侧（`scripts/wechat-db-inbox-read.py`）只解本地 `<md5>.dat`，所以永远只能拿到压缩版，并且把它标成 `quality=original`——相对本地文件没错，但不是用户要的“原图”。

## Decision

不碰 native 代码：桥里已有 outbox 命令 **type 27**（`download_image_wechat_probe`），实测把它指向这条消息时，微信客户端会真的把高清副本落盘。

- 触发：`27 <msgid> 3 1 1 8000 260`，其中 `dl_type=3` 是关键（默认 `0x67` 只走过场）。实测落盘 `…/Img/31bb…_h.dat` = **1,488,053 B**，与 XML 的 `hdlength=1,488,022` 对得上。
- 读侧：`MediaResolver.request_hd_download()` 在 `resolve_image` 判定“本机不是 `_h.dat`”且 XML 声明了 `hdlength>0` 时排队这条命令；按图片 md5 去重 30 分钟、只处理 2 小时内的消息、`next.txt` 非空时让路（文本发送器占用同一个文件）。
- 落盘后无需额外动作：下一次轮询 `resolve_image` 会优先选 `_h.dat`（实测同一张图从 `103×1280` 变成 **1170×14496**），现有的“预览→原图”升级通道把更好的那张再交给 app。

### 验证

- 手工 outbox 命令 → 结果 `wechat_download_probe_invoked / phase=done`，3 秒后 `_h.dat` 出现（1,488,053 B）。
- reader 单次运行：`imageSize 1170x14496`、`imageSource 31bb…_h.dat`（此前 `103x1280 / .dat`）。
- 触发器的写入实测：`request_hd_download()` 生成 `1792729067249\t27\t3127965261668027209\t3\t1\t1\t8000\t260`，桥读取并在 `result_…json` 里回报 `dl_type=3`。

## Alternatives considered

- **给桥加 HTTP 路由再编译 DLL**：最强理由是一次调用就能下载，接口更干净。否决原因是本机没有 MSVC（`cl.exe`/`vcvars64.bat` 都不在），重建要装 VS Build Tools；而 outbox 已能表达同一条命令，零编译。
- **从 CDN 直接拉 `cdnbigimgurl`**：最强理由是不依赖客户端行为。否决原因是 URL 是加密查询串，需要客户端会话里的鉴权与 AES key，等于重写一个微信图片下载器。
- **让用户双击打开图片**：最强理由是零代码。否决原因是这会把“机器人能否读原图”押在人的操作上，正是用户这次不接受的点。

## Consequences

收益：

- 收到图片后自动补齐高清副本，不需要人点开；同一张图从 103×1280 提升到 1170×14496。
- 读侧的 `quality/source` 现在会写 `_h.dat`，日志能直接看出“拿到的是不是高清”。

代价与边界：

- 每个缺高清的图片会写一次 outbox 命令；桥没运行时命令会滞留到下次注入后执行（只是多下一次图，无副作用）。
- 去重窗口 30 分钟、只覆盖 2 小时内的消息；更早的历史要手动补。
- `dl_type=3` 是实测结论，微信升级后偏移/枚举可能变化，需要重新验证。
- 读侧仍把“本地最好的一张”称作 original；本次没有改这个语义，只是让它更可能是高清那张。