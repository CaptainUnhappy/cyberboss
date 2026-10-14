# Agent Note: 在微信里点击一条消息（给视频取本体用的输入工具）

Status: implemented

## Problem

视频消息的本体只有"客户端播放"才会下载。要让服务自己拿到它，就必须能**程序化地点击微信里的
一条消息**——2026-10-09 打开合并转发卡片那次成功过，所以看起来是可行的；但 2026-10-10 连续
六次尝试全部无效，而且每次失败的**表面原因都不一样**，不查清就没法把它做成工具：

1. 窗口最小化 → 驱动直接拒绝（`code: window_minimized`）。
2. 恢复后按 element_token 前台单击 → 驱动回 `✅ Performed SendInput click on [111] at screen
   (1146,467)`，`effect: unverifiable`，磁盘无变化、无新窗口。
3. 像素点击 → 驱动回 `foreground_unavailable: exact target HWND 0x70d36 … was not foreground
   after the click (actual foreground HWND 0x20aa6)`。
4. `press_key` Return（background）→ 投递成功，无变化。
5. 用原始 PowerShell `SetForegroundWindow` + `SendInput` → **前台纹丝不动**。
6. 用 `AttachThreadInput` + `SetForegroundWindow` → 前台**确实变成微信**，但点击仍然没有效果。

第 2、3 条的 `0x20aa6` 是关键：它是**本会话自己的浏览器窗口**（agent 的 UI），而这些命令又是
从 agent 的进程里发出去的——等于"我一边点，一边把自己的窗口拿到前台"。

第 6 条在**同一天晚些时候**才被解释清楚：**坐标系错了**。微信窗口的 UIA 根
`BoundingRectangle` 是 `(410,140)-(1513,940)`（1103x800），而 `Get-Process Weixin` 的
`MainWindowHandle` 指向另一个 898x647 的窗口，驱动快照里的 PNG 又是 1104x799（缩放过的）——
三种"窗口原点/尺寸"被我混着算，点击实际落在**另一个应用**上（实测左右两侧分别抢到了
explorer 和 clash-verge 的前台）。改用 **UIA 元素的绝对屏幕坐标**后，一次点击就把
`localId=211` 的 `2255534b….mp4`（1,304,047 B，与行里 `<length>` 完全一致）拿到了。

## Decision

三处实现 + 一个脚本：

1. **`src/integrations/wechat-cua/window-action.ps1`**：唯一一个 Windows 侧动作助手。
   它在**一个进程内**完成：把 `Get-Process Weixin` 的窗口用
   `AttachThreadInput(当前前台线程) + ShowWindow(SW_RESTORE) + BringWindowToTop +
   SetForegroundWindow` 抬到前台 → 用 UIA 根元素取窗口矩形 → `SetCursorPos` + `mouse_event`
   注入点击/滚轮 → 报告 `raised`（前台是否真的落到了目标窗口）。
   键盘/鼠标事件的位宽坑也记在里面：滚轮 delta 是**有符号**的，`dwData` 是 UInt32，
   直接传 `-600` 会抛转换异常，必须 `BitConverter` 重新解释位模式。
2. **`src/integrations/wechat-cua/message-click.js`**：Node 侧的阶梯。
   * `matchMessage()`：消息在辅助功能树里就是 `ListItem`（群成员行也是，所以按 label 前缀匹配，
     且只认 label 匹配的那个）；
   * **`screenPointOf(el, {align, inset})` 直接用驱动给的 frame，不做任何窗口原点运算**，
     并且**按气泡在行内的那一端取点**（`align: left` 收到的 / `right` 自己发的）——两条都是
     实测出来的，见下面两节；
   * `isVideoBubble()`：气泡的 label 是 `视频 m:ss` / `视频 下载m:ss`，不能用
     `startsWith("视频")`（正文以"视频"开头的文字消息会被误点，实测发生过）；
   * `findMessageByTime()`：按**时间标记**（`14:30`）定位气泡，而不是"第一个视频气泡"——
     每个气泡的 label 都只有时长，两个视频就有两个一样的候选（实测三次点到旧视频）；
   * `clickMessage()` 四段阶梯：**驱动 background 点击**（只给非媒体气泡）
     → **驱动 foreground 像素点击**（需要 `captureId`，坐标换算成窗口内像素并带 `capture_id`；
     只有 `verified` 才算成功）
     → **助手抬前台 + 同进程注入**（唯一在"前台被 agent 自己的窗口占着"时还能落地、并且会
     报告 `raised` 的路径）
     → 明确失败，报 `foreground-unavailable`。
   * 请求走 **stdin** 传给助手：`-InputJson` 参数绑定在本机会把 JSON 弄坏
     （实测 `Invalid JSON primitive: wheel`）。
3. **`scripts/wechat-click-message.js`**：可直接用的工具。
   `--chat <名字> --match <正则> [--scroll N] [--dry] [--verify-dir <目录>]`：
   确保会话打开 → 找消息（找不到就滚轮上翻重试）→ 点击 → 打印 `newFiles`（`--verify-dir`
   指向 `msg/video/<月>` 时就是"本体到了没有"的判据）。

### 坐标口径（本工具的唯一致命细节，实测两次踩中）

驱动的 `frame` **已经是绝对屏幕坐标**，与 UIA 的 `BoundingRectangle` 逐位相同。2026-10-10
窗口在 `(410,75)` 时实测：

| 元素 | 驱动 frame | UIA BoundingRectangle |
|---|---|---|
| 会话行 `文件传输助手` | `(485, 411)` | `(485, 411)` |
| 视频气泡 `视频 下载0:04` | `(785, 237)` | `(785, 237)` |
| 按钮 `置顶` | `(1293, 75)` | `(1293, 75)` |

第一版工具按"frame 是窗口内坐标"又加了一次窗口原点，于是每一次点击都往右下偏
约 400px、落在**别的应用**上（甚至抢到了 explorer / clash-verge 的前台）。症状极具误导性：
助手报 `raised: true`、驱动报 `✅ Sent click via SendInput …`，而微信毫无反应——看起来像
"微信不理会合成输入"。**对照实验**才把它钉死：点会话行 `文件传输助手`，修正前会话不变，
修正后成功切到 `文件传输助手`。

### 行中心不是气泡中心（第二个坐标错误，同日实测）

消息行是**整行宽**的（723px），而气泡只画在行的**一端**：进来的在左，出去的在右。
所以"点行的中心"往往点在**空白背景**上。实测（手机发来的 28 秒视频，`视频 下载0:28`，
frame `{x:785,y:357,w:723,h:333}`）：

| 点击 | 结果 |
|---|---|
| 行中心 `(1147, 524)`，连续三次（另加一次按时间锚定的重试） | 无任何变化：无文件、无新窗口、label 仍是 `视频 下载0:28` |
| 行左起 120px `(905, 524)`，一次 | **立刻下载**：`56a79c19….mp4` **3,012,654 B**＝行里 `<length>`；读侧随即 `videoQuality=original` |

于是 `align`/`inset` 成为工具接口的一部分：`left`（收到）/`right`（自己发）/默认 `center`，
`inset` 默认 120px；app 侧按消息的 `direction` 传值。两个坐标错误（窗口原点、行 vs 气泡）
合起来就是操作者那句"定位不准确"。

**"点击已投递"永远不等于"微信响应了"**：驱动自己都只报 `effect: unverifiable`，所以工具的
输出里 `clicked` 只表示"输入发出去了"，效果一律由调用方用可观察量判断（视频＝磁盘出现 mp4，
卡片＝弹出记录窗口）。这一点写在代码注释和单测里。

## Alternatives considered

1. **只用驱动的 `bring_to_front` + 前台点击，不加助手。** 最强理由：单一输入通道，
   不用维护 PowerShell 与坐标系换算，也最符合"基于 CUA 作为操作输入"。否决原因：实测在这台
   机器上不成立——`bring_to_front` 报 `landed_on_target: true`，前台却没有动（Windows 前台锁，
   后台进程的 `SetForegroundWindow` 是静默 no-op），于是点击被 `foreground_unavailable` 拒掉。
   现在仍是**首选路径**（阶梯第 2、3 段先走驱动），助手只是它失败后的兜底。
2. **用驱动快照的 PNG 像素坐标直接点。** 最强理由：驱动给的 `x,y` 就是"这张 PNG 的像素"，
   文档也这么说。否决原因：PNG 是缩放过的（1104x799 vs 窗口 1103x800），而元素 frame 与
   PNG 是否同尺度没有文档保证；实测按窗口原点做算术时点击落在别的应用上。改用 UIA 绝对屏幕
   坐标后不再需要猜任何尺度。
3. **只做"点视频气泡"，不做通用消息点击。** 最强理由：需求就是取视频本体，范围越小越安全。
   否决原因：能点消息本身是更基础的输入能力（打开卡片、点链接卡片、点引用/图片都靠它），
   而且把"找消息"和"点它"分开后，视频只是它的第一个调用方（也符合用户"允许服务点击微信中的
   各种消息"的要求）。
4. **纯键盘路径（选中消息后回车）。** 最强理由：不碰鼠标、不需要坐标系。否决原因：实测
   `press_key` 到该元素无反应，且画布类的气泡在辅助功能树里没有"播放/打开"语义可触发。
5. **不做工具，把六次失败写成 rejected。** 最强理由：已经有不小的时间成本，且当时看起来
   就是"微信不理会合成输入"。否决原因：第 6 条暴露的是**自己的坐标系错误**，不是微信的能力
   边界；把它记成"做不到"会把一条真实可行的路径永久封掉。

## Testing

**离线（`test/wechat-cua-message-click.test.js`，7 条，全绿）**：驱动与 PowerShell 助手都被注入。

1. 只认 label 匹配的消息（不会退回到别的消息、也不会把输入框当消息）；
2. 两种窗口矩形给同一个屏幕点（`{x,y,width,height}` 与 `{left,top,right,bottom}`）；
3. 元素没有可用 frame 时**不点击**（0 次驱动调用），报 `no-point`；
4. 驱动 background 点击被接受时只用它（不升级）；
5. background 被拒 + foreground 被拒 → 升级到助手，且助手拿到的是**绝对屏幕坐标**；
6. 助手没拿到前台（`raised:false`）时**不许**报成功，路由是 `foreground-unavailable`；
7. 驱动前台点击被接受时，`outcome.effect` 原样带出（`unverifiable`）——投递不等于生效。

**真机（2026-10-10，柳毓琳会话）**：新视频 `localId=211`（4 秒 / 1,304,047 B）到达时气泡是
灰底 + 下载箭头，连封面都没有。用助手（绝对屏幕坐标 `(1147,523)` + AttachThreadInput 抬前台 +
同进程注入）点了一次气泡中心，磁盘立刻出现：

```
<account>/msg/video/2026-10/2255534b2079e0716a550bf59da0ccd5.mp4   1,304,047 B  10:14:16
<account>/msg/video/2026-10/2255534b2079e0716a550bf59da0ccd5.jpg      89,895 B  10:14:17
```

大小与行里的 `<length>` 完全一致，读库脚本随即把它报成 `videoQuality=original`
（`videoSource=2255534b…mp4`）。**这是"服务自动拿到视频本体"第一次成立的证据**：真正的
人工动作只有"允许抢一下前台"，没有人在微信里点。

**工具链端到端（同日 11:2x，`localId=214`，30 秒 / 8,784,135 B，用户新发）**：
`scripts/wechat-db-video-fetch-live.js` 跑一次 `pollOnce()`，肉眼可见的全过程是

```
[live] video bubbles in view: 2 ([{视频 下载0:04, y=-81, h=333}, {视频 下载0:30, y=492, h=198}])
[live] click: label="视频 下载0:30" frame={h:198,w:723,x:785,y:492} clicked=true route=helper-raise-click point={x:1147,y:591}
[cyberboss] wechat-db video fetch chat=柳毓琳 improved=1 missing=1 waitedMs=5000
[live] reader after: [{localId:211, missing}, {localId:214, videoQuality:"original", videoSource:"5cddfda1db8f27f34ae394a409c0a2f1.mp4"}]
[live] stats: {videoFetches:1, videoFetched:1, errors:0}
```

磁盘上新增 `5cddfda1db8f27f34ae394a409c0a2f1.mp4 8,784,135 B`（`<length>` 逐字节相等）+
同 stem 的 55,732 B `.jpg`。注意工具跳过了 `y=-81` 那个**滚出视野**的气泡（它是被删过文件、
客户端状态已被弄脏的 211），只点视野内那个——"点一个看不见的东西"正是坐标 bug 的另一面。

滚轮也单独验过：`{"type":"wheel","clicks":3,"repeat":40}` 能把会话翻回 10-09 的合并转发卡片，
`foregroundAfter` 仍是微信（说明助手在动作结束后没有把前台留在自己手里）。

对照实验（证明点击真的到达客户端）：点会话行 `文件传输助手` → 会话从 `柳毓琳` 切到
`文件传输助手`；同一个实验在坐标修正前**不切换**。

`npm run check` 通过（新文件已进 check 链）；`npm run verify-notes` 三条 ok。

## Consequences

收益：

- **服务第一次能在微信里点一条消息**，并且知道该点哪个像素：消息按辅助功能树的 label 找，
  坐标只用 UIA 的绝对屏幕坐标，三种"窗口矩形"混用的坑被单测钉死。
- **视频本体不再必须由人点**：真机上点一下气泡中心，`msg/video/` 里就出现与 `<length>`
  等长的 mp4，读侧立刻 `videoQuality=original`。
- 失败被说清楚：`window_minimized` / `no-point` / `foreground-unavailable` 是三种不同的
  可诊断状态，而不是笼统的"点了没用"。
- 顺带产出两个可复用的探针：`scripts/wechat-click-message.js`（工具）与
  `tmp/probe-message-click.js`（驱动优先路径的对照实验）。

代价与边界：

- **前台争抢依然存在。** 助手的做法是"抬起微信 → 注入 → 让出"，动作期间操作者可能看到微信
  短暂跳到前台；`raised:false` 时它会**明确拒绝注入**（不盲点），所以这个能力在"前台被别人
  锁住"的机器上会直接不可用，而不是点错地方。
- **只点得到"已经在视野里"的消息。** `--scroll` 用滚轮翻页，实测能翻到，但翻到之后要靠
  调用方重新取快照确认；没有实现"按 localId 精确定位"的搜索式定位。
- **不为点击效果背书。** 微信是否响应由调用方用可观察量判断（视频＝新 mp4，卡片＝新窗口）。
  这条纪律来自驱动自己的 `effect: unverifiable`。
- **尚未接进出站主流程**：读库脚本目前仍不会自动调用它去"点一下视频"。要接的话需要一个
  新策略（谁触发、多频繁、抢前台的预算），属于下一步，本篇只交付能力与验证。
- 操作者隐私方面需要一句提醒：为了让点击落地，助手会把微信抬到前台并移动真实鼠标指针；
  它不读屏、不截图，但会短暂改变前台焦点。
