# Agent Note: B站视频总结与免登录浏览固定走本地三件套

Status: implemented

## Problem

`tools/` 下从 2026-10-25 起有三个自包含包：`bilibili-download`（视频下载）、`video-subtitles`（音视频转字幕）、`bilibili-nologin`（免登录脚本 + 评论导出）。但路由是坏的，只在一个窗口生效：

- **用上的窗口**（weflow:Azzy，会话 `004fcf30…`）：10-25 12:30 装包并实跑验证；10-25 13:20、10-28 12:16、10-29 00:04 三次「下载 → 出字幕 → 读 txt 总结」全链路，产出 `《美元，工资与通缩》`（36 分钟）、`《让你的 Agent 等你》`（3 分 13 秒）、`《AI 短剧利益链条》`（17 分 50 秒）三条带时间点的总结。
- **没用上的窗口**（柳毓琳，会话 `4a932c84…`）：10-18、10-19、10-21、10-23、10-26、10-29 仍在手搓 `curl` + `r.jina.ai` + `yt-dlp` + 手动 `playurl`。10-29 16:04 那次（BV1SoxT6qEJd）连续多条命令重试、换 jina 代理才拿到音频，比三件套多花十几分钟。

根因不在工具，在指令：`weixin-instructions.md` 的「### 视频」只写了抽象的「根据现有工具组合……提取音轨或字幕并转写」，没有点名入口、参数、产物路径和代理坑。模型每回合都在重新选路，选到哪条全看上下文。

## Decision

`$stateDir/weixin-instructions.md`（本机 `C:\Users\79388\.cyberboss\weixin-instructions.md`）的「### 视频」改为硬路由，B站链接一律先走三件套：

1. **先下载保存本地**：`tools\bilibili-download\run.cmd "<BV号或分享链接>"` → `output\年\月-日\<目录>\video.mp4`。默认 qn=16 **360P 单文件直链**（匿名单文件直链只有 64/16 两档）；需要更高画质显式传 `64`（720P）。**下载完成先确认文件存在、大小正常，再做字幕和总结**；产物默认保留、不自动删除。画质取舍见 [2026-10-29-bilibili-360p-direct.md](./2026-10-29-bilibili-360p-direct.md)。
2. **字幕**：只对已保存到本地的文件跑 `tools\video-subtitles\run.cmd "<视频或音频绝对路径>"` → 同目录 `video.txt` / `.srt` / `.json`，读 `video.txt` 起草。**不限 B站**：微信收到的视频、录屏、本地 mp4/mkv/mov/mp3/m4a/wav 都可直接转；只把音频上传到必剪在线接口。
3. **评论**：总结默认补「评论区怎么看」——`tools\bilibili-nologin\comments.cmd "<BV号>"` 导出公开评论（`comments.json` 含每条 `likes`），再 `node scripts/bilibili-top-comments.js "<comments.json 或输出目录>" 5` 取赞数前 5 条主评论 + 楼中楼，把高赞观点/反驳/补充信息写进总结并标赞数。评论只作他人观点，不当视频事实。
4. **浏览器免登录**：用户要免登录刷 B站/看视频/搜索时，`tools\bilibili-nologin\start.cmd` 打开导入说明；首次在 Tampermonkey 导入 `tools\browser\beefreely.user.js`，之后浏览器正常打开 bilibili.com 即可。

调用前清代理（`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 置空，`NO_PROXY=*`）：系统代理 `127.0.0.1:7890` 会让 B站接口返回 HTML，工具报 `Unexpected token '<'`。

只有三件套明确失败（必须 DASH、多分 P、超清、服务端报错）才降级到包内浏览器脚本或旧办法，且回复里说明降级原因；非 B站音视频仍优先用 video-subtitles，其余按原方式。指令文件由 dsh-acp 每回合比对 `mtime:size`，改动后自动 re-inject（日志 `re-injecting instructions ... reason=file_changed`），不需要重启服务。

### 验证

- 指令落点：`sed -n 143,154p weixin-instructions.md` 可见四条硬路由与保存顺序。
- 360P 实测（2026-10-29，BV1miHF6PEw3，3 分 13 秒）：默认 qn16 直链得到 `360×640`、18,466,622 字节；同片 720P 直链 46,685,132 字节。
- 直链档位：`playurl?fnval=1` 对四个样本视频均返回 `accept_quality [64,16]`，480P 不在单文件直链里。
- 评论链路：2026-10-29 对 BV1umJ86HEC5 实跑 `comments.cmd`，28 条评论全量导出（24 主 + 4 楼中楼，`issues: []`）；`scripts/bilibili-top-comments.js` 输出赞数前 5（34/18/5/4/3），楼中楼按赞排序附在每条下面。
- 清理行为：三件套代码里没有删除 output 的逻辑，历史 mp4 至今仍在；仓库内也没有针对 `tools/*/output` 的清理任务。
- 包自检与哈希：三个 `check.cmd --quiet` 均 `ok: true`；改动后 `docs/manifest.json` 已重算，21 个文件 0 不匹配。

## Alternatives considered

- **只写进持久记忆（`cyberboss_memory_remember`）**：最强理由是跨会话、按主题召回。否决原因是召回是概率的，高频路径不能靠“大概率能想起来”；指令每回合必注入才是硬约束。
- **注册成 `cyberboss_*` 内置工具（`src/tools/tool-host.js`）**：最强理由是模型可直接调用、参数有 schema、失败能结构化返回。否决原因是三件套是便携包 + 自带 runtime（合计 353 MB），塞进服务进程会把运行时耦合进主进程，输出目录、进度、超时、失败语义都要重写。
- **让模型自己读 `comments.txt` 取前五**：最强理由是不用新增脚本。否决原因是 txt 是抓取顺序而不等于赞数排序；模型每次手写排序容易漏楼中楼和赞数。`bilibili-top-comments.js` 固定按 `likes → replyCount → 时间` 排序，输出可复现。
- **继续用 opencli / yt-dlp，只把指令措辞改成「优先本地工具」**：最强理由是 opencli 有 B站适配器、能拿官方 AI 摘要。否决原因是实测反复失败（登录态、风控、代理返回 HTML、音频直链失效），10-29 仍在复现；抽象措辞没有约束力。

## Consequences

收益：

- 路由确定、可复现：同一套命令在任何窗口都一样，产物落盘可复查。
- 360P 默认体积约为 720P 的 40%（18.5MB vs 46.7MB），下载更快；720P 仍可传 64。
- 先落地再转写：字幕和总结都基于本地 mp4，失败可复跑，视频默认保留可复查。
- 总结多一层信息：默认带赞数前 5 的评论与楼中楼。
- 一套字幕能力覆盖所有本地音视频。
- 免登录浏览有明确入口：`start.cmd` + 一次 Tampermonkey 导入。

代价：

- 默认 360P，文字/细节可能偏糊；需要更清晰时显式传 64，或走包内浏览器脚本。
- 存储只增不减：视频常驻 `tools/bilibili-download/output`，需要用户主动清理；没有 TTL 任务。
- 隐私边界：`video-subtitles` 会把音频上传到必剪在线接口，敏感内容仍应走本地转写。
- 路径耦合：指令写死 `D:\Projects\cyberboss\tools\...` 和 `scripts\bilibili-top-comments.js`，移动目录必须同步改指令。
- 包体积：三件套 353 MB 常驻工作区，且当前可被 git 跟踪（尚未加 ignores）。
