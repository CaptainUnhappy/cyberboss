# Agent Note: B站默认画质定在 360P 直链，不引入 DASH

Status: implemented

## Problem

480P（qn32）在匿名 B站 单文件直链里不存在：`playurl?fnval=1` 对四个样本视频均返回 `accept_quality [64, 16]`。为拿到 480P，曾实现一条 DASH 合流路径（下 id=32 视频流 + 最高码率音轨，再用 ffmpeg `-c copy` 合成 mp4），实测可行（480×852、22.7MB）。但它带来两项成本：

- 依赖 ffmpeg：优先 `BILI_FFMPEG`，其次同仓 `video-subtitles` 的 ffmpeg，最后 PATH。跨包依赖破坏了“三个包各自独立”的承诺。
- 每次要下两路流再合流：瞬时磁盘、失败面、回执复杂度都变大，而相对 360P 只多 4MB（22.7 vs 18.5），对这个场景收益有限。

使用方明确选择：**就用直链 360P，不再用 DASH**。

## Decision

`bilibili-download` 默认 qn=16（360P）单文件直链；qn64（720P）显式传入。移除 DASH 合流代码与 ffmpeg 依赖，下载器回到「原版直链函数 + 本地适配」的单一路径。视频先落地、默认保留的规则不变，见 [2026-10-29-bilibili-video-tools-first.md](./2026-10-29-bilibili-video-tools-first.md)。

## Verification

- 2026-10-29 实测 BV1miHF6PEw3（3 分 13 秒）：默认 qn16 直链得到 `360×640`、18,466,622 字节，`success: true`；同片 720P 直链 46,685,132 字节（360P 约为 40%）。
- 回执 `requestedQuality: 16`，media 一条，无 dash 记录；`video.mp4` 可直接喂 video-subtitles。
- 之前 480P DASH 实测 480×852、22,691,340 字节，仅作对照；代码已移除。
- 改动后 `docs/manifest.json` 重算，21 个文件 0 不匹配；`check.cmd` 仍 `ok: true`。

## Alternatives considered

- **保留 480P DASH 合流**：最强理由是画质比 360P 高一档，体积只多 4MB，对看字、看 PPT 更友好。否决原因是需要 ffmpeg + 两路下载 + 合流失败面，使用方更看重简单和可控；360P 对“听内容 + 看关键帧”的字幕总结够用。
- **默认 720P（qn64）**：最强理由是直链单文件、兼容性最好，历史一直这么跑。否决原因是体积 46.7MB，是 360P 的 2.5 倍，下载慢，违背“降画质换速度”的初衷。
- **保留 DASH 代码但默认 360P**：最强理由是想用 480P 时还能切。否决原因是死代码会误导后续维护，也继续把 ffmpeg 依赖留在包里；需要时按本笔记记录的实现要点恢复即可。

## Consequences

收益：

- 下载路径回到单文件直链：无 ffmpeg、无合流、无两路下载，失败面最小。
- 360P 体积约为 720P 的 40%，同一视频下载更快；720P 仍可显式传 64。
- 包恢复自包含：不依赖同仓 video-subtitles 或系统 ffmpeg。

代价：

- 默认画质只有 360P，文字/细节可能偏糊；需要更清晰时显式传 64，或走包内浏览器脚本。
- 480P 要恢复 DASH 合流（本笔记 Problem 段记录了实现要点），但不再默认启用。
- 体积收益取决于原片码率：个别视频 360P 与 720P 差距不大。
