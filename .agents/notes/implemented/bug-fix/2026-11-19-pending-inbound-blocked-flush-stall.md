# Agent Note: 连发消息被"忙"挡住后，待处理队列再也没人唤醒

Status: implemented

## Problem

2026-11-19 12:39–12:44（本地），「美女」会话连续发来 **12 条**抖音分享。服务没有回，也没报错，一停就是 40 多分钟：

- `~/.cyberboss/pending-inbound.json` 里躺着 12 条消息，`dispatchAttemptCount=0`、`nextDispatchAt` 为空，而 `quietUntil` 停在 `2026-11-19T04:44:54Z`（12:44:54 本地）——**收集窗口早就过期**；
- `cyberboss-pipeline-activity.json` 当时是 `activeTurnCount=1, turnGateCount=1, pendingInboundCount=12`；
- 日志只有一条 30 分钟后的 `released a stale turn gate with no attached thread ... ageMs=1808799`；
- 没有任何 `dispatch` / `retry` / 失败记录，只有 DB reader 把消息投进缓冲区的 `delivered` 行；
- 人工 restart 之后，新实例启动即 `dsh-acp resumed session ... 美女`，12 条一次性被处理、队列清零。

根因在 `flushPendingInboundMessages` 的这条分支：

```js
if (this.isTurnDispatchBlocked(activeDraft.bindingKey, activeDraft.workspaceRoot, {...})) {
  continue;   // 2026-11-19：既不投递，也不排下一次
}
```

`isTurnDispatchBlocked` 会因为三件事返回 true：`pendingInboundFlushScopeKeys`、`turnBoundaryScopeKeys`、**turn gate 未释放**，以及 `threadState.status === "running"`。前两者是短时的；后两者可以是永久的：

- gate 只有"从未 attach 到 thread"才会被 `releaseStaleGates()` 在 30 分钟后回收，且回收时**不通知任何人**；
- runtime 死掉却没发 `turn.completed/failed` 时，thread 会永远停在 `running`，而"把 running 改回 idle"这种入口以前根本不存在。

于是：收集窗口到点时正好"忙"了一次 → 直接放弃 → 之后没有任何事件再触发 flush（该 scope 不再有新消息，`restorePendingInboundFlushTimers` 在启动时对过期 deadline 也是直接 return false）→ 永久卡住。

运维侧还踩了第二个坑：用工具直接跑 `cyberboss-service.ps1 -Mode Restart` 时，命令超时后宿主把子进程树一起收掉，新起的 bridge 两次被连带杀死（pid 47140 / 50932 都是启动完 1 分钟内消失），最后改用 WMI `Win32_Process.Create` 分离启动才存活。

## Decision

- **阻塞也要排下一次**：`flushPendingInboundMessages` 命中 `isTurnDispatchBlocked` 时调用 `armPendingInboundBlockedRetry(scopeKey)`，按 5s → 10s → 20s → 40s → 60s 退避重排；计数器在真正进入投递路径时 `clearPendingInboundBlockedRetry` 清零。重试不计入 `dispatchAttemptCount`（那是投递失败账本）。
- `schedulePendingInboundFlush(scopeKey, { retryDelayMs })` 新增显式延迟：即使 `quietUntil`/`nextDispatchAt` 都在过去，也能排出一个未来 deadline（以前这种情况直接 return false）。
- 启动恢复 `restorePendingInboundFlushTimers()` 统一传 `retryDelayMs: 1000`：从磁盘恢复的 scope 一定有一次靠近的投递尝试，不再依赖"恰好来一条新消息"。
- **回收假 running**：`isTurnDispatchBlocked` 遇到 `status === "running"` 时看 `updatedAt`，静默超过 `STALE_RUNNING_THREAD_MS = 30min` 就 `ThreadStateStore.markIdle(threadId)` 并打一行 `released a stale running thread`。reply delta / turn started 都会刷新 `updatedAt`，真在跑的 turn 不会被误收；`waiting_approval` 不受影响，仍然阻塞。
- 日志节流：阻塞重试只在首次与每 10 分钟打一行，避免长 turn 期间刷屏。

## Testing

- `test/pending-inbound-blocked-retry.test.js`（4 条）：
  - 过期 quiet window 单独不 arm，显式 `retryDelayMs` 必须 arm 且 deadline 落在预期区间；
  - 退避序列 `[5s,10s,20s,40s,60s,60s]`，`clear` 后回到 5s；
  - 40 分钟没事件的 running thread 被回收成 idle 且不再阻塞；
  - 新鲜 running、以及 `waiting_approval`（带 requestId）仍然阻塞。
- `node --test test/pending-inbound-stale-replay-e2e.test.js`（4 条）仍全绿——启动恢复改成"必排一次"没有把 10-08 的 replay 事故带回来（退役逻辑仍在 `pruneStaleMessages`）。
- 现场验证：restart 后新实例启动即 `dsh-acp resumed session ... 美女`，12 条队列清零，`pendingInboundCount=0 / activeTurnCount=0 / turnGateCount=0 / lastTurnCompletedAt` 刷新。

## Alternatives considered

- **只把 gate 的 30 分钟阈值调短**：最强理由是改动最小、一行常量。否掉的原因：问题不在阈值——回收时不唤醒任何 flush，就算 5 分钟回收，队列照样卡死；阈值只决定"卡多久开始卡"。
- **固定 1 秒无条件重试**：最强理由是简单、恢复最快。否掉的原因：长 turn 期间每秒空转，日志与 CPU 噪音都不可接受，而且会把 `quietUntil` 的重排逻辑搅乱；退避到 60s 已经足够快。
- **在 `buildPipelineActivitySnapshot()` 里回收 gate 之后重新 arm**：最强理由是"谁回收谁负责唤醒"，语义最正。否掉的原因：该函数每几秒被调用一次，带 `retryDelayMs:1000` 的重复 arm 会不断把 deadline 往后推，反而饿死定时器；退避重试已经覆盖这个场景。
- **交给看门狗/外部定时器补投**：最强理由是应用卡死时外部还能救。否掉的原因：pending 队列的投递依赖内存里的 thread/gate 状态，外部进程看不到；重复投递会触发 10-08 那类 replay 事故。看门狗继续只做进程级恢复（重启），应用内恢复留给应用自己。
- **把"永久阻塞"变成"进程重启"（本次人工做法）**：最强理由是能一次性清掉所有内存态。否掉的原因：重启会打断其他正在跑的 turn，而且下一次同样的时序还会再卡；它只能当兜底，不能当修复。

## Consequences

- 收益：任何一次"收集窗口撞上忙碌"都会在 ≤60 秒后被重新尝试，不再需要人工重启；12 条连发那种场面最坏延迟一分钟。
- 收益：`released a stale running thread` / `pending inbound blocked by an in-flight turn` 两条日志把"为什么这条消息没回"变成可查的事实。
- 代价：长 turn 期间每个被挡住的作用域每 60 秒做一次空检查（一次 map 查找 + 一次 gate 查询），可忽略。
- 代价：30 分钟静默的 running thread 会被回收；如果某天真有 30 分钟不出任何 delta 的合法 turn，它会被判死。目前 dsh-acp 的 turn 会持续吐进度事件，这个假设成立；不成立时表现为"同一会话出现并行 turn"，日志里能看到 `released a stale running thread`，可据此回退阈值。
- 运维提醒：重启 bridge 必须用分离方式（`Invoke-CimMethod Win32_Process Create` 或计划任务），直接在工具调用里跑 Restart，命令一超时就会把新进程一起带走。
