# Agent Note: 送达 localId 不再假设"一定是数字"

Status: implemented

## Problem

每个出站通道都用某个 **local id** 给"我刚发的那条"命名，读侧/账本靠它把发送与后来看到的行对上：

- 官方 iLink 与 WeFlow UIA 桥回的是**数字**消息 id（`localId: 42`）；
- CUA 没有服务端 id，`outbound.js` 的 `localIdFor` **按内容派生**一个：`sha256(talker\0text\0attempt)` 截 16 位十六进制。

而这条边界上的三个模块都用一个**只认数字**的归一化器：`stream-delivery.js` 的 `normalizePositiveIntegerText`、`reply-obligation-store.js` 同名副本、`weflow-message-ledger-store.js` 的 `normalizeLocalId`。结果 CUA 的 id 在每一层都被清成 `""`：

- 义务账本里 `deliveryLocalId` 永远为空 —— 真机验收（2026-10-09）里两条 `verified` 的 CUA 回复就是这样，账本少一个可对账的 id；
- `reconcileWithLedger` 的"迟到的已认证回声"判据（`isLateVerifiedLedgerProof`）要求 ledger 里的 id 非空且为数字，**CUA 的 echo 永远补不上**那条不确定回执；
- 账本自身也把 CUA 的 id 丢掉，于是"按 id 精确匹配"这条最强的回声归因对桌面通道等于不存在。

这不是新问题：另一条线在 [自检工具迁到 CUA 传输](../process/2026-10-09-self-check-tools-move-to-cua-transport.md) 里也记了同一件事（"CUA 不返回数字 localId（它返回一个哈希）"），并指出**重启通知**的送达判据绑死在数字行号上（`dispatchRestartNotification` 要求正数 `localId`、看门狗侧 `localId -match '^[1-9]\d*$'`）——那条通道的契约本篇**不动**（见 Consequences）。

## Decision

1. **新增一个共享归一化器** `src/core/delivery-local-id.js :: normalizeDeliveryLocalId(value)`，接受两种形状：
   - **数字**：走 `BigInt` 归一（`"0042"` → `"42"`），与旧行为逐字节一致 —— 数字 id 在账本与义务里是拿来做相等比较、并落进 JSON 的，任何变化都会破坏已有匹配；
   - **不透明 token**：`^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$`，正好覆盖 CUA 的 16 位十六进制，也覆盖将来驱动可能用的哈希/连字符 id。
   两条拒绝都保留：空值、以及含空格/换行等**不能安全落盘与打日志**的字符串一律返回 `""`。
2. **只在这条边界上换**：`stream-delivery.js`（回复与媒体两处）、`reply-obligation-store.js`（`markVerified` 存储、迟到的 ledger 和解、`deliveryLocalId` 的 schema 白名单、`isLateVerifiedLedgerProof` 判据）、`weflow-message-ledger-store.js` 的 `normalizeLocalId`。
3. **不动的两处**：`weflow-outbound.js` 的 `normalizePositiveLocalId`（桥回的确实是数字，放宽只会掩盖桥的协议变化）；看门狗/重启通知那条"数字行号"契约（那是另一条线的 proposed 工作，改它要同时改看门狗侧）。

## Verification

- 离线：`test/reply-obligation-store.test.js` 新增两例 —— ① CUA 形状的 id 能存住、**重启后仍在**（schema 白名单不再吞掉它），且数字 id 仍归一成 `"42"`；② 携带 CUA 形状 id 的"迟到已认证回声"和数字 id 一样能把 terminal-uncertain 的义务和解成 `verified`。`test/stream-delivery.test.js` 那例把发送回执的 id 换成 CUA 形状并断言它进到义务。
- 归一化器自身的行为在本机逐条验过：`42→"42"`、`"0042"→"42"`、`"a1b2c3d4e5f60718"→自身`、`""`/`"has space"`/`"a"`/70 字符 → `""`。
- 受影响套件：`stream-delivery` + `reply-obligation-store` + `weflow-message-ledger-store` + `wechat-cua-outbound` + `wechat-cua-client` + `deferred-reply-retry-policy` 共 **91 例全绿**；`npm run check` 0。
- 新模块已进 `npm run check` 链。
- **真机待观察**：CUA 回复入账时 `deliveryLocalId` 变成哈希值，需要下一轮真实对端回合（机器人自己在自聊里的发送不产生义务），因此这条留待操作者下一次发消息时核对。

## Alternatives considered

- **把 `normalizePositiveIntegerText` 直接改成两种都收**：最强理由是改动最小、只有一处、别的调用点自动受益。否决原因是那个函数在**数字语义**的地方也在用（义务里的 `noReplyTimeoutMs`、账本/金丝雀的行号比较），放宽它会把这些"必须能参与大小比较"的字段悄悄放行成字符串，故障面比收益大。
- **在 CUA 侧把哈希 id 变成数字**（例如取哈希前若干位的十进制）：最强理由是下游一行都不用改。否决原因是它伪造了一个**看起来像微信行号**的东西：金丝雀的"回复 localId 必须大于触发 localId"这类顺序判据会把哈希当成行号来比，得到一个看似合理、实则无意义的大小关系 —— 比空值更危险。
- **只改义务账本，不动账本存储**：最强理由是用户看到的那条抱怨就是义务里的空 id。否决原因是账本里那条 CUA entry 仍会丢掉 id，`reconcileWithLedger` 的精确匹配与未来的回声归因继续对桌面通道失效 —— 等于把同一个缺陷留在隔壁。
- **顺手把重启通知也改成接受哈希**：最强理由是同一天发现、同一类假设、一次改完。否决原因是它的回执契约横跨两侧（`dispatchRestartNotification` 与看门狗 `Get-WatchdogRestartNotificationStatus`），且已有 proposed 笔记在推进；在没有同时改看门狗、也没有真机复验的情况下放宽 app 侧只会把"看门狗判红"变成"两侧判据不一致"。

## Consequences

- 收益：CUA 回复在义务账本里有可对账的 id；迟到的已认证回声现在能和解桌面通道的不确定回执；账本按 id 精确匹配这条归因对 CUA 重新可用。
- 收益：边界只有一处实现（新模块），三个模块不再各留一份"只认数字"的副本。
- 代价：local id 的类型从"数字字符串"变成"数字或短 token"，凡是要**比较大小**的读者必须自己说明前提（金丝雀的行号顺序判据仍走各自的 `normalizeLocalId`，对哈希 id 返回空 = 维持旧行为，不会误判）。
- 边界：不透明形态被限制在 64 字符、`[A-Za-z0-9_-]`；将来若有通道回 base64/带 `:` 的 id，必须显式扩展这个模式，否则会被静默清空（与今天同样的失败形态）。
- 边界：重启通知的"数字行号"契约在同日稍后**已改**（派发改走 CUA、id 走同一个归一化器、看门狗侧正则放宽），见 [自检工具迁到 CUA 传输](../process/2026-10-09-self-check-tools-move-to-cua-transport.md) 第 5 条；本篇只负责下游（stream-delivery / 义务 / 账本）那一半。
