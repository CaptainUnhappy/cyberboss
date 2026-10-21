# Agent Note: 修复后的健康等待要活过「活动快照还没写」的那段 bootstrap

Status: implemented

## Problem

2026-10-19 02:00 的故障单是 `cyberboss` + `activity`（核心进程已死、活动快照随之陈旧）。看门狗按设计执行了 `Restart`：02:00:12 新核心起来（pid 42520），02:00:15 控制器报 "Cyberboss started successfully"。

但 02:00:52 的**修复后验证判定为失败**：`action=repair_failed`、`detail=cyberboss,activity`、`lastRepairOutcome=repair_failed`、`ineffectiveRepairCount=1`。而同一份快照里：

```json
"cyberboss": { "pid": 42520, "alive": true, "identityVerified": true },
"activity":  { "ready": false, "healthy": false, "pid": 33724, "ageSeconds": 1715,
               "updatedAt": "2026-10-19T01:32:14Z", "reason": "activity_pid_mismatch" }
```

`activity` 里那个 `pid 33724 / updatedAt 01:32:14` 是**死掉的那个实例**留下的——新实例还没写出第一份快照。原因在启动路径上：`PipelineActivityStore`（`src/core/pipeline-activity-store.js`）构造时只记 `startedAt`，真正落盘要等 `start()`，而 `start()` 在 bootstrap 之后（dsh-acp runtime、DB reader、语音模型 sherpa-onnx…）。实测这次 bootstrap 超过 40s。

等待窗口是 `Wait-WatchdogInfrastructureRecovery -TimeoutSeconds 30`（每 500ms 轮询 `Test-SnapshotInfrastructureHealthy`）——于是窗口在 02:00:52 到期，正好落在新实例还没落盘的空档里。

这不是"判定不准"的小瑕疵，它有连锁代价：

- `Set-WatchdogRepairOutcome -Ineffective` 把 `ineffectiveRepairCount` 从 0 抬到 1，并记下 `lastRepairFailureFingerprint=activity=activity_snapshot_stale|cyberboss`；
- `Get-WatchdogRepairPlan`：同一指纹在 `SameFaultRetryHours` 内再次故障时，`repair_failed` 属于 ineffective，于是把下一次修复从 `Restart` **升级为 `FullRestart`**——而 FullRestart 会连 WeFlow 一起停掉（本部署的启动侧不拉起它）；
- 操作者看到的状态是 `repair_failed`，而服务其实两分钟后就完全健康了。

即：**一次成功的修复被记成失败，并给下一次修复埋了更重的动作**。

## Decision

- 新增纯函数 `Test-WatchdogActivityBootstrapPending -Snapshot -Ignored`：当且仅当
  1. `cyberboss.alive` 为真，且
  2. 除 `activity` 外**没有**任何其它不健康组件（并尊重调用方的 `-IgnoreMainDelivery` / `-IgnoreReplyObligations`），
  判定为"还在启动中"，不是失败。
- `Wait-WatchdogInfrastructureRecovery` 新增 `-ActivityBootstrapGraceSeconds`（默认 120s）：命中上面那种情形时把等待窗口延长到 `TimeoutSeconds + grace`，其它情形维持原来的 30s 预算（真的坏了就要尽快判定，不能一律等 150s）。
- 语义是"恢复中 ≠ 修复失败"，而不是"把超时调大一点"：只要还有第二个组件坏着，30s 到期照旧判失败。

## Verification

- 新单测 `test/watchdog-policy.test.js` → "a restarted app whose only missing snapshot is its activity file is recovering, not failed"（library 模式直接调用判定函数）：
  - 核心活着 + 只有 activity 陈旧 → `true`（继续等）；
  - 同样快照但核心已死 → `false`（真失败）；
  - 还有 `weixin` 坏着 → `false`；
  - activity 已经健康 → `false`；
  - 调用方的 ignore 开关被尊重（`mainDelivery` 坏但被 ignore → `true`，不 ignore → `false`）；
  - 源码顺序断言：等待函数里 `ActivityBootstrapGraceSeconds` 与 `Test-WatchdogActivityBootstrapPending -Snapshot $candidate -Ignored $ignored` 必须同时存在。
- `node --test test/watchdog-policy.test.js`：42 项 41 通过，唯一失败仍是既有的 `watchdog process health requires both a live PID and the expected command identity`（源文本断言，自 round 4 起在 HEAD 上同样失败）。
- 编码纪律：`edit` 又把 `.ps1` 首三字节吃成 `5B 43 6D`，补回 `EF BB BF` 后 `Parser::ParseFile` 无错、`test/powershell-encoding.test.js` 全绿；`npm run check` 退出 0。
- 真机证据（本轮现场）：02:00:12 起核心 pid 42520；02:00:52 的快照如上面 Problem 一节所引；02:02:13 起活动快照 pid 42520、`healthy=true`。也就是说这次修复实际是成功的，失败判定纯粹来早了。

## Alternatives considered

- **把 `-TimeoutSeconds` 直接从 30 调到 90/120**：最强理由是一行改动、没有新概念。否掉的原因：这是拿一个猜测的常量去赌 bootstrap 时长——本次 40s 超了 30s，下次慢到 130s 又超；而且真的坏掉时（核心没起来）也要白等两分钟，心跳周期被拖长、确认更慢。分情形延长的写法把"等多久"绑在**具体缺失的东西**上。
- **让应用更早写活动快照（在 bootstrap 之前先写一份）**：最强理由是治本——快照本来就该在启动瞬间告诉外界"我还活着，正在启动"。否掉的原因：那要动 `src/core/app.js` 的启动顺序与写入语义（写入时 `snapshotProvider` 还没就绪，得先定义一个"启动中"的载荷），是行为/契约改动，风险与收益都不如先在观测侧把判定做对；可作为后续 feature 提出。
- **在修复后验证前无条件 `Start-Sleep 60`**：最强理由是简单直接。否掉的原因：同样是猜常量，还把每一次修复都拖长 60s；而且和"真的坏了要尽快判"冲突。
- **改 `Set-WatchdogRepairOutcome`，让这种情形不计 ineffective**：最强理由是它直接堵住升级路径。否掉的原因：走到那一步时判定已经完成，把它记成 ineffective 是**如实的**（那一刻确实还没恢复）；该修的是"还该不该等"，不是"记不记账"。
- **手工改 `cyberboss-watchdog-recovery.json`，把这次 `repair_failed` 抹掉**：最强理由是这次判定已被证伪，留着就会让下一次同指纹修复升级成 FullRestart。否掉的原因：那是伪造一份看门狗没做过的判定，而且 recovery 状态有 journal 合并逻辑（`cyberboss-watchdog-repair-attempts.jsonl`），手改主文件可能被合并回原值或造成 integrity 异常。本轮选择如实保留该记录，并在报告里写明它的后果与有效期。

## Consequences

- 收益：启动慢（>30s）的成功修复不再被记成 `repair_failed`，`ineffectiveRepairCount` 不会被这类假阴性抬高，下一次同指纹修复也就不会被无谓地升级成 FullRestart。
- 收益：真失败仍然快速判定——只要还有第二个组件坏着，或核心根本没起来，30s 到期即失败。
- 代价：单次修复的最坏耗时从 ~30s 变成 ~150s（仅当"只剩活动快照没写"时），心跳那一轮的运行时间会相应变长。
- 未覆盖：本轮故障的**主因**——核心进程在 01:32Z 左右死亡——没有定论。证据：上一实例的 stdout 在 `wechat-db inbox stats polls=53430` 之后**直接断掉**（没有异常栈）；stderr 最后写入停在 01:10Z，没有 OOM 之类的致命错误；Windows 事件日志在 19:25–19:45（本地）区间**没有** node.exe 的 Application Error / WER 记录；系统日志也没有非正常关机。结论只能写到"无异常退出的死亡（被外部终止或原生层静默崩溃），无线索可继续"。
- 未覆盖：`repair_failed` 这条记录与 `ineffectiveRepairCount=1` 仍在 recovery 状态里，`SameFaultRetryHours` 窗口内同一指纹再故障时仍会升级为一次 FullRestart。本轮修的是"以后不再产生假阴性"，没有回写历史。
- 未覆盖：`scripts/repair-verify.js` 在本部署仍不可用（发送腿退回退役的 8776 老桥、读腿是 -101 的 WeFlow），round 17 已记录，仍未迁移。
