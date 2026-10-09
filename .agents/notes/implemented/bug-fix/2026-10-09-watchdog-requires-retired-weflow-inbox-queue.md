# Agent Note: 心跳不再要求已停用的 WeFlow 入站游标

Status: implemented

## Problem

2026-10-08 生产切到「微信 DB 直读入站 + Cua 出站」后 `CYBERBOSS_ENABLE_WEFLOW_INBOX=false`（见 [DB 直读入站](../feature/2026-10-03-wechat-db-inbound.md)）。两个 WeFlow 游标 —— `weflow-inbox-cursor.json` 与 `weflow-canary-inbox-cursor.json` —— 都是**旧 WeFlow 读侧**写的，从那天 16:39 起不再推进。

心跳里的 `Get-CombinedInboxQueueHealth` 仍然把 main 队列写死 `-Required $true`，canary 队列按 `$WeFlowCanaryConfigured` 要求，于是 `inboxQueue` 变成一条**永远不可满足**的告警：

- main 队列：32 条 2026-10-05/06 的旧 `pendingEvents`（`main_stale_pending_event`），外加陈旧 outgoing poll 水位；
- 更硬的一条：main 的 `outgoingPoll.healthy` 要求**游标文件 mtime 在 30 秒内**（`Get-InboxQueueHealth` 的 `cursorAgeSeconds -le $OutgoingPollStaleSeconds`），也就是必须有一个每 <30s 推进的读者。读者停用后这条判据在原理上不可能成立 —— 清空 `pendingEvents` 或刷新 `polledThrough` 都救不了。
- 连带的第二处：`pendingCount=32` 在 `Test-CanaryProbeDeferredByActivity` 里被算作 "fresh durable work"，让 canary 的 `durable_backlog` 需求分支（`Cyberboss-watchdog.ps1` 的 `elseif ... -not $Snapshot.inboxQueue.healthy ...`）一直成立。心跳于是每 15 分钟记一次 `inboxqueue=main_stale_pending_event` 并把修复升级成 `Restart`（被 `daily_budget` 挡下）。

同一个读者还是 canary 回执的权威：`scripts/cyberboss-watchdog-canary.js` 的 `inspectCursorDrain`（`:512`、`:928`）用「游标已推进过那条回复」证明回执送达。读者停用后 `cursorCommittedAt` 永远为空，所以 canary 在 2026-10-08 23:14（当时 cyberboss/weflow/uia 全绿）仍以 `CANARY_TIMEOUT: ingested receipt is pending` 失败。

## Decision

- 新增脚本级单一事实源：

  ```powershell
  $WeFlowInboxRequired = (Get-ProjectEnvValue -Name "CYBERBOSS_ENABLE_WEFLOW_INBOX") -match "^(?i:1|true|yes|on)$"
  ```

  `Get-WeFlowFunctionalHealth` 里原有的局部同名判断改为复用它（读者健康检查早就按这个开关短路，游标检查没有跟上）。
- `Get-CombinedInboxQueueHealth` 新增 `[bool]$WeFlowInboxRequired = $true`：
  - main 队列 `-Required $WeFlowInboxRequired`；canary 队列 `-Required ($CanaryConfigured -and $WeFlowInboxRequired)`；
  - 并且**未启用的游标不进 `$requiredQueues`** —— 仍按 `main` / `canary` 字段照常报告（`configured=false`、`reason="disabled"`、保留 pending 计数供人工查看），但**不计数、不参与 poll 就绪与 overall healthy**，否则 `pendingCount=32` 会继续喂养 canary 的 durable_backlog 分支。
- 实时快照调用点 `Get-HealthSnapshot` 显式传 `-WeFlowInboxRequired $WeFlowInboxRequired`；参数默认 `$true` 保留所有历史调用者与测试夹具的契约（改动的语义只落在"这条部署关掉了旧读侧"这一种配置上）。

## Verification

- 新增单测 `test/watchdog-policy.test.js` → "a disabled WeFlow inbox reader retires both cursors instead of reporting a backlog that cannot drain"：同一份陈旧夹具下，`-WeFlowInboxRequired $true` 仍报红（`healthy=false`、`pendingCount=1`、`reason=main_stale_pending_event`），`-WeFlowInboxRequired $false` 报 `healthy=true`、`pendingCount=0`、`oldestAgeSeconds=null`、两个队列 `reason=disabled`。
- 真机 `-Mode Status`（只读）改前 / 改后：`inboxQueue` 从 `{healthy:false, pendingCount:32, oldestAgeSeconds:241727, reason:"main_stale_pending_event"}` 变为 `{healthy:true, pendingCount:0, oldestAgeSeconds:null, reason:""}`，`outgoingPoll.ready/healthy=true`；`cyberboss` / `weflow` / `uiaBridge` / `weixin` / `sendSource` / `pendingInbound` / `deferredReplies` / `activity` 不变。
- `node --test test/watchdog-policy.test.js test/powershell-encoding.test.js test/watchdog-runtime-prerequisites.test.js test/watchdog-hidden-launch.test.js`：除 "watchdog process health requires both a live PID and the expected command identity" 的第 3 条源文本断言外全绿。那条**在未改动的 HEAD 上同样失败**（HEAD 与工作副本切同一段 `Get-HealthSnapshot`，`Test-VerifiedPidAlive -PidValue $uiaPid -CommandPattern $UiaCommandPattern` 都不在里面 —— 源码已改用 `Test-UiaBridgePidVerified` 包装），属既有失败，不记在本改动头上。
- 编码纪律：改这个 `.ps1` 必须保住 **UTF-8 BOM**。本次实测 `edit` 工具会把 BOM 吃掉，PowerShell 5.1 随即按 ANSI 解码中文注释并报 `Unexpected token '鈾伙笍'`；`[System.IO.File]::WriteAllBytes` 补回 `EF BB BF` 后 `Parser::ParseFile` 通过、`test/powershell-encoding.test.js` 通过。

## Alternatives considered

- **重新打开 `CYBERBOSS_ENABLE_WEFLOW_INBOX`，让旧读者把两个游标继续推进**：最强理由是它一次修好两处（`inboxQueue` 与 canary 的游标回执证明本来就是围着这个读者设计的），而且只是改一行配置。否掉的原因：这条读侧已经**物理上死了**（`lib/wcdb_api.dll` 授权失效、`wcdb_init` 返回 `-1000`，见 DB 入站笔记），打开只会得到一批 `messages_http_500`；而且它会和 DB 直读入站并存，同一账号双读者重复投递的风险是通道模式变更，不该由维修轮次单方面翻这个开关。
- **把入站健康改成盯活的 DB 游标（`wechat-db-inbox-cursor.json`）**：最强理由是"监控在跑的那条路"永远比"别再要求死掉的那条"更正确，DB 游标的 `lastPollAt` 每 800ms 推进，天然满足新鲜度。否掉的原因：这是**新增能力**（新游标 schema 的解析、新的 reason 码与 stale 阈值、新的失败语义），需要设计而不是修故障；本轮先把不可满足的告警拿掉，DB 侧监测留作后续 feature。
- **只修数据：清空 32 条 `pendingEvents` 并刷新 `polledThrough` / mtime**：最强理由是零代码改动、不碰看门狗。否掉的原因：**结构上无效** —— `outgoingPoll.healthy` 还要求游标文件 mtime 在 30s 内，没有读者就永远不新鲜；伪造一个"刚写过"的 mtime 是对看门狗说谎，下一次心跳立刻又红。
- **什么都不做，等 `daily_budget` 到点让机械 Restart 处理**：最强理由是重启是系统自带路径、不需要人改代码。否掉的原因：重启不改变任何游标状态（2026-10-08 23:45 那次 Restart 之后 `inboxQueue` 照旧红），只会再消耗一次预算，并顺手停掉启动侧不会拉起的 8776 UIA 桥。

## Consequences

- 收益：`inboxQueue` 不再是一条永远不可满足的告警，心跳的 `Restart` 订单少一个来源；canary 的 `durable_backlog` 需求分支不再被 32 条幽灵积压喂着（它仍会按自己的日程/空闲门正常跑）。
- 收益：两个游标仍在快照里逐队列可见（`main` / `canary` 字段 + `reason=disabled`），退役的是"要求"，不是"可观测性"。
- 代价：`.env` 若重新打开 `CYBERBOSS_ENABLE_WEFLOW_INBOX`，行为自动回到"要求两个游标"，但这条路径**没有真机回归**（本机没有可用的 WeFlow 读侧），只靠单测夹具覆盖。
- 未覆盖（本轮明确不修）：canary 的**第二半** —— `cyberboss-watchdog-canary.js` 仍把「游标推进」当作回执证明，读者停用时它照样会 `CANARY_TIMEOUT`；要么把回执判据换到 DB 入站游标，要么显式声明这条部署不做游标回执证明。`replyobligations=store_invalid`（看门狗只认 `sourceProvider=weflow-uia`，账本里已有 4 条 `wechat-cua` 且 integrity 为 `recovered_corrupt`）同样未修。
- 未覆盖：只改了本检出。计划任务 `Cyberboss Heartbeat Watchdog` 跑的就是这份（`scripts/cyberboss-watchdog-hidden.vbs` → `D:\Projects\cyberboss\scripts\cyberboss-watchdog.ps1`），但 `D:\Projects\cyberboss-worktrees\cua-portable-v2\scripts\cyberboss-watchdog.ps1` 的副本仍是旧版（两处此前哈希相同）；下次在两处都跑服务前需要同步同一个补丁。
