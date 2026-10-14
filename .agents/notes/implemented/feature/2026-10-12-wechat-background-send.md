# Agent Note: 微信零前台发送（同步窗口消息，不需要注入）

Status: implemented

## Problem

桌面写侧只剩 CUA 一条路，而它的代价结构已经量过：**每次发送要付一次前台抢行（~125ms）、每次切换会话要付一次前台激活（150–300ms）**，且"后台档"在驱动层是 best-effort —— `effect` 永远 `unverifiable`（见 [Cua 的后台投递不可验证](../../proposed/bug-fix/2026-10-06-cua-background-delivery-unverifiable.md)）。多租户下还要为每个租户维持一个前台窗口。

围绕这个限制，此前投入了大量逆向侦察（见 [微信 4.1.11.55 写侧改走 DLL 注入 Hook](../../rejected/architecture/2026-10-10-weixin-dll-hook-write-path.md)），默认假设是"零前台发送必须靠注入 hook DLL、调用客户端自己的发送函数"。

**这个假设没有被验证过**：项目此前只测过**驱动级**后台投递（后台 `type_text`、后台 Return），没有测过**同步窗口消息**。

## Decision

零前台发送 = 两步，都不需要前台，也不需要注入：

1. **写输入框**：UIA `set_value`（`ValuePattern.SetValue`）—— 后台可写，实测 `.env` 默认路径即可用。
2. **发送**：对微信**顶层窗口**发一条**同步**窗口消息 `SendMessageW(hwnd, WM_KEYDOWN/WM_KEYUP, VK_RETURN)`。

为什么第 2 步有效：微信 4.x 是**单 HWND 的 Qt 窗口**（输入框不是独立 HWND），`SendMessageW` 把按键直接投给窗口过程，Qt 再按**自己的焦点状态**把它派发给当前焦点控件 —— 这条路径**不检查窗口是否前台**。这与驱动级的后台点击/后台 Return 是不同机制，所以前者被忽略、后者生效。

### 实测证据（2026-10-12，微信 4.1.11.55）

| 证据 | 内容 |
| --- | --- |
| 前台状态 | 发送时 `GetForegroundWindow() != 微信 hwnd`（脚本回显 `wechat_foreground=False`） |
| 进程内观测 | 挂钩点 `0x657a00`（protobuf 序列化核心）抓到 `SendMsgRequestNew` 的序列化字节，正文与收件人逐字节匹配（`HOOKTEST-SM-1`、`BG-SEND-TEST-1`、`BG-SEND-TEST-2`） |
| 会话核对 | 消息出现在会话里（`readConversation`） |
| 端到端 | `node scripts/wechat-background-send.js "文件传输助手" "BG-SEND-TEST-2"` → `write(background) ✅` → `send: vk=13 wechat_foreground=False` → `VERDICT: sent (composer is empty)` |

### 落地文件

| 文件 | 作用 |
| --- | --- |
| `scripts/wechat-background-send.js` | 端到端命令：写输入框（后台）→ 同步消息发送 → 用"输入框是否清空"判定 |
| `scripts/windows/sendmessage-key.ps1` | `SendMessageW` 发送单个按键（参数名不是 `-Pid`：`$PID` 是 PowerShell 只读自动变量） |
| `scripts/wechat-hook-observe.js` | 出站观测器（可选验证手段）：挂 `0x657a00`，按 vtable 识别 `SendMsgRequestNew` 并记录字节 |

## Alternatives considered

1. **注入 hook DLL，调用客户端自己的发送函数。** 侦察已做到：发送链 = `0x3815xxx` 场景族 → `0x30d6b0`（vtable `0x85597b8` 的 slot `+0x28`）→ `StartTask_A` → mars 序列化。**放弃原因**：发送场景由**协程状态机**驱动（`0x17df8a0` 引用 "Begin StartSendMessageSyncStage"），且场景 vtable 在文件里**零静态引用**（代码段与数据段都没有），说明 vtable 是运行时从注册表解析的 —— 也就是**无法构造一个场景**，只能"借"客户端的流程；而借流程仍要有一条在途消息当载体，做不到"自己发起"。成本还很高（每个版本要重新标定）。
2. **驱动后台点击发送按钮（UIA Invoke）。** 实测：驱动回 `✅ Performed UIA Invoke`，但**输入框内容不清空、出站账本零记录** —— 微信忽略它。放弃。
3. **`PostMessage`（异步）投递 Return。** 异步消息排在焦点模型之后，同样被忽略。放弃。
4. **自建 protobuf 请求 + 直接提交。** 线格式已完整解出（`SendMsgRequestNew`：field2.message{field1.message{field1=收件人}, field2=正文, field3=1(文本), field4/5 序号, field6=<msgsource>…}），但提交侧缺"最小可提交单元"：`Req2Buf`（`0x284da90`）的四个参数里没有任务对象（arg3 是模块/MUI 信息）。继续往下挖的成本与收益不匹配，被同步消息方案取代。

## 接入机器人（2026-10-12）

`src/integrations/wechat-cua/client.js` 的 `deliverReturn()` 里新增**第一档** `background-window-message`：

- 顺序：**先**同步窗口消息 → 失败（helper 跑不起来、窗口不可达）才回落到原来的前景阶梯（newline → 发送按钮 → press_key）。判定仍以"输入框是否清空 / 预览行是否出现"为准，不采信任何一档的自我报告。
- 开关：`CYBERBOSS_CUA_WINDOW_MESSAGE=off` 关掉该档；`CUA_WINDOW_MESSAGE_HELPER` 覆盖 helper 脚本路径。
- 注入点：会话对象上的 `session.sendReturnViaWindowMessage(pid)`，与既有的 `session.windowMinimized` / `session.restoreMinimized` 同一套注入风格。

测试：`test/wechat-cua-client.test.js` 新增两条（**优先零前台**：断言 `via === "background-window-message"` 且全程没有任何 `delivery_mode: "foreground"` 调用；**失败回落**：helper 不可用时必须仍由前景阶梯把消息发出去）。测试用的脚本化会话**显式声明该档不存在**，否则它们会去 spawn 一个真实 PowerShell。

实测（走客户端自己的 `sendMessage`）：

```
ok: true | verified: true | verify: preview row: "INTEGRATED-1"
  send  14993ms  background-window-message  {"route":"window-message","mode":"background","effect":"background"}
```

遗留：`open`（切换会话）仍是前景档（`route: global_input`, `mode: foreground`），零前台目前覆盖"在已打开的会话里发送"。

## Consequences

**收益**

- 发送不再抢前台：机器人可以在用户继续用电脑的同时发消息。
- 不需要注入、不需要改目标进程内存、不需要随版本重新标定偏移。
- 与现有 CUA 读取路径共用同一套窗口/元素定位，改动面小。

**代价与限制（必须知道）**

- **切换会话仍要一次前台点击**（`ensureConversation` 走驱动前台路线）。零前台目前覆盖"在已打开的会话里发送"。
- **输入框必须为空**：脚本遇到残留草稿会直接拒绝（`composer already holds …`），避免覆盖别人未发出的内容。
- 同步消息按 **Qt 的焦点状态**派发：如果焦点在搜索框等其它控件，Return 会落到那里而不是输入框。所以"先写输入框再发送"这个顺序是必要的，不能只发 Return。
- 按键是 `VK_RETURN`（13）；`sendmessage-key.ps1` 支持任意 `-Vk`，其它按键组合尚未验证。
- 窗口最小化时的行为未测（当前用例都是可见窗口）。
