# Agent Note: 微信发送后端切到注入桥（不经输入框、不抢前台）

Status: implemented

## Problem

机器人的桌面发送走 CUA：写输入框 + 派发 Return。代价有三条，都在本会话实测过：

1. **必须占用输入框**：发送前要清空、写入、再派发回车；输入框里已有草稿时会直接拒发（`the message box already holds unsent text`）。
2. **窗口不能最小化**：窗口最小化时 `WM_KEYDOWN` 被吞掉，只能靠 `ShowWindow(SW_RESTORE)` + 真实点击让 Qt 拿到焦点，于是**一次发送就是一次前台切换**——用户正在打字时会被打断。
3. **慢且脆**：单条实测 ~15 秒（`cua send slow ... totalMs=14729`），且判据（预览行）会假阴性。

而 `tools/jqr/wx_hook_bridge` 的 DLL 注入微信进程后是**进程内直发**：不碰输入框、不碰键盘、不激活窗口，也因此在窗口最小化时同样可用。

## Decision

新增桥后端，与 CUA 后端并存、按后端开关选择：

| 文件 | 作用 |
| --- | --- |
| [`src/integrations/wechat-bridge/client.js`](../../../src/integrations/wechat-bridge/client.js) | 文件队列协议客户端：写 `bridge/outbox/next.txt`（`seq \t 1 \t wxid \t 正文`，UTF-8 无 BOM），轮询 `bridge/control/result_<seq>.json`；含心跳新鲜度探测 `probeBridge()` |
| [`src/integrations/wechat-bridge/outbound.js`](../../../src/integrations/wechat-bridge/outbound.js) | `sendWeChatBridgeText()`，**镜像 `sendWeChatCuaText` 的契约**（同一套 `dispatched/verified/localId/chat` 词汇 + 同一份 ledger 回显记账） |
| [`src/adapters/channel/weixin/index.js`](../../../src/adapters/channel/weixin/index.js) | 新增 `provider === "wechat-bridge"` 分支；`CYBERBOSS_WECHAT_SEND_BACKEND=bridge` 时默认走它 |
| [`test/wechat-bridge-client.test.js`](../../../test/wechat-bridge-client.test.js) | 6 条协议测试（行格式、字段折叠、超时、心跳缺失/过期、未注入即报错、ledger 记账） |

**事故与修复（2026-10-13 当晚，操作者报告"错误的发送给别的微信号"）**

- **现象**：手机端出现一个名为「微信用户」的会话，里面有机器人的「处理中」和「收到 收到 收到」。
- **证据链**：本地库（解密缓存 `message_0.db`）显示同一时刻的消息落在 **`Msg_dc86…`（键名 `美女`）** 与 **`Msg_eb7e…`（键名 `文件传输助手`）**；而 `Name2Id` 同时存在 `filehelper`（`Msg_9e20f4…`）与 `文件传输助手`（`Msg_eb7e…`）**两个不同会话**。对照实验：`to="filehelper"` 正确落到 filehelper 表，`to="文件传输助手"` 正确落到另一个表 —— 桥按**客户端存的会话键**寻址是正常的。
- **根因**：机器人的收件人来自"显示名/标签"（如同伴白名单里的名字、读库器给出的 talker 键）。CUA 按**可见会话名**导航，语义正确；桥按**内部键**寻址，同一个字符串可能指向另一个会话 ⇒ 消息落到操作者不认识的会话（手机上显示为「微信用户」）。
- **修复**：桥**只接受 id 形状的收件人**（`wxid_*` / `filehelper` / `*@chatroom` / `*@openim` / `gh_*` / 纯数字），其余抛 `BRIDGE_BAD_RECIPIENT`；适配器对**这一类错误一律改走 CUA**（并在日志写明 `bridge skipped (BRIDGE_BAD_RECIPIENT) -> cua driver recipient=…`）。`BRIDGE_UNAVAILABLE` 仍按原策略（默认抛错，需显式 opt-in 才回退）。
- **影响面**：id 寻址的会话（`filehelper`、`wxid_*` 联系人）继续享受桥的 130 ms 无前台发送；标签寻址的会话回到 CUA（有前台代价，但不会发错人）。

- **修复（第二版，默认全走桥）**：桥在写入 outbox **之前**先把收件人解析成 wxid —— `contact.db`（读库器解密出的联系人库）里 `remark` / `nick_name` / `alias` 三者之一唯一命中即用其 `username`；命中不唯一或查不到才抛 `BRIDGE_BAD_RECIPIENT`（此时由适配器改走 CUA，属于**异常兜底**而非默认）。实测解析：`美女`→`wxid_6r2qv9w2hgth22`、`柳毓琳`→`wxid_ubo0cy5xh4px22`、`Azzy`→`wxid_s3178hwvzsl922`、`Ally`→`wxid_ty69l7hjiqt012`、`文件传输助手`→`filehelper`。解析结果缓存 60 s，避免每条消息读库。
- **影响面**：id 与可解析标签**都走桥**（130–220 ms、不抢前台）；只有"查不到/重名"的收件人才回 CUA。
- **另一层保险**：`isRecipientId()` + 解析后的 id 校验仍在，解析不出时**一个字节都不会写进 outbox**。

- **事故二：机器人自问自答（"处理中"回声，2026-10-13 深夜）**
  - **现象**：机器人发出「收到」后立刻又对自己的这条回了「处理中」。
  - **根因**：回声判定读的是 **`sharedLedger`**（`app.js` 把 `ledger: sharedLedger` 传给 db worker 与 Cua 收件源）；而桥的实现把回显记进了 `messageLedger`（另一个 store 对象），并且默认值是错的（`messageLedger = sharedLedger` 会被显式传入的 `null`/别对象覆盖）⇒ **没有任何一处记上** ⇒ 读库器把机器人自己的消息当新消息。
  - **修复**：与 CUA 完全对齐 —— 签名改成 `messageLedger = null, ledger = sharedLedger`，**始终记进 `ledger`**；并且**两个键都记**（解析后的会话键 + 原始收件人），因为 db 读库器用 `peer = displayName || chatUsername` 查、Cua 收件源用会话标签查。
  - **验证**：`sharedLedger.matches('filehelper', text)` / `matches('wxid_ubo0cy5xh4px22', text)` / `matches('柳毓琳', text)` **全部 true**。

**关键设计取舍**

- **后端开关接管所有"桌面发送"**：`CYBERBOSS_WECHAT_SEND_BACKEND=bridge` 时，`wechat-cua` / `wechat-db` / 空 provider **一律改由桥驱动**。原因是开关选的是"跟本地客户端说话的**驱动**"，不是"发什么消息"；而实测有 4 个调用点**显式传** provider 绕过默认值——入站回执（`wechat-db/inbox.js`）、自检轮询（`system-checkin-poller.js`）、CUA 收件侧（`wechat-cua/inbox.js`）、以及 `core/app.js` 的一处。不接管它们的话，回复走了桥、**回执仍走 CUA**，用户仍会看到前台被抢（2026-10-13 实测）。非桌面 provider（如官方 iLink API）原样透传。
- **回显必须记账**：`messageLedger.record(chat, content)` 与 CUA 完全一致。不记的话，入站读库器会把我们自己的消息当成新消息，机器人会自问自答（CUA 路径上 2026-10-02 实测过）。
- **默认不回退**：桥不可用时抛 `BRIDGE_UNAVAILABLE`，而不是悄悄退回 CUA —— 退回等于把"抢前台"又放回来。要用回退必须显式设 `CYBERBOSS_WECHAT_BRIDGE_FALLBACK_CUA=1`。
- **`verified` 的语义**：CUA 的 `verified` 来自预览行；桥没有预览行，worker 只在**客户端自己的发送调用返回成功**时写 `ok:true`，所以这里的 `verified` = 客户端侧确认，不是服务端回执。
- **`localId` 为空**：文件协议不回传消息库 id，宁可为空也不编。

## Alternatives considered

1. **继续修 CUA 路径**：本会话已修过三处（参数形状、快照 token 规则、窗口最小化），能发、但"必须前台"是**结构性的**（Qt 需要焦点才能收按键），修不掉。已否决。
2. **用 `PostMessage` 直接把文本塞进 Qt 控件**：绕开焦点但仍要定位控件、要处理编码与消息边界，且不改变"依赖 UI"这一根本约束。已否决。
3. **改写上线字节（hook 补丁）**：本会话在 4.1.11.55 上做了八类改写实验（序列化副本 / 任务副本 / 消息对象字段 / 缩短正文），**上线内容一律不变**；且 4.1.9.23 的偏移移植需要另一套环境验证。已否决（改用官方注入路径）。
4. **始终注入但不做后端开关**：一旦注入器没起来，机器人会整条链路不可用。已否决（保留 CUA 作为显式回退选项）。
5. **自己做 `CreateRemoteThread` 注入**：桥的注入器已经处理了 UI 线程钩子回退、DLL 时间戳副本、worker 交接锁，重造没有收益。已否决。

## Consequences

**收益（实测）**

- 单条发送 **130 ms**（CUA 路径 ~15 000 ms）。
- 发送**不改变前台窗口**：连续取样 `GetForegroundWindow()`，前后一致（2026-10-13 两次，注入方式确认为 `method=remote_thread`，桥原生代码里零个窗口激活 API）。
- 微信窗口最小化时也能发（不需要恢复窗口）。
- 输入框里有没有草稿都不影响（根本不碰输入框）。

**代价 / 风险**

- **依赖注入存活**：微信每次重启后必须重新注入；`probeBridge()` 用心跳新鲜度（默认 15 s）挡住"看似在跑其实死了"的情况。
- **注入是特权操作**：向客户端进程加载 DLL，被杀软/风控盯上的概率高于纯 UI 自动化。
- **客户端重启后首次注入可能打到旧进程**：实测注入器会自己挑"窗口所有者"（日志里的 `Target: pid=...` 可能不同于 `--pid`），旧进程退出后就假死。**每次重启后都要用一次真实发送验证**。
- **`verified` 弱于 CUA**：桥只给客户端侧成功，没有"消息已到服务端"的证明。
- 桥的上游版本对应 4.1.9.23；升版本即失效（因此配套做了 [禁用微信自动更新](../process/2026-10-13-wechat-update-suppression.md)）。

## 复现

```sh
# 1. 注入（每次微信重启后都要做；保持注入器进程存活）
cd tools/jqr/wx_hook_bridge
python python/tools/inject_bridge.py --pid <WeChat PID>

# 2. 验证
node -e "require('./src/integrations/wechat-bridge/outbound').sendWeChatBridgeText({},{text:'E2E-1',talker:'filehelper'}).then(r=>console.log(r))"

# 3. 让机器人走桥
#    .env: CYBERBOSS_WECHAT_SEND_BACKEND=bridge   （重启机器人生效）

# 4. 单测
node --test test/wechat-bridge-client.test.js
```
