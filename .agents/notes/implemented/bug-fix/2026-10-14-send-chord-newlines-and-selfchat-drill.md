# Agent Note: 发送和弦、账本记账串与 [test] 演练的同号送达（2026-10-14 晚）

Status: implemented

## Problem

操作者当晚的四条要求，来自同一批现场观感：

1. **回声「处理中」还在。** 读库复核柳毓琳窗口：22:21:54 机器人发出 583 字的回复（`localId=427`，`nl=0`），**1 秒后** 22:22:05 又多一条 `处理中`（`localId=428`）——机器人把自己的回复当成"同号人工输入"回执了。同一形状当天上午在「美女」也出现过（10:19:09 → 10:19:10）。
2. **换行还是失效。** 427 的 583 个字里 `nl=0`；操作者 22:38 的原话是「你检查过你发出来的消息显示吗 我没看到换行」。同一天稍早（`[nl-fix]`、`[nl-blank]` 两条探针，`filehelper` `localId=767/770`）证明过桥的 HTTP 通路**能**带断行——所以问题不是"通路做不到"，而是"这一次走的不是那条通路"。
3. **输入框里堆着多余消息。** 会话列表里 Azzy 那一行挂着 `[草稿]`：92 字的 `[Cyberboss心跳探针 trigger=9428d29c-… nonce=…]`，前面还多一个前导换行——白天一次失败的发送留下的。
4. **`[test]` 应当自动切到同号发送，且自测必须用同号发。** 操作者当天 09:50 已经说过一次：「如果需要端到端测试，请对自己的同号进行做测试并验证」。

第 2 条当天已经有一版修复（[多行正文走桥的 JSON API](2026-10-14-multiline-send-bridge-http.md)），第 1 条当天也有一版修复（[回声账本记账串](2026-10-14-meinv-orphan-ack-echo-ledger.md)）——**两版都在，洞还在**，因为它们的界面没对齐：

- 记账那一版让 `sendWeChatBridgeText` 记 `wireTextFor(text)`,而 `wireTextFor` 回答的是"**如果**走 HTTP 会是原文"。真正发出去的那次如果退回了文件队列（HTTP 不在/超时），上线的是**折叠过的**正文，账本却记着原文 → `SentLedger.matches` 既不相等也不互为前缀 → 自己的回复被判成"操作员手打" → 回一条孤儿 `处理中`。427/428 就是这一次。
- 发送和弦那半：操作者当天把**微信的发送键改成了 Ctrl+Enter（单回车=换行）**。CUA 那套"回车发送"阶梯（零前台窗口消息、新行、发送按钮、`press_key`）全是按"回车即发送"写的：在 Ctrl+Enter 配置下，裸回车只会**插入一个换行**。旧代码的零前台档判据是"输入框内容变了就算发出去"，于是它把"多了一个换行"当成"发成功了"，回复就留在输入框里——正是第 3 条那个草稿的成因。

## Decision

四条各不相同，改动落在四个模块，共用一个不变量：**界面上会看到的东西，必须能从代码里精确回答"它是什么"**。

### 1. 账本记"发送端自报的那串字"（`wechat-bridge/client.js` → `outbound.js`）

`sendText` 的两条通路各自在返回值里带上 `wireText`（HTTP = 原样；文件 = 折叠后的正文）。`sendWeChatBridgeText` 用它记账，不再自己猜；同时把**折叠变体**也记一份（防客户端对尾部空白做归一）。`wireTextFor` 保留，降级为"没有 `wireText` 时的兜底"。

### 2. 发送和弦是一等配置，每一档都必须按它投键（`wechat-cua/client.js`）

- 新 `parseSendChord` / `CYBERBOSS_CUA_SEND_CHORD`（缺省 `enter` = 微信出厂设置；本机 `.env` 设成 `ctrl+enter`）。`sendMessage(..., { sendChord })` 可由调用方覆盖，`wechat-cua/outbound.js` 从 config 透传。
- **零前台窗口消息档只对"纯回车"客户端存在**：Qt 的修饰键状态来自**键盘**，不来自收到的消息——`SendMessageW(VK_CONTROL)` 之后再 `SendMessageW(VK_RETURN)`，本机实测（2026-10-14 晚）`vk=13 modifiers=ctrl` 报成功、输入框**多了一个换行**、什么都没发出去。和弦带修饰键时这条档不是"没用"而是**有害**（它会改动要发的正文），所以直接跳过它，阶梯从能真正投出和弦的那一档开始。
- 和弦由驱动投：`hotkey(keys:["ctrl","enter"], foreground)`（驱动文档：Win32 + 修饰键走 SendInput，带一次短暂前台交换并归还），实测 `✅ Pressed ctrl+enter on pid 44964 via SendInput` → 输入框清空、消息落库。
- **"输入框内容变了"不再算发送成功**：判据统一成 `composerHoldsText()`（容忍结尾换行）。
- 裸换行档（`type_text "\n"`）只在和弦是纯回车时存在；发送按钮档保留为最后一档（与按键配置无关）。

### 3. 发送失败不许把字留在输入框（`wechat-cua/client.js`）

阶梯走完仍未确认时，如果输入框里**就是我们这次要发的字**（含结尾换行），清掉它并记 `clear-unsent-text` 步骤，返回值带 `leftoverCleared`。回复不因此丢失：调用方拿到 `certainNotSent: true` 走既有的延迟重试。既有的"自己的残字识别"（`cua-unsent-text.json`）保留，覆盖"进程没来得及清就死了"的情形。

### 4. `[test]` 演练的送达切到同号会话（`app.js` + config）

`[test]` 早已把**上下文**切进保留会话 `test-session`；这次把**送达**也切走：该轮的回执与回复都发到机器人自己的同号会话（`CYBERBOSS_WECHAT_SELF_CHAT`，缺省取账号自己的 wxid；标签取 `CYBERBOSS_WECHAT_SELF_CHAT_LABEL` 或 CUA 映射）。轮次文本尾部追加一行说明，模型不会承诺"回到这个窗口"。没配同号会话时 `resolveTestDrillRoute()` 返回 `null`，行为与改动前一致。

### 5. 自测脚本用同号发（`scripts/wechat-self-chat-e2e.js`）

探针走**真实的** `sendWeChatBridgeText`（同一份代码、同一条记账），发到 `--from`（缺省 `filehelper`，即**非**同号会话），然后要求：探针本身落进 `from` 且 `nl≥3`；同号会话里出现"一条 `处理中` → 一条含标记的回复（`nl≥2`）"；`from` 里**不得**出现任何回执/回复；静默窗（默认 20s）内同号会话**不得**再出现 `处理中`。判定用 `localId` 单调性，不用时间戳（时间戳会把上一轮遗留的 `处理中` 认成这一轮的，第一次实跑就踩到了）。

## Alternatives considered

- **只让 `SentLedger.matches` 做空白归一（`\s+ → 空格`）再比。** 最强理由：一处改动同时救桥与 CUA 两条路（CUA 比的是预览行，本来就截断）。否决原因：它改的是**判据**，等于对"只是空格/换行不同"的任意行放行；而发送端手上有权威答案（这次到底发了哪串字），记它更小也更准。这条在 [回声账本那篇](2026-10-14-meinv-orphan-ack-echo-ledger.md) 已经否过一次，本轮只是把"权威答案"从 `wireTextFor` 挪到返回值。
- **把发送和弦做成自动探测（发一条只有自己知道的探针，看它送出还是换行）。** 最强理由：不依赖操作者记得改配置，切回 Enter 也不会静默失效。否决原因：探测本身**要么发出一条真消息、要么改动输入框**，两条都产生用户可见副作用；而"配置项 + `.env` 里写死"是零副作用的。和弦答错的症状（字留在输入框、有日志 `clear-unsent-text`）也是可查的。**（当晚实测又给这条加了一层：窗口消息档"试一下就知道"的代价正是往输入框里插一个换行——探测不是免费的。）**
- **让零前台窗口消息档带上修饰键就够（`WM_KEYDOWN VK_CONTROL` + `VK_RETURN`）。** 最强理由：零前台是这条阶梯最贵的性质，保住它等于 Ctrl+Enter 客户端也不用抢前台。否决原因：现场反证——`modifiers=ctrl` 报成功、输入框多一个换行、消息没出去（Qt 从键盘读修饰键状态）。留着它、指望它偶尔生效，等于每次发送都往正文里塞一个换行。
- **`[test]` 的送达不切走，只在回执里带一句"这是演练"。** 最强理由：不动路由，改动最小，操作者仍在原窗口看到答复。否决原因：这正是被要求改掉的东西——演练写在真实会话里，对方（或操作者本人日后回看）会看到一段凭空出现的问答；而且"回执在原窗口、回复在同号"会让原窗口留一条孤儿 `处理中`，与第 1 条冲突。
- **同号送达只改回复、不改回执。** 最强理由：回执留在来源窗口，操作者立刻知道"机器人听到了"。否决原因：孤儿 `处理中` 就是操作者当晚在投诉的形状之一，不能再制造。
- **把输入框里的残留一律自动清掉（含非我们写的字）。** 最强理由：操作者看到的就是"输入框干净"。否决原因：输入框是**人的**工作区，人可能正在打字；清掉别人未发出的字是不可恢复的破坏。只清"确认是我们这次要发的字"。
- **失败后仍把字留在输入框（原行为），靠下一次发送前的 `clear-leftover` 收尾。** 最强理由：字还在，说明"这条还没发出去"，天然的重试锚点；而且已有 `clear-leftover` 与 `send-stranded-draft` 两条既有机制。否决原因：操作者的第三条要求就是别再堆；且残留会让**下一次**发送先撞"输入框非空"守卫，链路更脆。响应改成"失败即清 + `certainNotSent`"，重试由延迟队列负责。

## Consequences

- **收益**：账号自己的回复不再被回执（同一批现场证据：修复前 427→428，修复后探针 `localId 83→84 / 85→86` 静默窗内无孤儿）；Ctrl+Enter 配置下 CUA 发送能真正送出去，而不是"报成功、字还在"；失败的发送不再给操作者留残字；`[test]` 演练的整轮只在同号会话里出现，`scripts/wechat-self-chat-e2e.js` 把这三条变成可重复的一条命令。
- **代价**：发送路径多一个配置项（`CYBERBOSS_CUA_SEND_CHORD`），配错的表现是"字留在输入框 + 日志里 `clear-unsent-text`"，不是静默；`[test]` 的回复不再回到来源窗口，操作者要改看同号会话（这是要求本身）；账本多记一份折叠变体（多一次 `record`，无外部可见影响）。
- **未做**：桥侧仍不校验"HTTP 发出的正文与本地文本逐字相同"（仍靠 `sends.jsonl` + 库回读）；`weflow-uia`（已退役的 UIA 桥）那条 provider 分支没同步和弦逻辑——它复用的是同一套 CUA 客户端，但走的是另一条 HTTP 桥，本轮没有为它做验证；`scripts/windows/sendmessage-key.ps1` 的 `-Modifiers` 参数保留（它对 Qt 无效，已在函数注释里写明，避免有人再把它当解法）。

## Verification

- **单测**：`test/wechat-bridge-client.test.js` 15/15（新增"客户端自报 wireText"与"折叠降级按折叠串记账"两例）；`test/wechat-cua-client.test.js` 22/22（其中 `test_our_own_unsent_leftover_is_cleared_before_the_next_attempt` 改成"失败当次就清干净"）；新 `test/wechat-cua-send-chord.test.js` 3/3（和弦投键、只加换行的档不采信、失败清空、`parseSendChord`）；`test/weflow-inbox.test.js` 99/99（新增 `[test]` 路由与其对照两例）。
- **`npm run check`** 绿。
- **活体（同号自测，两轮）**：`node scripts/wechat-self-chat-e2e.js` → 探针 `filehelper localId=774 nl=3`；同号会话 `localId=85 处理中` → `localId=86` 回复（`nl=2`："标记 / 当前时间 / 收到"）；`filehelper` 无任何回执或回复；20s 静默窗内同号会话无第二条 `处理中`。六项 checks 全 true。
- **活体（CUA 发送档，真机）**：`node scripts/wechat-background-send.js "文件传输助手" "[test] CUA 和弦自检 …"` → `send(hotkey:ctrl+enter)` 报 `✅ Pressed ctrl+enter … via SendInput`，输入框清空；库回读 `filehelper localId=775`（05:46:08）。同一探针被机器人听到，回执与回复都落在同号会话（`localId=87 处理中` → `88 「收到，Ctrl+Enter 发送正常」`），**回复之后没有第二条 `处理中`**。
  - 反证：先用旧写法（窗口消息 + `-Modifiers ctrl`）跑同一条探针 → 报成功但输入框留下 `"\n[test] …"`，库回读**没有**这条消息。这条负例就是"零前台窗口消息档送不出和弦、而且会改动正文"的现场证据。
- **现场清理**：`scripts/cua-rescue-draft.js Azzy --clear` 清掉那条 92 字心跳探针草稿（清后复读 0 字）；`Ally / 文件传输助手 / 柳毓琳 / 美女` 四个会话的输入框复读均为空。
- **重启方式**：按 [meinv 那篇](2026-10-14-meinv-orphan-ack-echo-ledger.md) 的运维坑，走计划任务 `tmp/svc-restart-once4.cmd` 重启（PID 9304，23:35:50 起），不从 agent 会话里直接 Start-Process。首次重启（23:32）卡在 `bootstrap ok` 之前、无日志无 reader 子进程；同一命令再跑一次即正常，判据是日志里 `bootstrap ok` + `wechat-db inbox enabled` + `reader started`。

## 相关

- [多行正文走桥的 JSON API](2026-10-14-multiline-send-bridge-http.md)：本篇把它的记账口径从"按形状预判"改成"按发送端自报"，其余（按形状选通路、降级要出声）不变。
- [回声账本记账串](2026-10-14-meinv-orphan-ack-echo-ledger.md)：同一不变量的出处；本篇补齐"降级到文件队列"那半。
- [零前台发送阶梯](../../implemented/feature/2026-10-12-wechat-background-send.md) 与 [CUA 写侧闭环](../../implemented/feature/2026-10-01-cua-wechat-write-loop.md)：发送和弦改动落在它们的阶梯上。
- [同号会话作为验证/通知目标](../../implemented/bug-fix/2026-10-08-pending-inbound-stale-replay-loop.md)：`[test]` 送达切同号是这条规则的延伸。
- [每窗口固定会话](../../proposed/feature/2026-09-17-dsh-fixed-per-window-sessions.md)：`test-session` 的出处。
