# Agent Note: CUA 关掉，azzy 不再是服务可操作对象

Status: implemented

## Problem

2026-10-16 上午用户报「为什么又用 cua 操作 azzy 的账号了」。不需要复现——账本里就写着：

`~/.cyberboss/cyberboss-watchdog-canary.json` 的 `urgentAttempts` 尾部三条，按时间顺序：

```
wechat-cua did not dispatch the canary trigger
no conversation row matching "Ally" in the chat list
could not open "Ally" (foreground click refused: {"failed":false,"route":"global_input","mode":"foreground","effect":"unverifiable"})
```

后两条是 **CUA writer** 的报错，内容却是「这个客户端的会话列表里没有 Ally 那一行」——说明驱动停在了**另一个账号**的实例上。本机桌面上同时登录两个微信：Ally = `wxid_ty69l7hjiqt012`、Azzy = `wxid_s3178hwvzsl922`，两个实例是**同一个 `Weixin.exe`**。

为什么会走到 CUA：三条各自都合理、合起来出事的规则。

1. `.env` 里 `CYBERBOSS_ENABLE_WECHAT_CUA=true` —— CUA 写侧开着。
2. 心跳 canary 的回执按开关选传输（`src/integrations/weflow-heartbeat-canary.js`）：CUA 开着就用 `provider="wechat-cua"`。
3. 通道适配器把桌面 provider 改派给注入桥（`CYBERBOSS_WECHAT_SEND_BACKEND=bridge`，见[桥发送后端](../feature/2026-10-13-wechat-bridge-send-backend.md)），**但**桥拒绝「按显示名寻址」的发送（`BRIDGE_BAD_RECIPIENT`），而这条被刻意保留为回退到 CUA（`src/adapters/channel/weixin/index.js`）。canary 的回执恰好是 label 寻址。

于是链路是：canary → 桥（拒绝 label）→ CUA（按**窗口**操作）→ `findWeChatWindow`（标题 + `app_name` + 结构分/面积）→ **两个实例都是 `Weixin.exe`，窗口记录里没有账号** → 落到 Azzy 那个实例。

还有一圈配置把 Azzy 留在服务里：`CYBERBOSS_WECHAT_CUA_ALLOW_PEERS`、`CYBERBOSS_CUA_CHAT_BY_TALKER`、`CYBERBOSS_WECHAT_DB_INBOX_CHATS`、`CYBERBOSS_WEFLOW_ALLOWED_TALKERS` 都含 Azzy，而且 **canary 的目标就是它**（`CYBERBOSS_WEFLOW_CANARY_CHAT=wxid_s3178hwvzsl922`）。

结论：「关掉 CUA」当时只是一个**默认不选它**的偏好，不是一道闸 —— 任何回退都能把它拉起来。这是本次事故缺的那一半。

## Decision

### 1. CUA 是一个真开关（`must`）

- `.env`：`CYBERBOSS_ENABLE_WECHAT_CUA=false`、`CYBERBOSS_ENABLE_WECHAT_CUA_INBOX=false`；驱动守护进程停掉（`cua-driver stop`，0.31.0）。
- `sendWeChatCuaText`（`src/integrations/wechat-cua/outbound.js`）**进来先看开关**：`config.wechatCuaEnabled !== true` → 抛 `CUA_DISABLED`（`deliveryUncertain = false`），发生在 session、窗口与任何击键之前。开关关闭后，回退（`BRIDGE_BAD_RECIPIENT -> Cua`、看门狗修复、canary）都拉不起它。
- `findWeChatWindow`（`src/integrations/wechat-cua/client.js`）：候选窗口**跨越多个客户端进程**时拒绝选择，抛 `CUA_WINDOW_AMBIGUOUS` 并列出候选 `pid`/标题；只有显式 `CYBERBOSS_CUA_WINDOW_PID` 才允许挑。理由：窗口记录里没有账号，两个实例就是两个账号——挑不到比挑错便宜。这同时关掉了[找窗只认客户端二进制](2026-10-14-wechat-window-picker-prefers-client-binary.md)留下的那个洞（同一二进制的多开）。
- 前台守卫不再为「CUA 关着」的进程预热（`warmUpCuaForegroundGuard`）：DB 读者的两条点击路径本来就以 `wechatCuaEnabled` 为前置，CUA 关闭时没有任何前台投递需要守卫。

### 2. azzy 不是可操作对象，是名单（`never`）

新键 `CYBERBOSS_WECHAT_DENY_TARGETS`（`wxid` 或显示名，大小写/空格无关；与 `CYBERBOSS_WECHAT_BRIDGE_DENY_WXIDS` **取并集**，两半不会漂移）。命中即在四个入口被拒（实现：`src/core/target-denylist.js`）：

| 入口 | 行为 |
| --- | --- |
| DB 收件范围 `wechatDbInboxChats` | 过滤掉；启动日志打印 `denied targets removed from scope ... dropped=[...]` |
| CUA 允许对端 `wechatCuaAllowPeers` | 同上（CUA 将来重开也不会把会话放回来） |
| canary 目标 `weflowCanaryChat` | **启动即抛** `CANARY_TALKER_DENIED`：探针不许指着已移出服务的账号 |
| 所有出站发送 | `sendTextChunks` 顶部那道闸 → `WECHAT_TARGET_DENIED`，硬失败、不回退、不改派 |

`.env` 同步：Azzy 从 CUA 允许对端、CUA 会话映射、DB 收件范围、`WEFLOW_ALLOWED_TALKERS` 全部移除；canary 目标改到 `filehelper`（文件传输助手，满足 2026-09-28 那篇的「三条约束」：不是通知目标、不在 WeFlow 收件箱、且读者在读它）。

## Testing

- `node test/target-denylist.test.js`（新，6 条）：解析与去重、空值不当通配、大小写与空格、按任一字段匹配、过滤要报告 `dropped`、命中是 `WECHAT_TARGET_DENIED` + `deliveryUncertain=false`、canary 命中 `CANARY_TALKER_DENIED`。
- `node test/wechat-cua-window.test.js`（+2）：两个客户端进程 → `CUA_WINDOW_AMBIGUOUS` 且消息里列出两个 pid；显式 `CYBERBOSS_CUA_WINDOW_PID` → 只留那一个（`candidates=1`）。既有 4 条不变。
- `node test/wechat-cua-outbound.test.js`（+2）：开关关闭 → `CUA_DISABLED` 且假客户端 `sent` 为空；deny 命中的 wxid 与 label 两种写法都拒、`sent` 为空。顺手把 `main()` 改成 `await` 全部用例——原来不 await，失败只打一行 warning 然后 exit 0（假绿）。
- 回归全绿：`weflow-inbox` / `doctor-probes` / `shared-account-send` / `deferred-reply-retry-policy` / `wechat-bridge-account-pin` / `wechat-cua-envelope` / `wechat-cua-window-rebind`；`npm run check` 过（新模块已进清单）。
- **真机证据（2026-10-16 07:46 重启后，`cyberboss.service.20261016-074644.out.log`）**：
  `[cyberboss] wechatCua=disabled`；`wechat-db inbox enabled chats=["wxid_ubo0cy5xh4px22","wxid_6r2qv9w2hgth22","filehelper","wxid_ty69l7hjiqt012"]`（Azzy 已不在范围）；`cua-driver status` = `Cua Driver daemon is not running`，且没有 `cua-driver` 进程。
- 未验证：没有等一轮真实 canary 走完（它仍因退役的 WeFlow 栈报 `canary_http_error`，见下面「未覆盖」）。

## Alternatives considered

- **只改 `.env` 两个开关，不动代码**。最强理由：零风险、可回滚、当场生效。否掉的原因：这次事故的定义就是「开关关着也能被回退拉起来」——写侧根本不在自己的开关后面；只改 `.env` 等于把同一个洞留着，下次换个回退再演一遍。
- **CUA 留着，改成「按账号挑窗」**。最强理由：CUA 是这个项目花了两周才跑顺的写侧，直接关掉等于丢掉 `wechat-cua` 通道的全部能力（媒体、点消息、自聊演练）。否掉的原因：窗口记录里**没有账号**，能读账号的只有注入桥的原生身份读取（`read_login_profile`，Python 侧），把它接进 CUA 挑窗是一条新的跨语言依赖；而本部署的写侧已经切到注入桥（[桥发送后端](../feature/2026-10-13-wechat-bridge-send-backend.md)），CUA 只剩回退与点击类增强——为一个回退引入身份依赖不值得。多实例直接拒绝是同一目标的更便宜版本。
- **只把 Azzy 从各名单里删掉（配置层），不加名单机制**。最强理由：改动最小，且「名单里没有它」本来就等于「它不在服务范围内」。否掉的原因：一次 `.env` 编辑不是不变量——为了验证某个现象把它加回去是最自然的动作，而失败会静默（服务照常跑，只是又开始操作那个账号）。用户要的是「azzy 不作为服务可操作对象」，那就得是一条判定，不是一份记得住的清单。
- **deny 命中记为「可重试的暂缓」而不是确定失败**。最强理由：暂缓会进延迟重试队列，人工把名单改回来以后，那些回复还能补发出去，不丢件。否掉的原因：等待不会让一个被移出服务的账号变成允许对象；暂缓只会让管线一直重试一个不该被操作的目标，把「响亮的拒绝」变成「安静的循环」。
- **连驱动本体一起卸掉（`cua-driver autostart disable` + 卸载）**。最强理由：最彻底，连误调用的可能性都没有。否掉的原因：开机自启任务的删除需要管理员（实测 `Access is denied`），此刻做不到；而且操作者可能还要用它跑只读探针。既然写侧已经在自己的开关后面、收件侧也不再启动它，留一个空闲守护进程的风险面是可接受的——这一点如实记在这里，不假装已经清干净。
- **把 `findWeChatWindow` 的多实例规则放宽成「面积最大的那个」**。最强理由：现实里主窗口通常更大，能继续自动工作。否掉的原因：那正是本次的选择依据，也就是掷硬币——两个实例的窗口尺寸取决于上次最小化/还原，不是身份。

## Consequences

- 收益：**「CUA 操作了哪个账号」不再取决于挑窗的运气**。写侧在开关后面（`CUA_DISABLED`），挑窗在多实例时直接拒绝（`CUA_WINDOW_AMBIGUOUS`），deny 名单在四个入口拦（`WECHAT_TARGET_DENIED` / `CANARY_TALKER_DENIED`）——错账号发送从「静默」变成「三条互不依赖的失败」。
- 收益：多实例桌面上，CUA 写侧默认**不可用**——这是刻意的代价，换来「宁可不发也不操作别人的账号」；要恢复自动发送，操作者必须显式 pin `CYBERBOSS_CUA_WINDOW_PID`。
- 代价：CUA 通道整体退场，`CYBERBOSS_WECHAT_CUA_ALLOW_PEERS` / `CUA_CHAT_BY_TALKER` / 前台守卫 这一整套现在只剩「将来重开时的骨架」。媒体发送、点消息、自聊演练这些走 CUA 的增强能力在当前部署下不可用（DB 读者的图片升级/视频点开也随 `wechatCuaEnabled=false` 一起停）。
- 代价：canary 目标换到 `filehelper`，需要它继续留在 DB 收件范围内（读者要能观察到探针），所以收件范围里保留了一个非真人会话——这是探针的可观察性要求，不是漏配。
- 未覆盖：`cua-driver-serve` 的**登录自启任务仍在**（删它要管理员权限）。它只会在登录时拉起一个空闲守护进程；bot 侧已无从使用它（写侧拒绝、CUA 收件关、`ensureDriverRunning` 只在 CUA 收件启用路径上）。要彻底清掉，需要一次管理员会话跑 `cua-driver autostart disable`。
- 未覆盖：心跳 canary 本身仍不健康（`canary_http_error`，WeFlow/UIA 栈已退役），看门狗会按预算继续 `FullRestart` 修复。本次只把它从「指着 Azzy」改到「指着文件传输助手」，没有修 canary 与退役栈的失配——那是另一件事。
- 未覆盖：`/azzy` 这条「把发信源切到小号」的命令（`src/integrations/weflow-outbound.js` 的 `CONTROL_COMMANDS`）没有动。它改的是**已退役**的 WeFlow UIA 桥（8766/8776 无人监听，看门狗也已跳过 `Ensure-AzzySource`），不构成操作 Azzy 的路径；但它是一处遗留的「azzy 仍在协议里」的痕迹，将来清理通道协议时应一并删。
- 2026-10-17 **部分被取代**：[Azzy 可以当聊天对端，但不能当操作身份](2026-10-17-azzy-as-peer-not-as-identity.md) —— 两处名单清空、Azzy 回到 DB 收件范围，好让「从 Azzy 发给 Ally」的消息重新被读被回；「不许以 Azzy 身份操作」改由桥 pin + 发送侧身份闸门 + CUA 关闭三条独立机制保证。本篇其余结论（CUA 硬开关、多实例拒绝挑窗、名单机制本身的存在与语义）仍然有效。
