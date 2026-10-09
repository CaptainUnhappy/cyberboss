# Agent Note: 看门狗把退役 WeFlow/UIA 组件当现役故障（部署口径标志）

Status: implemented

## Problem

`\Cyberboss Heartbeat Watchdog` 跑 `D:\Projects\cyberboss\scripts\cyberboss-watchdog.ps1`，而**现役栈是 wechat-db 入站 + CUA 写侧**。脚本里的组件判据仍按已退役的 WeFlow/UIA 栈写，于是把结构性错配报成现役故障并据此计划机械修复。

2026-10-08 启用后的实测链条：

- 18:00 tick：`components=cyberboss,uia,send-source,inboxQueue,replyObligations,canary; confirmation=1/2; inboxPending=32; inboxOldestAgeSeconds=182026; inboxReason=main_stale_pending_event; obligationReason=store_invalid`。
- 22:44:59 计划 `Restart` → 22:53:17 机器人被重启（pid 11424 → 1536），23:2x 又重启一次（1536 → 14960）。
- 维修工被唤醒两次：`cyberboss-repair-wake.json` 记 18:15:03Z、22:45:00Z。
- 23:14 tick 仍 `confirmation=1/2`，即每拍都在朝"再确认一次就动手"走。

三条错配来源：`uiaBridge`/`sendSource`（现役写侧是 CUA）、`inboxQueue`（退役 WeFlow 游标里躺着 32 条约 2.3 天前的旧事件）、`replyObligations`（校验器只认 `weflow-uia`，生产写入器写 `wechat-cua`）。代价是每约 30 分钟一次无意义重启 + 唤醒维修工，而重启对这三条一条都治不好。

## Decision

看门狗新增**部署口径标志**，形状对齐既有的 `$AppServerRequired`：

```powershell
$LegacyStackDeployed = (Get-ProjectEnvValue -Name "CYBERBOSS_WATCHDOG_LEGACY_STACK")  # 缺省 true
```

标志为 false 时，在**唯一的快照构造点**（`Get-HealthSnapshot`，`scripts/cyberboss-watchdog.ps1` 里 `$healthy` 聚合之前）把退役栈的五个组件归一成"未部署"形状：`weFlow` / `uiaAlive`+`uiaProcess`+`uiaReady` / `sourceName="azzy"` / `inboxQueue` / `replyObligations`（每个都补全下游会读的字段：`outgoingPoll`、`pendingCount`、`openCount`、`deferredCount`、`oldestKey` 等）。

- **为什么在快照构造点归一，而不是分散加 8 处 if**：`$healthy` 聚合、`Get-CanaryIdleGateBlockers`、修复计划、通知判定、`Get-WatchdogFailedComponents` 全都消费同一个快照；归一一次，所有下游自动一致。分散加门（原 proposed 里列的 8 处）容易漏一处，漏掉的那处会继续触发修复。
- **仍然真实的信号一个都不动**：`cyberboss`（机器人进程）、`weixin`、`activity`、`pendingInbound`、`deferredReplies`、`mainDelivery`、`app-server`（codex 时）、`canary`。实测证明：把机器人杀掉时 `cyberboss` 依旧判红（18:00 那拍即是）。
- **本机生效方式**：`D:\Projects\cyberboss\.env` 增 `CYBERBOSS_WATCHDOG_LEGACY_STACK=false`（`.env` 里那行只写 ASCII，避免 PS 5.1 的 UTF-8/GBK 混写坑——本次第一版就是把中文注释和这行粘成了一行、导致判据读不到）。

### 与 `49d40e5` 的关系（同一问题的另一半，已由维修工落地）

`49d40e5 fix(watchdog): 不再要求已停用的 WeFlow 入站游标` 用 `$WeFlowInboxRequired`（由 `CYBERBOSS_ENABLE_WEFLOW_INBOX` 推导）把**两个退役 WeFlow 游标移出"必需队列"**，解决的是 `inboxQueue` 与 canary 的 durable-backlog 分支。本标志是它的**超集**：另外覆盖 `uia`/`send-source`/`replyObligations`，并把五个组件的口径统一成"这套栈没部署"。两条同时存在不冲突（`49d40e5` 让队列不再必需，本标志让组件不再算故障）。

### 心跳金丝雀的传输也属于退役栈（2026-10-09 补）

装好"退役组件不算故障"之后，唯一剩下的红是 `canary`。实测它的失败是**传输**而非身份：金丝雀 runner 用 `CYBERBOSS_WEFLOW_BRIDGE_BASE_URL`（8776）发触发，而 CUA 切换后服务日志写 `WeFlow UIA bridge skipped`、**8776 无人监听**，于是每次尝试 270ms 就 `CANARY_REQUEST_FAILED: fetch failed`。也就是说这条组件在本部署上**永远不会绿**。

处置：新增 `CYBERBOSS_ENABLE_WEFLOW_CANARY`（缺省 `true`；本机 `.env` 设 `false`）。关掉时，看门狗把金丝雀报成 `status=disabled / healthy=true / repairable=false`（`New-DisabledCanaryStatus`），并且 `Once` 路径**不再探测它**（不烧预算、不产生假失败）。这与既有模型金丝雀的处理同一原则：状态要如实，"等的东西不存在"不该长期挂红（见 2026-09-28 交接里的同一条）。

同一原则的代价与缺口：这台机器上**端到端自检少了一条**——而 `scripts/repair-verify.js` 同样走 8776 桥发触发，在 CUA 栈上现在也是 `fetch failed`。真正的端到端证明目前只能靠生产流量本身（`wechat-db inbox stats delivered>0` + 真实往来）。让金丝雀/验证脚本改走 CUA 写侧（`src/integrations/wechat-cua/outbound.js`）是后续工作，未做。

**结果**：`-Mode Status` → `healthy=true`（exit 0）；`-Mode Once` 于 2026-10-09 15:44:15 记 `heartbeat healthy`（当天第一次全绿），任务已重新启用（State=Ready）。

### `cyberboss` 组件在计划任务上下文里读不到命令行（2026-10-09 修）

启用后 15:59 那拍报了 `components=cyberboss`（2/2 确认、计划 `Restart`，只被当日预算挡住，`retryAt` 指向 16:14）。两处对照：

- 交互式 shell 里 `-Mode Status` → `cyberboss={alive:true, processAlive:true, identityVerified:true}`、`healthy=true`；
- 计划任务（`wscript` 隐藏窗口）那一拍 → `cyberboss` 红。

原因：`Test-VerifiedPidAlive` 用 `Get-CimInstance Win32_Process.CommandLine` 做身份证明，而**隐藏的计划任务上下文读不到该命令行**（返回空）→ 判成"不存活"。同一个坑脚本里早有记载（UIA 桥那个跨账号进程：`Test-UiaBridgePidVerified` 改用端点归属做代理），而且它还连带废掉了活动文件恢复——`Repair-BridgePidFileFromActivity` 内部的校验走的也是同一个 helper，所以恢复返回 0。

处置（沿用"无法证明 ≠ 证明不存在"）：`Test-VerifiedPidAlive` 增加可选 `-CorroboratingPidFile`；命令行**读得到**时仍以命令行匹配为准，**读不到**时接受**进程自己写的 pid 文件**（`~/.cyberboss/cyberboss.pid`）作为佐证，并记一行日志。判定点只用于核心进程（`$bridgeAlive`），app-server 保持原样。

实测（16:14:30 计划任务那一拍）：日志出现 `pid 31036 command line unreadable in this context; accepted via self-reported cyberboss.pid`，随后 `heartbeat healthy`、退出码 0、机器人 pid 未变。

**同一族还剩一条**：重启通知的派发也走 8776 桥（`sendWeFlowUiaText`），退役后每拍 `retained action=uncertain_pending error=fetch failed`。已把卡住的那条取消（`cancelled` 30 条 / active 0），但这只是清理，**没有解决**"通知/金丝雀/`repair-verify.js` 三条工具都还在用退役桥"这件事——它们要一起改走 CUA 写侧。

## Verification

`cyberboss-watchdog.ps1 -Mode Status`（只读，不触发修复）三组对照：

| 组 | 设置 | `weflow.reason` | `uia.ready` | `sendSource` | `inboxQueue.healthy` | `replyObligations.healthy` |
|---|---|---|---|---|---|---|
| A | `.env` false | `legacy_stack_not_deployed` | true | `azzy` | true（stub） | true（stub） |
| B | 进程环境 false | 同上 | true | `azzy` | true（stub） | true（stub） |
| C | true（旧行为） | `""` | **false** | `""` | true | **false**（`store_invalid`） |

- 缺省/`true` 时与改动前逐字一致（C 组即旧行为）。
- 归一后**唯一剩下的红是 `canary`**：`action=failed, repairable=true`（真实代码缺陷，见下）；`cyberboss/weixin/activity/pendingInbound/deferredReplies/mainDelivery` 全绿。
- `.ps1` 必须保 UTF-8 BOM：本次编辑工具把 BOM 抹掉（首字节变成 `#`），已用 `UTF8Encoding($true)` 写回并复验 `239,187,191`；`[Parser]::ParseFile` 无语法错误。
- `npm run verify-notes` 通过。

## Alternatives considered

- **把任务指向 `cua-portable-v2`**：08:20 的维修报告建议过，但两个脚本 `wechat-db` 都是 0 命中——换检出只是换一份同样的老判据。否决。
- **分散在 8 处加门**（原 proposed 的写法）：判据散在组件归因、`$healthy`、`$blockers`、修复计划、通知判定等 8 个位置，漏一处就继续误判；快照归一是一处。否决。
- **保留红、接受每 30 分钟重启**：今天实测重启打断在飞回合、每小时唤醒维修工一次，且对退役游标和校验器 provider 都不起作用。否决。
- **直接删掉这五个组件检查**：WeFlow/UIA 栈在别的部署（隔离会话那套）仍是生产，删掉就没人替它报警。否决，选标志（默认开）。
- **只清旧状态不改判据**（当天先做的那半：退役 6 条陈旧 pending、取消 20 条卡住的重启通知）：让队列与通知干净了，但组件判据不变仍会判红。部分有效，保留。

## Consequences

- 收益：部署了 db/CUA 栈的机器上，看门狗不再为退役组件计划重启；实测红组件从 6 个降到 1 个（canary）。
- 收益：老部署零行为变化（标志缺省 `true`）。
- 代价：关掉这五个组件后，**那套栈真的坏掉时无人报警**——所以默认开，只在明确部署了 db/CUA 栈的机器上关。
- 代价：`replyObligations` 被静音后，"重启通知没被用户确认"少了一个可见面；真治本是让校验器接受 `wechat-cua` provider（未做）。
- **看门狗仍未重新启用**（本次处置是保持禁用）。原因：`canary=action=failed, repairable=true` 是**真实**缺陷——reserved canary marker 从 wechat-db 入站进来时，处理器传的是收件箱 talker 而非 canary talker，`manifest_identity_mismatch` → 触发被隔离、不回 → `CANARY_TIMEOUT`（08:20 的维修报告已钉住根因与修法）。只要它还红且 `repairable=true`，启用看门狗就会继续每 ~30 分钟计划一次修不好它的重启。
- 下一步（未做）：按 08:20 报告修 canary 路由（让保留 marker 带 canary talker 入站，或让身份校验比对行的真实 sender talker），加一条"canary 触发经 db 入站投递"的回归测试；之后才重新启用任务。
