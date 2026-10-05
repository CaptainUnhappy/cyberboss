# Agent Note: Cua 的"后台投递"不可验证 —— "完全零抢前台"为什么在当前驱动上不成立

Status: proposed

<!--
  【维护提醒】
  1. 落地转 implemented 时的重写契约：## Proposal 改为现在时的 ## Decision；
     ## Acceptance criteria / ## Risks 折进 ## Consequences（或现在时的 ## Testing / ## Verification）。
  2. 前提消失或不再推进 → 转 Status: rejected — <原因>，严禁归档 proposed。
  3. Alternatives 必填：只记录真实考虑过的对手方案；「不做/复用」仅当当时真的权衡过才写。
-->

## Problem

[CUA 写侧闭环](../../implemented/feature/2026-10-01-cua-wechat-write-loop.md) 给出的成本模型是：

| 动作 | 前台代价 |
|---|---|
| 读会话列表 / 读消息 / 写值 | 零 |
| 发送 | 后台写值 + **一次前台换行**（约 125ms，归还焦点） |
| 切换会话 | **一次前台激活**（150–300ms，归还焦点） |

这个模型里藏着一个**没有被单独验证过的假设**：后台档本身是可靠的，抢前台只是因为**微信不接受**后台回车与后台点击会话行。那篇笔记据此把"完全零前台"写成"当前客户端上做不到"，把原因归给了**客户端**。

2026-10-06 用一套不经过本仓库 `src/integrations/wechat-cua/client.js` 封装的独立探针（`tmp/cua-probe/`，直连 `cua-driver mcp`）在真机上重测，得到两条与该假设冲突的结果，并暴露出更根本的一条：**驱动对后台投递从不返回 `confirmed`**。

真正的问题是：**"后台档"在 cua-driver 里是尽力而为的投递偏好，不是契约。** 调用方若把它当作"零前台保证"来设计，会得到一个既不可验证、也不可预测的焦点行为。

## Proposal

1. **措辞降级**：把 CUA 通道里"后台""零前台"一律改称 **best-effort 后台**，不再对外承诺"不抢前台"。`docs/wechat-cua-channel.md` 的成本模型表加一列"驱动能否自证"。
2. **发送主路径不动**：可靠优先。`type_text "\n"`（前台，实测 125ms 且归还）继续做主路径，点 `发送` 按钮继续做重试梯级。**不**因为下面"后台回车 5/5 发出"就改成后台发送——它的 `effect` 永远是 `unverifiable`。
3. **把探针留下**：`tmp/cua-probe/` 那套（现为一次性脚本）值得固化成 `scripts/` 下的只读探针，至少保留 `send-verify.js` 与 `win.ps1 -Action restore`，让"抢没抢前台"这件事随时可复测。
4. **升级后重测**：0.33.1 的 `drain Windows foreground input before restoring focus` 正是在修"归还"这条；升到 0.33.x 后必须重跑本笔记的探针再更新结论。

## 实测事实（2026-10-06，cua-driver 0.31.0，微信 4.x，Windows 11，本机 session 6）

全部在**文件传输助手**（自己）上做，没有向真人会话发送任何内容。

### 1. 传输层：`cua-driver call` 做不了元素动作

| 传输 | 结果 |
|---|---|
| `cua-driver call <tool> '<json>'`（每次一个新进程） | 先 `get_window_state`、再 `click` 的元素动作**必然** `stale_element_token`。首轮 5 条路由全部因此失败 |
| `cua-driver mcp`（一条常驻 stdio 连接） | 同一套调用 5/5 生效 |

原因写在 `cua-driver describe click` 的原文里：element_token **"Requires a prior `get_window_state(pid, window_id)` in this turn"**，而 `call` 每次都是**一次性会话**。**"全 stale"看起来和"客户端忽略点击"一模一样**——首轮实验就是这样被骗过去的，和 [写侧闭环](../../implemented/feature/2026-10-01-cua-wechat-write-loop.md) 里那条"采样器永远写 0"是同一类仪器故障。

### 2. 坐标系：元素 frame 是桌面坐标，`click` 的 x/y 要窗口内坐标

`get_window_state` 返回的元素 `frame.x/y` 与窗口 `bounds` 同一坐标系（桌面）；而 `click` 的 `x/y` 是**窗口内截图像素**。混用会被拒：`Capture-bound click refused: screenshot point must be finite and within the encoded region`。写侧闭环笔记里没有记这一条。

### 3. 逐路由结果（`delivery_mode: "background"`，除非注明）

| 动作 | 驱动回答 | 实际生效？ |
|---|---|---|
| `set_value` 写 composer（role=`Edit`） | `ok / unverifiable / accessibility` | **是**——读回输入框，文本在里面 |
| `click` 发送区（element_token） | `ok / unverifiable / accessibility` | **否**——两次都没发出去 |
| `click` 会话行（element_token 或像素） | `ok / unverifiable / accessibility` | **否**——会话没切 |
| `click` 真 `Button`（微信登录窗「进入微信」） | `ok / unverifiable / accessibility` | **否**——没登录 |
| `type_text` 写搜索框 | **`confirmed`** | 是（文本进去了），但后续回车不触发导航 |
| `press_key return`（targeting composer） | `ok / **unverifiable** / synthetic_events`，`escalation {reason: delivery_failed, target: foreground}` | **是——5/5 真的发出去了**（对话记录逐条核到） |
| 同上，但 `delivery_mode:"foreground"` | `ok` | 是（登录窗那次：`route=global_input` 立刻生效） |

**与写侧闭环笔记的两处冲突**（都已复现多次，但差异**没有被隔离出原因**，如实记录）：

1. 那篇说"`set_value` 报成功而值仍是空的"，本次实测值**确实写进去了**。最可能的差异是**选错了元素**：那篇否掉的候选写的是"消息框是自绘 `Group`（`chat_input_field.qt_scrollarea_viewport`）"，本次选的是 role=`Edit` 的元素。**待验证**。
2. 那篇说"后台 `press_key return` 微信忽略、驱动却报成功"，本次实测**后台回车 5/5 发出**。可能是驱动版本、微信版本或 token 新鲜度的差异。**待验证。**

### 4. 焦点实测（50ms 采样 `GetForegroundWindow`，每轮重新把 chrome 停到最前）

| 轮次 | 结果 |
|---|---|
| 后台回车 ×5，每轮重新停回 chrome | 5/5 发出；**2 轮**出现 131ms / 136ms 的微信激活并**自动归还**；**3 轮零转换**；合计微信占前台 **4/400 采样点** |
| 后台回车 ×5，**不**重新停回 | 5/5 发出；第 1 轮就抢走前台且**到采样结束都没还**（288/304 采样点） |
| 单次端到端（读→写值→发送→读回） | 发出；微信占前台 **1/245 采样点** |

**同一套调用，焦点行为在三次运行里给出三种结果。** 这就是"不可验证"的实际含义。

## 为什么做不到"完全零抢前台"

分三层，只有第一层是 Windows 的性质，后两层是驱动与本项目的选择。

### 第一层：Win32 的焦点模型（结构性，绕不过）

- **键盘可以"骗"，指针和焦点骗不了。** 键盘走 `PostMessage(WM_KEYDOWN/WM_CHAR)` 进目标线程的消息队列，目标窗口的过程函数能收到——所以后台回车**有时**真的能发出去。而 Qt 的 item view（会话列表）靠真实命中测试与鼠标捕获处理点击，posted 的 `WM_LBUTTONDOWN` 进不去它的逻辑，**100% 被忽略**。
- **跨进程给焦点必须先激活。** `SetFocus` 只在调用线程拥有前台队列的活动窗口时才有效；要把键盘焦点交给别人进程的控件，只有 `SetForegroundWindow`（或 `AttachThreadInput` 后附着于前台线程）这一条路——**这本身就是"抢前台"的定义**。
- 所以凡是微信**按真实输入/真实焦点判定**的动作（切换会话、粘贴、真 Button 的点击），后台档在原理上就没有实现路径，不是参数没调对。

### 第二层：驱动把"后台"实现成尽力而为，而且它自己知道

- 每一次后台投递的响应都带 `effect: unverifiable` 与 `escalation {reason: delivery_failed, target: foreground}`——**驱动自己承认无法验证**。
- 官方文档把"元素·后台"称为**唯一能自证的档**（靠 UIA Invoke 回读）。而本机上这一档对微信**整体失效**：连登录窗里 role=`Button` 的「进入微信」做后台 UIA Invoke 都只回 `unverifiable` 且什么都不做。**可自证的档不存在，剩下的全是不可自证的档。**
- 在一个"我无法确认有没有生效"的档位上，驱动偶尔自己爬上第四档（前台激活后 SendInput）是自洽的行为；而 0.31.0 的**归还**不可靠（第三次运行里就丢了一次）。上游把"归还"标准化列在 open issue [#2206](https://github.com/trycua/cua/issues/2206)，0.33.1 才修 `drain Windows foreground input before restoring focus`（[#4500](https://github.com/trycua/cua/issues/4500)）。**本机装的 0.31.0 在这条修复之前。**

### 第三层：本项目的选择

- 写侧闭环把发送主路径定成"前台换行"，正是因为**前台档的行为是确定且可测量的**（125ms 且归还）——用一次已知的、可测量的前台代价，换掉一个不可验证的后台档。这个选择在本笔记的证据下**依然成立**，只是理由要改写：不是"微信忽略后台回车"，而是"后台档不可验证，且会自己爬梯级"。
- 想要真正的零前台，只有 **UIAccess 助手**（`uiAccess="true"` + 签名二进制，允许低完整性进程向提权/后台窗口注入真实输入）。它被上游 open issue [#2066](https://github.com/trycua/cua/issues/2066)（二进制未签名）挡住，正是 [#1706](https://github.com/trycua/cua/issues/1706) / [#2083](https://github.com/trycua/cua/issues/2083) 至今未落地的原因。**这是上游的活，不是本项目的配置。**

## 同期笔记审计（写本篇时当场分类）

- [CUA 写侧闭环](../../implemented/feature/2026-10-01-cua-wechat-write-loop.md) —— **部分重叠，归属篇**。本篇补充传输层、坐标系、逐路由与焦点采样四组事实，并**就地更正**它对"后台档为什么不行"的归因。已在该篇加互链。
- [Cua 作为驱动面的可行性](../../proposed/architecture/2026-09-30-cua-as-drive-surface.md) —— **部分重叠**。它的"前台锁挡住写侧"结论已被 10-01 的实装取代（前台档实际可用、无需提权）；本篇只继承它关于 Windows 前台锁的机制部分并互链。
- [微信 DB 入站](../../implemented/feature/2026-10-03-wechat-db-inbound.md) —— **无关**。入站已改走 DB 直读，本篇只涉及写侧与读窗口。
- [UIA 派发归还前台](../../implemented/bug-fix/2026-09-17-weflow-uia-restore-foreground.md) —— **无关但同源**。那是已退役 UIA 桥的"归还"实现，仍是同一类问题的前身，正文引用即可。
- [桌面输入派发中心](../../proposed/architecture/2026-09-18-desktop-input-dispatch-center.md) —— **部分重叠**。"一个桌面只有一个前台/焦点/光标"是同一约束的另一面，未互链（它的方案已不推进）。

## Alternatives considered

- **只在写侧闭环笔记里就地改事实，不新开篇。** 最强理由：那篇就是归属篇，改一处比两处同步便宜。否决原因：本篇否掉的是**理由**而不是事实——那篇把"做不到零前台"归因给客户端，本篇归因给驱动的档位设计与 Windows 焦点模型。理由翻转必须新开一篇并互链，把旧篇的 `## Decision` 改写成反面是明令禁止的。
- **接受 `unverifiable`，把发送主路径改成后台回车，换取真零前台。** 最强理由：实测 5/5 发出，且多数轮次零前台，是唯一一条不需要任何前台激活的发送路径。否决原因：焦点行为在同一套调用下给出三种结果（2 轮 130ms 闪现 / 3 轮零转换 / 另一次抢走不还），而"发了没有"只能靠**事后读对话记录**判定——一次误判的代价是"以为发了其实没发"（用户静默收不到回复），这正是本项目已经踩过的坑。用不可验证的档位换几百毫秒的前台，不划算。
- **提权或引入 UIAccess 助手来做真正的后台输入。** 最强理由：这是官方描述的正规路径，能一次性消掉前台成本。否决原因：本机历史上该组件因未签名根本无法启动（上游 [#2066](https://github.com/trycua/cua/issues/2066) 仍 open），且它要求"能向提权进程注入输入"的边界，与本项目的安全姿态冲突；而前台档实测**不需要**提权就已可用。
- **给微信 + 机器人搬进 Windows guest VM，让前台隔离结构性成立。** 最强理由：这是唯一能让"防抢占"从纪律变成架构的形态（guest 的桌面与宿主无关）。否决原因是它是整体迁移而非替换：自建 Windows 镜像与授权、重新验证扫码登录与风控、把读侧一起搬进去。已在 [驱动面笔记](../architecture/2026-09-30-cua-as-drive-surface.md) 里否决过一次，本篇不重开。

## Acceptance criteria

1. `docs/wechat-cua-channel.md` 的成本模型表新增"驱动能否自证"一列，且不再出现无限定的"零前台"措辞。
2. `scripts/` 下存在一个可复跑的只读探针，能对指定会话做"写值→发送→读回"并输出 50ms 采样的前台转换序列与裁决行；测量无效时（停放窗口从未拥有前台）拒绝下结论。
3. 探针在 cua-driver 0.33.x 上重跑过，且本笔记的"逐路由结果"表按新结果就地更新。
4. `npm run verify-notes` 三线全绿。

## Risks

- **样本量小。** 后台回车只跑了 15 轮（3 次运行 × 5 轮）、切换与会话行各 2–3 次。"后台回车 5/5 发出"是**本次观察**，不是稳定契约；把它当规律会重犯"驱动说发了其实没发"的老错。
- **未隔离的差异会误导。** 与写侧闭环笔记在 `set_value` 与后台回车上的冲突**没有定位到原因**（候选：选中的元素不同、微信版本、token 新鲜度）。在隔离之前，两篇的结论都不能当成对方的否证。
- **探针会碰真机。** 这类探针要真发消息、会短暂抢前台。必须只对**自己**的会话（文件传输助手）跑，且运行时不能有真人会话处于激活态。
- **微信的登录态会被打断。** 本次实测期间微信主窗口消失过一次、重启后停在「进入微信」登录页（用一次前台点击恢复）。任何窗口级实验都要预留"登录态恢复"这一步，并知道它**必须**走前台。
