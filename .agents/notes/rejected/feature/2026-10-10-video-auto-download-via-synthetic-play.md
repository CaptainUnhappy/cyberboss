# Agent Note: 合成点击播放视频：不通（视频气泡是画布，且在"抢前台"上输给 agent 自己的窗口）

Status: rejected — 视频气泡是自绘画布，合成输入无法驱动播放；前台像素点击又被本会话自己的浏览器窗口持续抢走前台，实测四种输入全部无效。

**本结论当天晚些时候被部分推翻**：同一台机器上用 UIA 绝对屏幕坐标 + `AttachThreadInput`
抬前台 + 同进程注入（`window-action.ps1`）点一次气泡中心，就把 `localId=211` 的
`2255534b….mp4`（1,304,047 B，与行里 `<length>` 一致）拿到了。本篇"四次尝试"失败的真因是
**坐标系错了**（`MainWindowHandle` 的窗口、UIA 根元素的窗口、驱动快照 PNG 的缩放三种口径混用），
不是"微信不理会合成输入"。保留本篇是因为它记录了被证伪的推断过程与那四次实测的现象；
可用的实现见 [在微信里点击一条消息](../../implemented/feature/2026-10-10-wechat-message-click-tool.md)。

## Problem

收到视频消息时，读库脚本只能交出封面：微信只在**客户端播放**时下载视频本体。
2026-10-10 用户手动播放了自己的那条视频（柳毓琳 localId=77），磁盘立刻出现
`52bdfe95….mp4`（8,610,009 B，与行里 `<length>` 完全一致），读侧随即 `videoQuality=original`——
机制成立，但驱动它的是人的手指。用户要求验证：服务能否用合成输入替人点这一下？

三条候选路径里两条已查实：**WeFlow 是镜像不是下载器**（其
`…\weflow\cache\api-media\wxid_ubo0cy5xh4px22\videos\52bdfe95….mp4` 大小相同、mtime 与微信客户端
文件同为 09:40:06，创建时间 09:47:31 更晚）；**iLink 的 `/download` 要官方 bot 身份**，本机没有
该通道配置。剩下这条——合成点击——本次实测为不通。

## Proposal

用合成输入代替人的手指，在柳毓琳会话里对一个**尚未播放**的视频气泡触发播放，让微信自己
把视频本体下载到磁盘，从而让读库脚本能交出 `videoQuality=original`：

1. `tmp/probe-video-play.js` 只读定位视频元素，记录点击前磁盘状态；
2. 依次尝试：element_token 前台单击 → element_token 前台双击（`count: 2`）→ 前台像素点击
   （气泡中心 = 播放按钮所在处）→ background 像素点击 → `press_key` `Return`（background）；
3. 每次后按 1.5–6 秒轮询 `msg/video/<月>/*.mp4` 与新窗口标题。

## What was measured (2026-10-10, 柳毓琳会话)窗口状态：最小化（bounds `-31992,-32000`）→ `session.restoreMinimized(pid)` 用
`SW_SHOWNOACTIVATE` 恢复为 `409,140, 1106x801`（不抢前台），恢复后按钮/元素都能取到。

目标元素（`get_window_state` 快照）：`ListItem`，label **`视频 0:35`**，
frame `{x:785,y:301,w:723,h:333}`，**actions 只有 `invoke` / `select` / `set_value`**——
没有播放/展开语义。截图确认它是一个带居中播放按钮的自绘画布（气泡里是封面帧 + `0:35`）。

四次尝试，全部没有产出 mp4（点击前后 `msg/video/2026-10/` 只有 10-04 那条的
`52bdfe95….mp4` / `.jpg` / `_thumb.jpg`）：

| 尝试 | 结果 |
|---|---|
| `click` element_token，foreground | 驱动接受（`✅ Performed SendInput click on [111] at screen (1146,467)`），`effect: unverifiable`；8 秒内无 mp4、无新窗口 |
| `click` element_token，foreground，`count: 2`（双击） | 同上；第一次传 `click_count` 被拒（正确参数名是 `count`），改用 `count` 后仍无效 |
| `click` 像素坐标 (1147,468)，foreground | **被拒**：`foreground_unavailable: exact target HWND 0x70d36 … was not foreground after the click (actual foreground HWND 0x20aa6)`——`bring_to_front` 报 `landed_on_target: true`，但点击后前台又变回本会话的 Chrome 窗口 |
| `press_key` `Return`，element_token，background | 驱动 `📨 Sent Return to pid 13888 via PostMessage (not verified)`，并主动提示"若没生效请用 foreground"；无 mp4 |
| `click` 像素坐标，background | `✅ Posted click to pid 13888`（`route: synthetic_events`），无 mp4 —— 与 2026-10-01 的旧测量一致：WeChat 的画布/列表不理会 PostMessage |

### 补记：新视频到达时的真机形态（同日 10:00 后）

用户重新发了一条 4 秒视频（柳毓琳 `localId=211`，`create_time` 10-10 09:59:28，
`length=1304047`，`cdnthumblength=9652`，locator 里的 UUID = `60e045b8-3144-4038-b86c-f1956b2a054e`）。
这次观察到的形态比旧那条更有信息量：

- 磁盘上**连封面都没有**：`msg/video/2026-10/` 里只有 10-04 那条的三个文件；
  全账号递归搜 `60e045b8` / `md5`(`68df0471…`) / `newmd5`(`488a9ead…`) —— **0 命中**。
  读侧因此正确报 `videoQuality=missing`，交付时正文写"本地文件未取到：…（微信只在播放时才下载）"。
- 气泡在会话里的形态是 **label `视频 下载0:04`**：灰底 + 居中向下箭头（下载图标），
  不是封面帧 + 播放按钮。旧那条（已播放的 77）label 是 `视频 0:35`。
  也就是说**微信自己把"还没下载"画成了一个下载按钮**。
- **UIA 树里没有这个箭头**：46 个 Button 里没有一个落在气泡 frame 内，气泡只有一个
  `ListItem`（`invoke`/`select`/`set_value`）。=> 到达这里必须像素点击，没有元素路径。
- 对气泡中心做了一次前台像素点击（`✅ Sent click via SendInput to pid 13888 at (1557,665)`）：
  **6 秒内磁盘无任何文件**，且事后 `get_window_state` 的 label 仍是 `视频 下载0:04`、
  PNG 与点击前**字节完全相同**（130,543 B，未重新渲染）——点击没有生效，不是"下载慢"。

这条补记的价值：**到达时连封面都不落盘**（封面也是按需下载的），所以读侧第一条（未播放）的
正确输出是"什么都没有"，而不是"给你一张封面"。老那条 77 之所以有封面，是因为它当天被渲染过。

**仍然未知且下次必须先问的一个假设**：微信设置里的**自动下载**是否关闭（或视频被尺寸/类型
排除）。气泡画出"下载按钮"而不是自动开始拉取，正是"不自动下载"的典型表现；如果是这个开关，
那么打开它可能让到达即落盘——这条**没有被验证过**，也是本次实验唯一还没排除的自动路径。

## Alternatives considered

1. **在前台像素点击上继续加码（重试、先 SetForegroundWindow 再立刻点）。** 最强理由：
   这是唯一"真正点到画布"的路径，也是唯一一次驱动报告点击已投递的路径。否决原因：
   本会话自己的浏览器窗口（`0x20aa6`）在点击后立刻夺回前台，驱动的前台校验因此拒绝；
   这不是驱动参数问题，而是**agent 边工作边抢前台**的结构性冲突——没有窗口能保证在整个
   点击验证窗口内保持前台。
2. **用 background PostMessage 点画布。** 最强理由：不碰前台，完全避开上面的冲突。否决原因：
   实测被丢（`Posted click` 但客户端无反应），与旧测量一致。
3. **`press_key` + `element_token`（选中后回车）。** 最强理由：驱动明确支持 background 投递键盘，
   且不抢前台。否决原因：气泡的 UIA 节点没有播放语义，PostMessage 的按键同样没落地。
4. **不做这件事，把"播放"留给操作者，并让发送方改用「文件」重发。** 最强理由：实测三条路
   两条死一条不通，收益/成本比最差的是继续投入。否决原因：这是放弃探索——但它现在是最强的
   事实结论，因此本篇转 rejected，结论写在这里而不是留在 proposed 里。

## Consequences

- **结论**：视频本体能否到手，取决于**人是否在这台机器上播放过**。合成点击不构成第二条路。
  已经落地的读侧改动（`_pick_video_file` / `videoQuality` / 封面归属）仍然是正确的：它保证
  "播过之后一定能读到、没播过一定说清"，只是不会替人去播。
- **对操作者的两条可用路径**：① 自己点一下视频（本机播放会同时喂给读库脚本和 WeFlow 镜像）；
  ② 让发送方用「文件」方式重发（已验证可读、零副作用）。
- **仍然未知**：换一台"没有 agent 抢前台"的机器（纯 RDP/无人会话）上，前台像素点击是否就能
  驱动播放。本次无法区分"画布不吃合成输入"和"前台没保住"这两个原因——**这两条证据在本机是
  纠缠的**，写下来以免下次有人把它当成已解决的问题。
- **副产物（对下次有用）**：`click` 的正确双击参数是 `count: 2`；`get_window_state` 用
  `screenshot_out_file` 落盘 PNG（`screenshot: true` 会被拒）；`press_key` 的 background 投递
  不会抢前台，是本仓库里最"温柔"的输入方式。
- 实验留下了 `tmp/probe-video-play.js`（只读定位 + 点击）、`tmp/probe-video-key.js`（键盘路径）、
  `tmp/probe-wechat-look.js`（窗口截图）三个只读探针；`tmp/wechat-now.png` 是本次的现场截图。
