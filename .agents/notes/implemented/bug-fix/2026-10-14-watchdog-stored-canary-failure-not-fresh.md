# Agent Note: 心跳不再把「没探测过的」旧 canary 结果当成新鲜失败

Status: implemented

## Problem

2026-10-14 的两次故障单（05:59Z 与更早的 04:14Z）指纹完全相同：`canary=action=failed,repairable=true`，`plannedRepair=Restart`。但那条 `failed` 并不是这次心跳的观测，而是 **canary 排程文件里最后一次完成的结果**（`lastStatus=failed`、`lastAttemptAt=2026-10-14T02:59:09Z`，此后由于 routine 4/24h、urgent 4/24h 两条预算都耗尽，runner 一次都没再跑过）。

心跳的 canary 分支链（`cyberboss-watchdog.ps1` 的 `$canaryInvoked` 段）只在特定条件下给 canary 结果打标签：

- `Test-CanaryIdleGate` 通过 → 真的探测；
- 有 fresh durable work / activity busy / outgoingPoll 未就绪 → `Set-SnapshotCanaryResult -Deferred`（`healthy=$null`）；
- `activity.idle` 且 `userIdleSeconds < CanaryUserQuietSeconds` → `deferred_recent_user`（`healthy=$null`）。

漏掉的是这两条都不成立的情形：**人在用桌面**（`Test-DesktopInputIdleGate` 要求桌面输入空闲 ≥ 300s，见 `Test-CanaryIdleGate` 的最后一项）而**微信已经安静很久**（`activity.userIdleSeconds` 已 ≥ 300，`deferred_recent_user` 那条不成立）。此时链式 `if/elseif` 一路落空，`$snapshot.canary` 保持 `Get-HealthSnapshot` 读到的排程状态：`healthy=$false`、`action="failed"`、`repairable=$true`。

后果有两层：

1. `Test-CanaryDeferredOnly` 只认 `$CanaryDeferredActions` 里的 action（`budget_wait`/`not_due`/`waiting_retry`…），`failed` 不在其中，于是它被判成"确认了的可修复故障"，`Update-WatchdogFailureObservation` 每次心跳把指纹确认数 +1；
2. 两次确认后 `Get-WatchdogFailureDisposition` 给出 `repair` → `Get-WatchdogRepairPlan` 给出 `Restart`。日志实证：`[2026-10-13 22:14:45] heartbeat unhealthy components=canary; fingerprint=canary=action=failed,repairable=true; repair=Restart; escalated=False; allowed by guard` 之后 **04:14Z 真的执行了 Restart**，停掉 8776 UIA 桥（round 15 我手工拉回的那次）；`[2026-10-13 23:59:48] repair session woken components=canary reason=mechanical repair blocked by daily_budget; planned Restart` 则是本轮把我叫醒的同一指纹。

也就是说：**只要桌面有人、微信没人说话、canary 预算又耗尽，心跳就会每 15 分钟拿一条几小时前的旧失败去申请一次重启**，而这条路径的意图恰恰相反 —— 代码里写得很清楚（`$canaryWaitingOnly` 分支的注释）："A scheduler wait never authorizes a restart, even when an earlier completed probe already accumulated the confirmation threshold."

## Decision

- 新增 `Set-SnapshotStoredCanaryUnverified`（紧跟 `Set-SnapshotCanaryResult`）：保留排程里的诊断字段（`status`/`error`/`lastAttemptAt`… 供人看），但把它标成**未验证**：

  ```powershell
  $Canary.status = "deferred_no_probe"
  $Canary.action = "stored_unverified"
  $Canary.healthy = $null      # unknown 既不是成功也不是失败
  $Canary.attempted = $false
  $Canary.repairable = $false  # 排程等待永不授权重启
  $Canary.detail = "no canary branch ran this heartbeat; ... (blockers=<gate blockers>)"
  ```

  `blockers` 取自既有的 `Get-CanaryIdleGateBlockers`，所以状态里会直接写清是哪道闸拦的（本次是 `desktop_recent_input`）。
- 心跳分支链补上最后一条 `elseif (-not $canaryInvoked)` 作为显式兜底，调用上面这个函数。之所以不是简单沿用 `-Deferred`：`-Deferred` 只改 `status`/`healthy`，**不动 `action`**，而 `Test-CanaryDeferredOnly` 看的是 `action`；这里必须让 action 也变成"等待"语义。
- `$CanaryDeferredActions` 增加 `"stored_unverified"`，与其他等待态一致（该动作因此也满足 `Test-CanaryDeferredOnly`；`test/watchdog-policy.test.js` 里枚举全部等待动作的那条测试同步更新）。
- 结果：这种情况快照的 canary 是 `healthy=$null`，canary 不再进 `$failed`，`Test-CanaryVerificationPending`（基础设施健康 + canary 未知）把它转成 `action="verification_pending"` + `exit 0` —— 不累计确认、不消耗修复预算、不唤醒维修会话，也不会执行 Restart。criterion 不变：**真的探测失败**（`attempted=true`、`action="failed"`）照样累计确认并申请修复。

## Verification

- 新增单测 `test/watchdog-policy.test.js` → "a canary that was not probed this heartbeat is unverified, never a fresh failure"（library-only 模式直接调用函数）：
  - 改前 `Get-WatchdogFailedComponents` 把这种快照读成 `canary`；调用后读成空串（不再被当作可修复故障）；
  - `healthy=null`、`status=deferred_no_probe`、`action=stored_unverified`、`attempted=false`、`repairable=false`，`detail` 含 `desktop_recent_input`；
  - `Test-CanaryDeferredOnly` 与 `Test-CanaryVerificationPending` 均为 `true`；
  - 源码顺序断言：兜底标签必须在 `$failed = @(Get-WatchdogFailedComponents ...)` 之前（即抢在修复规划之前生效）。
- `node --test test/watchdog-policy.test.js`：41 项里 40 通过。唯一失败是既有的 `watchdog process health requires both a live PID and the expected command identity`（断言源码里仍有 `Test-VerifiedPidAlive -PidValue $uiaPid -CommandPattern $UiaCommandPattern`，而源码早已改用 `Test-UiaBridgePidVerified -PidValue $uiaPid`）—— 与 round 4 记录一致，在未改动的 HEAD 上同样失败，与本改动无关。
- 编码纪律：改 `.ps1` 必须保住 **UTF-8 BOM**。实测 `edit` 工具又把首三字节吃成 `5B 43 6D`（`[Cm`）；补回 `EF BB BF` 后 `test/powershell-encoding.test.js` 通过、`Parser::ParseFile` 无错、`npm run check` 退出 0。

## Alternatives considered

- **只在修复规划处过滤：`Get-WatchdogFailedComponents` 里改成 `canary.healthy -eq $false -and $Snapshot.canary.attempted -eq $true`**：最强理由是它一次性堵住所有"没探测却报失败"的来源，改一行就够。否掉的原因：`attempted` 是**本次进程内**的字段，用 `Read-CanaryStatus` 重建的快照里它来自排程文件的上一次落盘（`attempted` 并不总是可靠地表示"这次探测过"），而且会把"上一次探测真的失败、这次还没轮到再探测"这条合法路径一并静音 —— 那条路径正是两确认升级机制赖以工作的证据流。改在**打标签的地方**，语义才落在"这次到底观测到了什么"。
- **让落空的情形走 `Set-SnapshotCanaryResult -Deferred`**：最强理由是完全复用既有开关、不加新函数。否掉的原因：`-Deferred` 不改 `action`（仍是 `failed`），`Test-CanaryDeferredOnly` 因此仍判 false —— 这正是本次 bug 的形状；而且它的固定 detail（"while durable work is actively draining"）在这里是错误的解释。
- **把 `Test-CanaryIdleGate` 放宽，让桌面有人时也能探测 canary**：最强理由是"能探测就不会有陈旧状态"。否掉的原因：canary 需要把消息打进真实微信会话，抢前台是它的固有代价，桌面输入空闲门是刻意的；放宽等于让机器人在人打字时抢焦点。
- **把桌面输入空闲门并入 `deferred_recent_user` 的判据（即用 `desktopIdleSeconds` 代替 `userIdleSeconds`）**：最强理由是它精确覆盖"人刚动过桌面"这一种情况，改动也小。否掉的原因：只覆盖一种情形，`Test-CanaryPrerequisites` 不满足、`poll_not_ready`、`reply_obligations_pending` 等其余落空路径照样漏；兜底必须按"没有任何分支跑过"来判定，而不是再列举一种理由。
- **什么都不改，等预算解冻让它自己探测**：最强理由是预算本来就是设计内的抑制，且本轮渠道经 repair-verify 验证是好的。否掉的原因：这不是"等待"而是**误报 + 破坏**：等待期间心跳会持续把旧失败确认为新故障，预算一解冻就执行 Restart（04:14Z 已经发生过一次，代价是 8776 桥被杀），而且每 15 分钟唤醒一次维修会话，正是本次故障单的来源。

## Consequences

- 收益：桌面有人、微信安静、canary 预算耗尽这三种情况叠加时（本机常见），心跳不再把几小时前的旧失败当成新鲜事实；不会再因陈旧 canary 触发 Restart，也不会每 15 分钟产生一张维修工单。
- 收益：这种状态的快照自解释 —— `canary=deferred_no_probe/stored_unverified`，`detail` 带 `blockers=desktop_recent_input`，一眼能看出"没探测过"而不是"探测失败"。
- 代价：canary 预算耗尽期间，`canary=action=failed` 将**不再**驱动任何机械修复（快照把未验证的 canary 记为未知）。这是有意的、与 `$canaryWaitingOnly` 分支既有注释一致的语义：调度等待不授权重启；真正能驱动修复的是 `attempted=true` 的探测失败。若希望"陈旧失败也能催修复"，那是另一条策略设计（例如让 runner 在预算内保留一次重试权），不在本次范围。
- 代价：本轮同样是**未提交**（工作副本另有其它会话未提交的多文件改动）；运行中的心跳计划任务读的就是这份工作副本，所以修复已生效，但请勿被 checkout/stash 冲掉。`.ps1` 的 BOM 必须保住（上面已写入验证）。
- 未覆盖：本轮不动 canary 的预算常量、不动 `restart notification` 那条长期 `primaryTalker must differ from canaryTalker` 配置阻塞（日志里 2026-10-09 起 6 条待发通知一直 retained），也不动 `Ensure-WeixinStarted` 只看进程、watchdog Restart 不拉回 8776 桥等跨轮次问题。
