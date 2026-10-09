# Agent Note: 三条自检工具从退役的 UIA 桥改走 CUA 写侧

Status: implemented

## Problem

`wechat-db 入站 + CUA 写侧` 切换后，**8776 的 WeFlow UIA 桥不再由服务启动**（日志 `WeFlow UIA bridge skipped`，端口无人监听），但自检工具仍在往它发：

| 工具 | 发送点 | 当时的现状 |
|---|---|---|
| 心跳金丝雀 runner `scripts/cyberboss-watchdog-canary.js` | `POST ${bridgeBaseUrl}/api/send` | 270ms `CANARY_REQUEST_FAILED: fetch failed` |
| 修复验证 `scripts/repair-verify.js` | `POST ${bridge}/api/send` | 同族失败 |
| 重启通知派发 `scripts/cyberboss-watchdog-restart-notification.js` | `sendWeFlowUiaText` | `retained action=uncertain_pending error=fetch failed` |

后果：这台机器**没有可用的端到端自检**——金丝雀被按"未部署"关掉（见[看门狗那条笔记](../process/2026-10-08-watchdog-legacy-components-vs-cua-stack.md)），修复工契约里的 `repair-verify` 也发不出去，只剩生产流量本身能证明链路。而且金丝雀的**回复**也写着 `provider: "weflow-uia"`（`weflow-heartbeat-canary.js`），即便触发发得出去，回复也会走同一座退役桥。

## Decision

**1. 新增 `scripts/shared-account-send.js`：一个传输选择点。**

- `config.wechatCuaEnabled === true` → `sendWeChatCuaText(config, { talker, text, contact, chatLabel })`（bot 自己回复走的那条路）；
- 否则 → 旧的桥 `POST /api/send`，老部署行为不变；
- 两种传输归一成同一份回执：`{ transport, dispatched, verified, localId, chat, targetVerified, uncertain, verificationError, raw }`；
- **默认不写账本**（`messageLedger: null`）：验证触发必须保持"账本不认领的发出行"，机器人这才把它当同号人工输入来回答。

**2. 两处触发改用它**：金丝雀 runner 的触发、`repair-verify.js`。CUA 传输下触发行的行号只能由**读侧观察**得到（CUA 返回的是 `talker+text` 的哈希 id），两处本来就有"用读侧行号/文本匹配"的分支。

**3. 金丝雀回复改走 CUA，并把"标签"与"身份"分开**：`weflow-heartbeat-canary.js` 在 `wechatCuaEnabled` 时发 `provider: "wechat-cua"`，`weflowTalker` 仍是 wxid（账本回声归因靠它），会话标签通过 `weflowExactContact` 单独传给写侧——通道适配器的 CUA 分支新增 `chatLabel: weflowExactContact ? weflowContact : ""`，因为 `CYBERBOSS_CUA_CHAT_BY_TALKER` 是**按标签建键**的，用 wxid 查不到。

**4. 金丝雀 runner 的两处"桥时代假设"**（不改就无法判通，见 Verification）：

- **sender 判据**：`isExpectedCanarySender` 要求行的 `senderUsername === talker`，这只在金丝雀会话是**本账号自聊**时成立；本部署的金丝雀会话是**另一个账号**（talker `wxid_s3178…`、sender `wxid_ty69…`），于是 `unique()` 一行都匹配不到。现在改为"sender 是 talker **或**该行是发出行"（`unique()` 本来就要求 `isSend`）。
- **drain 判据**：原来读专用 canary 源的游标 `weflow-canary-inbox-cursor.json`，而那套源在本部署不跑；db 入站的游标是 `seenIds`（消息 id，没有 localId）。新增 `inspectCanaryDrain`：db 入站部署（`CYBERBOSS_ENABLE_WECHAT_DB_INBOX`）下，"回声已被账本认领并被 db 入站吞掉 + runner 自己读到了回复行"即为达标；老栈仍走原游标校验。

**5. 重启通知派发也已搬到 CUA（2026-10-09 当天补完）**：它的"已送达"判据原来绑死在**数字行号**上（`dispatchRestartNotification` 要求 `sendResult.localId` 为正数、持久账本同号 `verified`；看门狗侧 `localId -match '^[1-9]\d*$'`）。现在：① 派发按部署选传输（CLI 的请求文件没有 config，所以开关从 `.env` 读，并把解析结果显式传给 helper）；② 送达 id 走共享归一化器 `src/core/delivery-local-id.js`（`normalizeDeliveryLocalId`），本文件里那两个 `*PositiveLocalId` 助手改为委派它；③ 回执规则分两种——两个 id 都是数字时必须相等（原严格规则不变），出现不透明 token 时以"账本同 idempotencyKey 的条目已 verified"为准则，并落盘真正持久的那个 id；④ 看门狗侧两处正则放宽为 `^([1-9]\d*|[A-Za-z0-9][A-Za-z0-9_-]{3,63})$`。
　真机（2026-10-09 18:47）：手工 enqueue+activate+dispatch 一条通知 → CUA 发出（日志 `cua send slow chat=Ally totalMs=4029`），通知行出现在自聊（`localId 8`）；随后账本条目 `messageKind=watchdog_restart_notification / talker=wxid_ty69l7hjiqt012 / status=verified / localId=8`，即"观察到的行号"回填进账本 → 通知可被判 verified。
　注意：通知**必须**写账本（与验证触发相反）——它是我们自己的系统消息，不认领就会被机器人当成同号人工输入去回答；`sendViaCua` 因此加了可选 `messageLedger`（缺省仍是不认领）。

## Verification

- **金丝雀真机往返（2026-10-09 17:40）**：`--force` → `{"healthy":true,"action":"verified","triggerLocalId":"261","replyLocalId":"262","replyReconciledFromEcho":true,elapsedMs":13174}`，退出码 0；聊天里 trigger/reply 两行都在，bot 日志 `heartbeat canary consumed status=reply_dispatched`。
- **`repair-verify.js` 真机（17:47）**：退出码 0，`reply: "REPAIR_OK_20261009T094655-35313c 收到，服务正常"`，`replyLocalId: 182`。
- 这两个"修好之前"的现场都被记录下来了：金丝雀卡在 `reply-observed receipt is pending`（sender 判据）→ 修好后卡在 `durable inbox cursor has not committed…`（drain 判据）；`repair-verify` 则是 `parseInt("94648a43571e7050") = 94648` 让"没有数字行号就退化为文本匹配"的分支永不触发，报 `no reply containing …` 而回复其实已经在聊天里。
- 测试：`test/shared-account-send.test.js`（新，5 例：CUA 选择 + 不写账本 + 标签不符判未确认 + 不确定性保留 + 桥传输回执与 URL/body）与 `test/weflow-heartbeat-canary.test.js`（新增"回复跟随触发走 CUA"1 例、断言 `weflowTalker` 仍是 wxid 且 `weflowExactContact` 为真）；连同 db 入站/weflow 入站/CUA 最小化发送共 **148/148**。`npm run check`、`npm run verify-notes` 通过。
- 环境：`.env` 把 `CYBERBOSS_ENABLE_WEFLOW_CANARY` 恢复为 `true`（金丝雀现在真的能跑），新增 `CYBERBOSS_REPAIR_VERIFY_CUA_LABEL=柳毓琳`（CUA 按标签开会话）。金丝雀 24 小时尝试预算曾被本次验证跑满，操作员**重置了那 4 条自己的验证尝试**（备份 `cyberboss-watchdog-canary.json.bak-attempts-*`），随后的一次跑即通过。

## Alternatives considered

- **把 8776 桥重新拉起来**：等于把一整套隔离会话（独立桌面/账号）搬回生产，而它的退役正是 CUA 切换的目的，也与"不抢用户桌面"冲突。否决。
- **让三条工具各自 require `wechat-cua/client.js`**：绕过 `outbound.js` 里已沉淀的标签解析、最小化恢复、`dispatched`/`verified` 语义与慢发送打点，三份重复实现迟早分叉。否决。
- **让金丝雀回复把标签当 talker 发给 CUA**（我先试了这条）：CUA 能开对话了，但账本条目也按标签建键，**回复回声因此归因不上**，runner 永远等不到 `reply-observed`（实测：回复行 254/256/258 都在聊天里，收据始终缺）。改成"talker 保持 wxid + 标签单独传"才对。否决，保留为反面记录。
- **让 app 在 db 入站里也把回声交给 canary handler**：那会削弱"账本认领的行不再进回合"这条防线（机器人会重新开始回答自己的回声）。让 runner 用自己的读侧观察补齐更安全。否决。
- **给金丝雀写一个 CUA 版的"观察"收据**（app 侧写 `reply-observed.json`）：app 根本看不到这行（被账本抑制），写不出来。否决。

## Consequences

- 收益：这台机器重新拥有**两条**端到端自检：金丝雀（触发→入站→回复→观察→游标静默，13 秒）与 `repair-verify.js`（退出码 0）。
- 收益：看门狗的金丝雀组件不再是"未部署"的静默状态，回到真实信号（`CYBERBOSS_ENABLE_WEFLOW_CANARY=true`）；退役组件口径标志仍保护其余五项。
- 代价：CUA 发送要动真实桌面（可能把微信窗口带到前台），自检与真实回复共用这条代价；`CYBERBOSS_WECHAT_CUA_NO_FOREGROUND_SWITCH` 仍是约束位。
- 代价：触发不写账本 → db 入站的 `isStaleSelfManual` 闸门（默认 15 分钟）必须放行；机器人停机超过 15 分钟时金丝雀那一轮会被当作陈旧残留丢掉，runner 以超时收场（不是假通过）。
- 代价：重启通知派发仍走退役桥（上面第 5 条），新通知会留 `uncertain_pending`。把它也搬过来需要同时改 `dispatchRestartNotification` 与看门狗 `Get-WatchdogRestartNotificationStatus` 的行号契约。
- 代价：`inspectCanaryDrain` 在 db 入站部署下把"静默"判据从游标位移换成"账本抑制 + runner 自己观察到回复行"；如果将来 db 入站的回声抑制被改掉，这条判据要一起复核。
- 相关：CUA 的不透明送达 id（哈希）在下游契约里的另一半由 [送达 localId 不再假设"一定是数字"](../bug-fix/2026-10-09-cua-local-id-and-opaque-delivery-ids.md) 处理（`stream-delivery` / `reply-obligation-store` / 账本的白名单）；本篇只改自检工具与金丝雀回复的传输，以及 runner 的桥时代假设。
