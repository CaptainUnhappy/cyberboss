# Agent Note: 入站身份用 wxid，不用聊天显示名（canary 触发被误隔离、回声认不回来）

Status: implemented

## Problem

db 直读入站把**聊天显示名**放进 `snapshot.chatUsername`（有意为之：那是 CUA 写侧要打开的目标），把 wxid 放在 `snapshot.chatTalker`；而通用入站处理器 `handleWeFlowInboxMessage` 把 `chatUsername` 当成**身份**交给了两处：

- `weflowMessageLedger.classifyObservedOutgoing({ talker })` —— 账本按 wxid 建键（实测 `weflow-message-ledger.json`：181/181 条 talker 都是 `wxid_ubo0cy5xh4px22`），传显示名等于永远匹配不上；
- `weflowHeartbeatCanary.handleObservedMessage({ talker })` —— 心跳金丝雀把 `talker` 与配置的 canary wxid（`weflowCanaryChat`）比对并核对 manifest 的 `talker`/`targetFingerprint`。

后果两条，都是这台机器上实测到的：

1. **canary 触发被隔离**：保留 marker 从 db 入站进来时被 `validateManifest` 判 `manifest_identity_mismatch` → 触发隔离、不回 → `CANARY_TIMEOUT`。08:20 的维修报告已把根因钉在这里（"the manifest identity check compares against the inbox talker"），status 显示 `consecutiveFailures=3`、最后一次成功还是 2026-09-30。
2. **我们自己的发出行认不回来**：账本匹配不上 → `origin: self_manual`。2026-10-08 16:37 那批"我们自己的 8 行"被判成人工输入回自己，除了游标积压，第二个原因就是这里。

而看门狗把这个 canary 判红且 `repairable=true`，于是每约 30 分钟计划一次修不好它的 `Restart`——这正是今天整条修复链最后剩下的那块。

## Decision

在两个入站处理器里显式区分**标签**与**身份**：

```js
const chatIdentity = normalizeCommandArgument(snapshot.chatTalker)
  || normalizeCommandArgument(message?.talker)
  || chatUsername;
```

- `handleWeFlowInboxMessage`：账本 `talker` 与 canary `talker` 改用 `chatIdentity`；`chatUsername` 继续只用于**面向写侧的标签**（`cuaTarget.userId` 等）。
- `handleWeFlowCanaryInboxMessage`：同一套推导；它的"非 canary 会话就忽略"闸门也改用 `chatIdentity`，否则 db 形状的快照会被自己的闸门拒掉。

回退顺序保持旧行为：老 WeFlow 路径的 `chatUsername` 本来就是 wxid（无 `chatTalker`）→ 取到 wxid；db 路径取 `chatTalker`；两条都缺时退回 `chatUsername`。

## Verification

- 回归用例（`test/weflow-heartbeat-canary.test.js`）：用真实 `WeFlowHeartbeatCanary` + 真实 manifest，把**db 形状**的快照（`chatUsername="Azzy"`、`chatTalker=TALKER`）喂进 `handleWeFlowInboxMessage`，断言 ①账本收到的 talker 是 wxid、②`channelAdapter.sendText` 恰好一次且 `weflowTalker` 是 wxid。
  - A/B 实测：`git stash push -- src/core/app.js` 后该用例 **fail**，恢复后 **10/10 pass** —— 它真的守住了这条路径。
- 另一条用例守住老形状（`chatUsername` 就是 wxid、无 `chatTalker`），证明不是把老路径改坏。
- `node --test test/weflow-heartbeat-canary.test.js` 10/10；`npm run check`、`npm run verify-notes` 通过。

## Alternatives considered

- **让 db 入站把 wxid 放回 `chatUsername`**：写侧要的就是显示名（`CYBERBOSS_CUA_CHAT_BY_TALKER` 映射、`ensureConversation` 用标签开对话），改回去会让每一次回复都打不开目标；而且 `wechat-db-inbox.test.js` 已经把"快照带显示名 + chatTalker"当契约。否决。
- **让 `validateManifest` 忽略 talker**：那会把"保留 marker 只能来自 canary 会话"这条隔离拆掉——别的会话里出现同样前缀就会被当成 canary 触发并自动回一条。否决。
- **账本/金丝雀同时接受标签和 wxid**：标签可被改名（备注一改就变），把可改名的东西当身份，等于把今天的 bug 换个位置藏起来。否决。
- **只把 canary 形状的行路由到专用处理器 `handleWeFlowCanaryInboxMessage`**：那条路同时修不了账本回声（问题 2），而且专用处理器自己当时也在用标签当身份。否决（本次改为两处一起修）。

## Consequences

- 收益：db 入站上的保留 canary marker 会被**应答**而不是隔离，看门狗 canary 组件有机会转绿——这是重新启用看门狗的前置条件。
- 收益：我们自己的发出行重新可归因（账本按 wxid），`self_manual` 误判减少；`isStaleSelfManual` 闸门从"唯一防线"退回"陈旧残留的兜底"。
- 代价：`chatIdentity` 的取值序列是一个隐式契约（`chatTalker` → `message.talker` → `chatUsername`）。已由两条用例（db 形状 / 老形状）钉住；新增入站源时必须提供 `chatTalker` 或 `message.talker`，否则身份会退回标签。
- 代价：本次只改了主检出（`D:\Projects\cyberboss`）。`cua-portable-v2` 工作树里同一段代码仍是旧写法——CUA 分支已并入 main（`2552ed4`），主检出才是部署树，工作树那份留作历史，别再从这里启动服务。
- 未做（另一条独立缺陷）：`replyObligations` 的校验器仍只认 `weflow-uia` provider（见 [看门狗退役组件笔记](../process/2026-10-08-watchdog-legacy-components-vs-cua-stack.md)）。
