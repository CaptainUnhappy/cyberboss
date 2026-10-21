# Agent Note: 一次 poll 等了 62 分钟——inbox 把整轮 turn 内联等掉了

Status: implemented

## Problem

2026-10-20 22:17（本地，UTC 04:17）日志：

> wechat-db inbox slow poll costMs=3755292 intervalMs=800 chats=5

同一窗口前后还有十几次 `wechat-db reader did not answer within 20000ms` / `reader exited ... (request timeout)` / `reader started pid=...`。第一反应是「reader 坏了」，但把时间线和代码对上之后不是：

1. `inbox.js` 的 `pollOnce()` 在交付消息时写的是 `const accepted = await this.onMessage(...)`；
2. 这个 `onMessage` 是 `app.js` 的 `handleWeFlowInboxMessage` → `dispatchPreparedTurn`，它返回的 promise **要等整轮 runtime turn 结束**；
3. 当时 ACP 会话被一个孤儿 turn 卡住（见 [2026-10-20-wedged-acp-session-flooded-chat-with-failed-notices](2026-10-20-wedged-acp-session-flooded-chat-with-failed-notices.md)），于是这一次 poll 等了 62 分钟；
4. poll 是单线程串行的，这一个 await 把 5 个被监控会话全部冻住；阻塞解除的瞬间，所有 deferred 的 20s reader 超时定时器一起触发，才出现 reader 被杀/重启的风暴；
5. 30 分钟的 stale turn gate 与 `reply obligations reached no-reply timeout` 也是同一条链的下游。

结论：**reader 超时是 poll 被阻塞的症状，不是原因。** 之前的排查方向错了。

## Decision

1. `WechatDbInboxSource` 新增 `deliverToApp()`：交付的 await 有预算，默认 30 秒，可用 `CYBERBOSS_WECHAT_DB_DELIVERY_TIMEOUT_MS` 覆盖（0 恢复旧的无限等待）。
2. 超预算时视为 `accepted`，poll 继续跑下一轮；后台 promise 保留 `.then/.catch`，只记一条日志，不产生 unhandled rejection。
3. 两个交付点（preview 提前交付、主循环交付）都改走同一个方法；超时的行照常 `rememberSeen`，避免下一轮重复交付。
4. `stats.slowDeliveries` 计数，并加进周期 stats 行，方便线上确认是否再出现。

## Verification

- 新增单测 2 条（`test/wechat-db-inbox.test.js`）：慢交付不阻塞 poll（<1s 完成、`slowDeliveries=1`、行已标 seen）；预算内返回 `false` 仍然 `deferred`。
- `node --test test/wechat-db-inbox.test.js`：34/34。
- 联合 `wechat-db-worker` / `wechat-db-snapshot-contention` / `dsh-acp-adapter` / `runtime-failure-notice-throttle`：78/78。
- `npm run check`：exit 0。
- 真机：重启后 stats 行出现 `slowDeliveries=0`、`errors=0`（重启验证记录见提交时的对话）。

## Alternatives considered

- **把 `onMessage` 改成 fire-and-forget**：会改掉 app 层 `accepted === false` 的语义（没有回复路由时要求下一轮重试），而且 inbox 之外还有调用者；只加交付预算是更小的改动。
- **把 reader 的 20s 超时调大**：治标。poll 仍会被长 turn 拖死，只是报错晚一点。
- **给 inbox 单独线程/进程**：能彻底隔离，但改动面积和运维复杂度都大，当前收益不匹配。

## Consequences

- 收益：单轮慢 turn 不再冻结所有会话；消息延迟有一小时级上限；reader 超时噪声与它的根因分开，下一次排查不会再指错方向。
- 代价：超预算之后 `accepted === false` 无法传回 poll（约 30 秒后的拒绝只留在后台日志里）。正常接受路径是同步的，概率低；真失败时 pending inbound 与回复义务账本仍会重试。
- 未做：reader 每次启动仍要复制一份 snapshot，启动成本没降（这是另一条线）。

## Follow-up（2026-10-21 01:45）

上线后 97 分钟实测：polls=5310、errors=12、reader 重启 11 次、slowDeliveries=0、slow poll=0。消息不再延迟，但 20s 的单请求预算在微信写库时仍会误杀健康的 reader（12 次），每次都付一遍冷启动成本。于是把 worker 的默认单请求预算提到 45s（DEFAULT_REQUEST_TIMEOUT_MS，可用 CYBERBOSS_WECHAT_DB_READER_TIMEOUT_MS 覆盖）；45s 仍能兜住真正卡死的 reader，只是判死晚 25 秒。
