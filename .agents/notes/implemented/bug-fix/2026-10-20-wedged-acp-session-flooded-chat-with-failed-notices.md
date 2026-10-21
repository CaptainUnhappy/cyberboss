# Agent Note: 会话被「in flight」卡死 → 每条消息回一条 ❌

Status: implemented

## Problem

2026-10-20 22:17–22:35（本地，UTC 04:17–04:35）操作者在微信里连续收到同一条报错：

> ❌ Request failed
> Invalid params: a prompt is already in flight for this session

排查 C:/Users/79388/.cyberboss/cyberboss.direct.err.log：

| 时间（UTC） | 事件 |
|---|---|
| 04:17:0x | reply obligations reached no-reply timeout count=1；released a stale turn gate ... ageMs=1808136（约 30 分钟） |
| 04:17:0x | 同一 poll 打出 wechat-db inbox slow poll costMs=3755292（**62 分钟**，reader 反复 did not answer within 20000ms） |
| 04:18:49 | pending inbound retry deferred ... attempt=1 |
| 04:19:20 / 04:20:20 / 04:22:21 / 04:26:24 | attempt=2..5，每次之间夹着 repeated runtime handoff failure reply suppressed: Invalid params: a prompt is already in flight for this session |

两个独立缺陷叠在一起：

1. **ACP 会话被一个孤儿 turn 永久占住。** 上一轮 prompt 的响应还没回来，持有它的客户端（bridge 进程）已经不在了；dsh --profile acp 仍认为该 session 有 turn 在跑，于是后续每一次 session/prompt 都被拒绝。withSessionLock 只能串行化**本进程**，对「别的进程/已死进程留下的 turn」无能为力。日志里重试 5 次（30s→2min→4min 退避）全部撞在这堵墙上。
2. **每次交接失败都单独回一条 ❌。** dispatchPreparedTurn 的 catch 里 suppressFailureReply 只覆盖「同一 scope 的第 2 次以后重试」；新入站（或重启后的新一轮）都会重新发一条，于是用户看到的是同一条错误被「循环发送」。

## Decision

1. **等，而不是立刻失败**：dsh-acp/index.js 新增 promptWaitingForBusySession()。session/prompt 返回 prompt is already in flight 时按 2s 起、30s 封顶的指数退避重试，总预算 10 分钟；等待期间只打一行 session busy; waiting。
2. **等不动就把孤儿 turn 收掉**：同一 session 连续忙过 60 秒后，用 session/cancel 通知一次（仅一次），然后继续等。本进程持有该 session 的 prompt 锁，正常情况下不可能观察到自己「in flight」，所以 60 秒后仍忙基本可判定为孤儿；总预算耗尽才向上抛错。
3. **同一窗口的失败提示限流**：app.js 新增 shouldNotifyRuntimeFailure(bindingKey, workspaceRoot)，每窗口/工作区 10 分钟（RUNTIME_FAILURE_NOTICE_COOLDOWN_MS）最多一条 ❌，重复只写 console。已有的 suppressFailureReply（重试路径）保持不变，两者叠加。
4. 等待/取消预算可通过配置覆盖：dshPromptBusyRetryBaseMs / dshPromptBusyRetryMaxMs / dshPromptBusyWaitMs / dshPromptBusyCancelAfterMs（测试用小值）。

## Verification

- 新增单测：test/dsh-acp-adapter.test.js 两条——「拒绝两次后放行，turn 成功且不 cancel」「永远 in flight：恰好 cancel 一次、预算耗尽后抛错」。
- 新增单测：test/runtime-failure-notice-throttle.test.js 两条——窗口隔离/冷却生效、冷却过期后重新提示。
- node --test test/dsh-acp-adapter.test.js test/dsh-acp-rpc-client.test.js test/dsh-acp-events.test.js test/pending-inbound*.test.js test/runtime-failure-notice-throttle.test.js：95/95 通过。
- npm run check 退出码 0。
- 服务按操作者要求停止：bridge/app-server 进程不存在、pid 文件缺失、Cyberboss Heartbeat Watchdog 任务已 Disabled（防止 watchdog 自动拉起）。**未重启验证真机**。

## Alternatives considered

- **无限重试直到成功**：会话可能永远忙（孤儿 turn 不会自己结束），消息永远不回，比报错更糟。
- **第一次拒绝就直接 session/cancel**：如果那个 turn 属于仍然活着的客户端（例如人工在 GUI 里跑的长任务），会误杀别人的活。等 60 秒再 cancel 是折中。
- **彻底不把失败发给用户**：运行时真的坏掉时，操作者会以为消息被吞了；一次提示 + 冷却足够。
- **检测到 in-flight 就重启 DSH**：代价是同一工作区其它会话一起中断，且掩盖根因。
- **只在 app 层限流，不动 ACP 层**：❌ 少了，但消息仍然整批失败、pending 队列照旧退避重试——治标不治本。

## Consequences

- 收益：孤儿 turn 能在 1 分钟内被收掉，被卡住的窗口恢复对话而不是一直报错；同一窗口的 ❌ 最多一条/10 分钟；prompt already in flight 这一类瞬时错误不再打断正常回复。
- 代价：遇到真正的长 turn 时，新消息最多要等 10 分钟才转成失败；cancel 可能结束一个仍是有效但「无人认领」的 turn（正确性上可接受）。
- 后续：同一个 62 分钟 slow poll 已单独定位并修复——根因是 inbox 把整轮 turn 内联 await，reader 超时只是阻塞解除后的症状；见 [2026-10-20-wechat-db-poll-waited-for-the-whole-turn](2026-10-20-wechat-db-poll-waited-for-the-whole-turn.md)。
- 服务当前仍是停止状态，watchdog 仍 Disabled；恢复需要显式执行 Cyberboss-Start.bat 并重新启用计划任务。
