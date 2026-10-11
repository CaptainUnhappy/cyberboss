# Agent Note: PS 5.1 的 stderr 陷阱 —— canary 反复失败与"无效重启"的根因修复

Status: implemented

## Problem

watchdog 的 canary 在 10-10/10-11 反复失败（`CANARY_EXPIRED`），心跳据此每约半小时到一小时计划一次 `Restart` 修复，重启治不好它，于是 `ineffectiveRepairCount` 涨到 5、`lastRepairOutcome=controller_error`，服务被反复打断。

根因是 **PowerShell 5.1 + `$ErrorActionPreference = "Stop"` 对 native 命令 stderr 的处理**，叠加一个"慢发送"警告：

1. canary 的 trigger 由 `shared-account-send.js` 在 canary.js 进程内通过 CUA 发送。CUA 打字本身要 9–12 秒，when 任一步骤超过 4 秒，`src/integrations/wechat-cua/outbound.js:146` 会往 **stderr** 打一行 `[cyberboss] cua send slow chat=Azzy totalMs=… type:… send:…`（设计如此，用于诊断）。
2. `Invoke-CanaryCheck` 用 `$output = @(& $node.Source @arguments 2>&1)` 捕获输出。**在 Stop 模式下，native 命令写 stderr 的第一行就是 terminating NativeCommandError，异常消息 = 那行 stderr 原文**；`&` 等不到进程自然结束，node 子进程被丢在半路。
3. 后果链（run 18ee0ec4 实测）：canary.js 被中断 → **没有 summary.json** → schedule 里 `activeRunId` 残留 → 下一次调用判 `CANARY_EXPIRED`（error 文本正是 `[cyberboss] cua send slow chat=Azzy …`，见 `cyberboss-watchdog-recovery.json` 的 `lastCanaryError`）→ 心跳记录 `canary=error/error` → 失败指纹 `canary=action=failed,repairable=true` → 确认满 2 次就 `Restart`。
4. **同一模式还有两处**：`Invoke-ModelCanaryCheck`（同构），以及 `Invoke-WatchdogRestartNotification` —— 它的 drain 输出让心跳每 15 分钟刷一行 `pending restart notification drain failed error=传入的对象无效，应为":"或"}"。(658): […]`（PS 解析被污染文本的报错），并把 6 条 uncertain 重启通知永远卡在队列里。
5. **另一个独立病灶**：`Ensure-AzzySource` 是"把 WeFlow UIA 桥的发送源切到 azzy"的物理命令。legacy 栈未部署（`CYBERBOSS_WATCHDOG_LEGACY_STACK=false`，桥不跑）时它每次 repair 都被无条件执行，30 秒连接失败后 throw → repair 被记为 `controller_error`（16:00 的 repair 输出"Cyberboss started successfully"却以失败收场，就是这个）。

## Decision

三处调用统一改走一个新的共享函数 `ConvertFrom-NodeRunnerOutput`（本轮实现在 `scripts/cyberboss-watchdog.ps1` 顶部）：

```powershell
$previousPreference = $ErrorActionPreference
$ErrorActionPreference = "Continue"        # 只为这一对调用放宽 Stop
try {
  $output = @(& $node.Source @arguments 2>&1)
  $exitCode = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $previousPreference
}
$parsed = ConvertFrom-NodeRunnerOutput -Output $output -ExitCode $exitCode
```

`ConvertFrom-NodeRunnerOutput` 扫描所有行，对每个以 `{` 或 `[` 开头的行尝试 `ConvertFrom-Json`，**取最后一次成功解析**；全失败返回 `$null`，由调用点报自己的"no JSON receipt"。这同时处理"stderr 诊断行混入"和"输出多行"两种形态。

`Ensure-AzzySource` 的两个调用点里，通用的 4913 处（每次 repair 后置检查）改为：

```powershell
if ($LegacyStackDeployed) { Ensure-AzzySource } else { Write-WatchdogLog "…skipped: legacy stack not deployed" }
```

判据用既有的 `$LegacyStackDeployed` 变量——与健康快照里同一套归一化（legacy 未部署时 uia/send-source 在快照中就报 healthy）保持同源。

## Verification

- **PS 5.1 对照实验**：`2>&1`、`2> file`、裸 stderr 在 Stop 下**全部抛 NativeCommandError**（消息=stderr 文本）；"局部 Continue + `2>&1` + 取最后 JSON 行"三种用例（干净/带警告/非零退出）全部解析成功。
- **drain 真机对照**：16:44 心跳（旧脚本）还是 `drain failed … (658)`；16:56 心跳（新脚本）变成 `pending restart notification retained action=uncertain_pending …` —— 同一环境、同一数据、错误形态消失。
- **canary 全往返**：清掉当日预算后手动运行，`{"healthy":true,"action":"verified","triggerLocalId":"281","replyLocalId":"282","elapsedMs":26639}`；**同一次运行里 CUA 慢发送警告真的出现了**（`type:11921ms`，正是过去必死的输入），结果不受影响。canary.json 回到 `lastStatus=healthy, consecutiveFailures=0`。
- 文件完整性：UTF-8 **BOM 保留**、全文 CRLF、PS 5.1 Parser 解析 0 错误（编辑中途 BOM 曾被工具剥掉，已恢复——`.ps1` 无 BOM 会被按 GBK 解析，这是本仓库 9-28 的旧伤）。

## Alternatives considered

- **把 stderr 重定向到文件（`2> $tmp`）分离流**：语义上最干净，但 PS 5.1 实测**同样抛 NativeCommandError**（stderr 只要产生错误记录就触发），不能解决"node 被中途丢弃"。否决。
- **只改解析（保留 `2>&1`，取最后 JSON 行）**：能修"结果被污染"，但修不了"Stop 下 stderr 立即抛错、子进程被丢"——run 仍会无 summary 地消失。必须与局部 Continue 一起。否决单独使用。
- **用 `Start-Process -RedirectStandardOutput/-Error` 双文件重构三处调用**：可行且信息更全，但改动面大（错误码、超时、清理都要重写），而最小方案已全部通过实测。本轮未选（若将来要加"每次运行的 stderr 落盘诊断"，从这条走）。
- **调高 outbound.js 的 4 秒慢发送阈值**：只是把触发条件推远，其它 stderr 行（minimized 警告等）还会踩雷，而且覆盖了通用的发送诊断。否决。
- **（Ensure-AzzySource）读 `CYBERBOSS_ENABLE_WEFLOW_INBOX` 判断**：也能用，但快照归一化用的是 `$LegacyStackDeployed`；两者语义重叠，用后者避免出现"第二套判据"。否决前者。

## Consequences

- 收益：canary 对"慢发送"免疫（它会完整跑完，慢只会出现在 stderr）；drain 的 "(658)" 刷屏消失，uncertain 通知恢复被正确读取（"retained"）；repair 不再被退役桥拖成 `controller_error`。
- 代价：新增共享函数 `ConvertFrom-NodeRunnerOutput`（三处调用必须与它保持一致）；解析从"整段 parse"变成"逐行扫描"，开销可忽略。
- 未做：`ResetAzzySource` 修复分支（`cyberboss-watchdog.ps1` 约 4830 行）没有加 legacy 守卫——当前部署下不可达（send-source 在快照里已被归一化，不会进 failed 列表），若未来可达同样会卡 30 秒。
- 遗留：3–6 条 uncertain 重启通知仍在队列里等 drain（Ally 会话的输入框残字已消失，残字曾是 `refusing to type over it` 的直接原因；它们发出与否由下一次桌面空闲时的 drain 决定）。
