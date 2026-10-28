# Agent Note: dsh ACP 会吞掉过早的 initialize 帧（客户端改为重发）

Status: implemented

## Problem

2026-10-27 20:47 与 2026-10-28 01:31 / 01:45 / 01:53 / 02:13 / 02:22 多次启动卡在 `dsh request timed out: initialize`（见[启动失败僵尸那篇](./2026-10-27-acp-initialize-timeout-wedges-startup.md)），每次 120s 超时后按 10-27 的清理修复干净退出。

但手工用同样的 env / cwd / 参数起 `dsh --profile acp`，在 9–29s 内正常回应（stdin 用文件和管道都验证过）；同一份源库、同一个 cache 也一样。runtime 本身没坏。

决定性证据：临时让 bot 走一个记录双向流量的 Node 代理，日志显示 bot 的 initialize 帧在 spawn 后约 3ms 就到达子进程 stdin，但子进程 **44 秒内没有任何 stdout**；代理每 5s 重发同一帧后，子进程在 08:28:09 一次性回了 4 条相同的 initialize result（对应几次重发）。

结论：dsh CLI 启动阶段会消费/丢弃早到的 stdin 帧；ACP app 开始读 stdin 时，第一帧已经不在了。是否丢取决于启动竞态，所以表现成"有时能起、有时卡死"。

## Decision

- `src/adapters/runtime/dsh-acp/rpc-client.js` 的 `AcpRpcClient.initialize()` 改为在总预算（`initializeTimeoutMs`）内**每 5s 重发一次 initialize**（`INITIALIZE_REPLAY_INTERVAL_MS`），直到收到应答或预算耗尽；非超时错误（子进程退出、身份不符等）立即抛出，不重试。
- 只对 `initialize` 重发：它是幂等的；`session/prompt` 等有副作用的方法不在重发范围内。旧 id 的迟到应答会被忽略（对应 waiter 已经超时移除）。
- 单测 `test/acp-initialize-replay.test.js`：前两次超时后第三次成功；非超时错误只调用一次；预算耗尽后停止重发。超时判断按错误文本前缀，测试可以不用构造私有的 `DshProtocolError`。

## Verification

- `node --test test/acp-initialize-replay.test.js` 3/3。
- 代理验证：重发后子进程 44s 回应（4 条）；不重发时 120s 也不回。
- 生产：移除临时代理、恢复直连后，02:32 启动（PID 15424）`bootstrap ok`，reader 正常，`polls=120`、`errors=0`；02:27 用同一份代码也成功起过一次。
- 未覆盖：为什么 dsh CLI 会丢早到的帧仍未定位到具体代码；重发是客户端侧的兜底。

## Alternatives considered

- **把 initialize 超时调大**：最强理由是零代码。否决原因：丢帧不是慢，120s 也不会回；调大只会把失败时间拉长。
- **起子进程后固定延迟再发 initialize**：最强理由是简单。否决原因：子进程 ready 时间在 9–30s 间浮动，固定延迟要么发早再次丢、要么白白拖慢启动；重发对两种情况都成立。
- **超时后杀掉子进程重启**：最强理由是干净。否决原因：每次失败要付一次 120s 超时加清理，且重启竞态仍可能再丢；重发在同一个子进程内解决。
- **在代理里重发（本次诊断用的）**：最强理由是零改动。否决原因：多一个常驻代理进程和生产路径上的环境变量 hack，不适合作为长期方案。

## Consequences

- 收益：启动不再因为丢帧卡死；重发窗口内一旦 ACP app 开始读 stdin 就会应答，实测 44s 内恢复。
- 代价：正常启动时可能多发几帧（子进程通常在 10–30s 内回应，期间约 2–6 帧）；initialize 幂等且迟到应答被忽略，每次只是一条几百字节的写。
- 代价/边界：总预算仍是 `CYBERBOSS_DSH_INITIALIZE_TIMEOUT_MS`（默认 120s）；若子进程真的死了，非超时错误会立即失败，不会重发到预算结束。
- 未覆盖：根因（CLI 哪一段消费了 stdin）没找到；如果未来 dsh 对重复 initialize 返回错误，这个兜底需要重新评估。
