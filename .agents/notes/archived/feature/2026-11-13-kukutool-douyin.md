# Agent Note: 抖音链接走 kukutool 本地解析，再进字幕流水线

Status: implemented
Archived: 2026-12-02

## Problem

抖音分享链接（v.douyin.com / 完整分享文案）过去靠 opencli、agent-reach 或手工抓页面，解析协议经常变、失败点不透明。2026-11-13 用户给了 `kukutool.zip`（`kukutool-api`，7.0 MB）：一个 Python 客户端，按 dy.kukutool.com 当前网页协议解析并下载抖音视频/图集，附带 `API.md`、历史解析回执和样本。

需要把它放进工作区，后续遇到抖音链接能直接调用，不用每次重新找工具。

## Decision

- 解包到 `tools/kukutool/`（保留 `client.py`、`API.md`、`requirements.txt`、样本与 `.session.json`），删掉 3.12 的 `__pycache__`；新增 `README.md` 写 Windows 用法。
- 依赖用本机 Python 3.11（`D:\Tools\miniconda3\python.exe`），已有 `requests 2.32.4` 与 `cryptography 44.0.3`；换机按 `requirements.txt` 安装。
- 路由写进 `weixin-instructions.md` 的「### 抖音」：先 `client.py "<分享文案>" --output result.json --download video.mp4`，图集/多段用 `--zip`；已有结果用 `--from-json` 复用；拿到本地文件后再走 video-subtitles 转字幕、总结。
- `.session.json` 保存匿名客户端标识、Cookie 与成功计数，按包内 `.gitignore` 排除，不提交、不外发；同一状态文件只串行使用。
- 验证码 / 点数限制 / 会话校验失败时直接停下说明，不自动重试、不购买；视频 URL 有时效，解析后立刻下载。
- **不需要抖音登录**：客户端只维护 dy.kukutool.com 的匿名会话（`uwx_id` + `parse_sid`），不发送抖音 Cookie；登录态只在私密 / 好友可见 / 付费 / 更高清时可能有用，而服务端解析拿不到浏览器登录态，这类内容另走已登录浏览器会话。

## Verification

- `python tools/kukutool/client.py --help` 正常输出全部参数；`from client import KukuToolClient, KukuToolError` 导入成功。
- 离线复用：`client.py --from-json test-result-7P1TipVUwZs.json --output work/kuku-reuse.json` 退出 0，输出标题「晚一分钟回信息都不行哦 #水象星座」与 type=videos。
- 复制完整性：`tools/kukutool` 与解包目录逐文件一致（仅删 `__pycache__`），总 7.1 MB。
- 2026-11-17 无登录实测：`client.py "https://v.douyin.com/RiStCD3jvPw/" --output work/kuku-live.json` 退出 0，解析出 title「好像注定我是你的～ #卖萌可耻」、type=video、1 条视频 + 1 张图；`.session.json` 计数变为 successCount=2 / totalSuccessCount=12。

## Alternatives considered

- **继续用 opencli / agent-reach 的抖音适配**：最强理由是统一在一个检索入口里，不用维护本地客户端。否决原因是失败模式不可控（页面改版、登录态、代理），且拿不到解析后的结构化 JSON 与图集打包。
- **yt-dlp 直接下抖音**：最强理由是无需额外依赖。否决原因是抖音接口变动频繁，图集/多段支持不稳，且没有现成的解析回执。
- **只保留 zip，不落工作区**：最强理由是省空间。否决原因是每次要解压、路径不稳定，状态文件也会散落；用户明确要求复制到工作区。

## Consequences

收益：

- 抖音链接有确定的解析/下载入口，产物是本地 mp4 或 zip，可直接接 video-subtitles。
- 解析结果是 JSON，title/type/url/videos/pics 可直接读，便于总结时引用。
- 失败可解释：验证码、额度、会话校验都有明确错误，不会静默换路。

代价：

- 依赖第三方站点 dy.kukutool.com 的私有协议，网页升级就可能失效，需要按 `API.md` 重核。
- 免费额度有限，成功计数存在 `.session.json`，批量使用要留意。
- 解析出的媒体 URL 有时效，必须立刻下载。
- 包里带着 3 MB 样本与历史回执，属于可删的调试资产。
