# Agent Note: 一轮结束后闸门没释放，Azzy 的消息在队列里停了半小时

Status: implemented

## Problem

2026-12-02 09:23 那轮（回复 Azzy 的「总结」）在 09:23:01 正常完成，
`lastTurnCompletedAt` 也写对了；但从那一刻起，Azzy 窗口的 turn gate 一直是 pending：

```
cyberboss-pipeline-activity.json
  activeTurnCount: 0
  turnGateCount: 1        ← 泄漏
  pendingInboundCount: 1
```

后果：

- 09:25:17 的「读」(localId 636) 落在 `pending-inbound.json` 里，
  `quietUntil=09:25:32` 早已过期、`dispatchAttemptCount=0`，**一次都没尝试派发**；
- 图片 637 走共享内容路径勉强投递了，但文本 636 一直没被消费；
- 01:25Z 之后没有新的 turn 完成，用户看到的就是"服务不回"。

`isTurnDispatchBlocked()` 里 gate pending 直接返回 true，flush 每轮都安静地重排，
所以日志上只有 stats，没有报错——这是它难被发现的原因。

## Decision

- `TurnGateStore` 的 `DEFAULT_STALE_GATE_MS`：**30 分钟 → 5 分钟**。闸门正常在
  turn 终态事件里释放，这是泄漏兜底；5 分钟既能让泄漏快速自愈，也给长回合留余量
  （实测最长的视频总结约 3 分钟）。
- `STALE_RUNNING_THREAD_MS`：**30 分钟 → 10 分钟**。运行中的 turn 每个 delta 都会刷新
  `updatedAt`，十分钟完全静默说明 runtime 已经死了，而不是在忙。
- 现场处置：重启桥清掉内存里的 gate（PID 22332，`turnGateCount=0`、`pendingInboundCount=0`）。

## Testing

- `node --check` 三个改动文件通过；现有 `node --test` 全绿。
- 重启后 activity 立刻归零；636「读」在重启中被丢弃（未回复），已记录为本次代价。

## Alternatives considered

- **只重启桥**：最强理由是立刻恢复。否掉的原因：下一次泄漏还会停半小时，用户会再次看到
  "服务不回"，这是重复事故。
- **把阈值降到 1 分钟**：最强理由是恢复更快。否掉的原因：正常长回合（视频总结 1–3 分钟）
  会被误判为泄漏，闸门提前释放，后续消息可能在同一个 session 上再起一轮。
- **在 turn 结束事件里强制释放**：最强理由是精准。否掉的原因：泄漏恰恰发生在"终态事件
  没到达"的路径上，再加一次释放并不能覆盖那个分支；阈值兜底才是最后一道。
- **给 gate 加线程状态联动（idle 即释放）**：最强理由是最准确。否掉的原因：需要把
  scope → threadId → threadState 的映射补进 store，改动面比阈值大；先观察 5 分钟是否够用。

## Consequences

- 收益：泄漏最多卡 5 分钟而不是 30 分钟；假 running 线程 10 分钟自愈。
- 代价：极端长回合（>5 分钟）的闸门会被提前释放；好在 dsh-acp 自身有 session 锁，
  第二轮会排队而不是并发破坏。
- 未覆盖：636 这类"卡在队列里、重启即丢"的消息没有补发机制，仍需要人工确认。
