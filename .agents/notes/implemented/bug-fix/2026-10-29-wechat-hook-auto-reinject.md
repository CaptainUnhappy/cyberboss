# Agent Note: 微信重启带走注入钩子，Cyberboss 自己重注

Status: implemented

## Problem

2026-10-29T11:07Z（本地 05:07）用户重启微信客户端，Cyberboss 的进程一个都没死，出站却全哑：

- Bridge（pid 15424，10-28 02:32 起）一直在跑，DB 轮询照常收到入站消息；
- 19088 上的注入钩子随旧 Weixin.exe 一起消失，而注入器进程（pid 20964，10-15 起）还在空转、心跳还在写——`inject_bridge.py --status` 报 `bridge worker: alive`、`bridge serves: unknown`；
- `CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE=strict` 的账户守卫查不到 19088，于是**每一条出站**都被拒：
  `WeFlow UIA inbound acknowledgement failed: wechat-bridge account could not be confirmed ... (connect ECONNREFUSED 127.0.0.1:19088)`。

整套栈里没有任何组件负责把钩子挂回去：`scripts/cyberboss-fix-wechat-hook.ps1` 是人工一键脚本。用户不喊，钩子就一直掉着。

第二个事实决定了修复形态：**本机注册的看门狗任务实际是 `PT15M`**（`scripts/install-cyberboss-watchdog-task.ps1` 的默认值是 `PT2M`，但现场任务的 Trigger 写着 15 分钟，日志 05:14:50 / 05:29:55 / 05:44:35 正好 15 分钟一轮）。把自愈挂在看门狗一轮里，故障窗口最长就是 15 分钟——对"微信重启后一条回复都发不出去"来说太慢。

## Decision

- 新增 `scripts/cyberboss-hook-guard.ps1`，单一职责：探测 `http://127.0.0.1:19088/api/userInfo`，身份不等于 pin 时按 pin/deny 重新注入。三种模式：`Once`（探测并按需修复）、`Status`（只读，输出一份 JSON）、`Repair`（操作者强修，忽略冷却与预算）。
- 决策是纯函数 `Get-HookGuardDecision`，返回 `healthy` / `backend_not_bridge` / `missing_pin` / `target_missing` / `cooldown` / `budget_exhausted` / `inject` 之一。修复顺序沿用 10-15 的既有约定：写 `stop.txt` → 心跳失活后清残留 `inject_bridge.py` → 隐藏窗口 `Start-Process` 注入 `--wxid <pin> --deny-wxid <deny>` → 轮询 `/api/userInfo` 直到身份等于 pin（默认 45s）。
- 调度：新增计划任务 **`Cyberboss Hook Guard`**，`PT2M`、`IgnoreNew`、`PT5M` 上限，经 `scripts/cyberboss-hook-guard-hidden.vbs`（wscript 隐藏窗口）调用，安装器 `scripts/install-cyberboss-hook-guard-task.ps1` 带 `-PrintDefinition` 供测试核对。恢复窗口因此是 ≤2 分钟，而不是看门狗那 15 分钟。
- 看门狗仍保留一次内嵌调用：拿到 `Local\CyberbossHeartbeatWatchdog` 互斥锁后、`Get-HealthSnapshot` 之前跑 `-Mode Once -InvokedBy watchdog`，输出并入看门狗日志。它是第二道网（任务被停用/被改参数时仍有机会修），不是主路径。两边都持有 `Local\CyberbossHookGuard` 互斥锁，不会并发注入。
- fail-closed：pin 为空、注入器或 python 缺失、`--list` 里没有 pin 账号，一律不注入，只写日志并以 exit 2 退出。`CYBERBOSS_WECHAT_SEND_BACKEND` 不是 `bridge` 时直接跳过。
- 节流：**失败**后冷却 5 分钟；**成功修复不阻断下一次掉线**（连续重启两次微信就该重注两次），防抖交给每小时 6 次上限。状态落在 `~/.cyberboss/cyberboss-hook-guard.json`（最近 50 次尝试），日志只在状态翻转时追加。
- 探活连续 3 次失败才判定不健康，单次抖动不会触发重注。

## Testing

- `test/hook-guard-policy.test.js`（6 条，`node --test` 全绿）：决策矩阵、冷却与每小时预算、`Repair` 强制、成功修复后再次掉线立即 inject、`--list` 解析（含 `[DENIED]` 与 `identity=unknown` 行）、env 解析与过滤、状态文件往返。
- `test/hook-guard-launch.test.js`（3 条）：`cscript --print-command` 解析出的命令带 `-Mode Once -InvokedBy task`、VBS 用 `shell.Run(command, 0, True)`、安装器 `-PrintDefinition` 是 `PT2M/PT5M/IgnoreNew` 且走 `Register-ScheduledTask`。
- 本机演练（真实微信双开现场）：
  - 钩子健康时 `-Mode Once` 只读退出：`healthy wxid=wxid_ty69l7hjiqt012`；
  - `stop.txt` + 杀掉注入器模拟重启：`repaired wxid=wxid_ty69l7hjiqt012 injectorPid=30232`（约 15s），`/api/userInfo` 恢复 pin 身份；
  - 冷却窗口内再次掉线：`deferred cooldown last attempt was 119.5 seconds ago`；`-Mode Repair` 强制修复成功；
  - 成功修复后再次掉线：立即 `repaired`（新语义生效）；
  - 出站复测：`{"dispatched":true,"verified":true,"message":"send_text ok"}`。
- 调度验证：任务注册后 `Interval=PT2M`，`Start-ScheduledTask` 单次运行 `LastTaskResult=0`；看门狗 05:59 那轮日志出现 `hook guard exit=0 healthy wxid=wxid_ty69l7hjiqt012`（内嵌调用可用）。

## 2026-11-30 增补：心跳陈旧也算不健康

2026-11-30 现场出现第三种半死状态：`/api/userInfo` 仍以 pin 身份应答，钩子守护判 healthy，
但 worker 心跳文件已经 24 分钟没刷新，bridge 每次发送都打
`bridge heartbeat is stale (1215471ms > 15000ms); ... sending over HTTP`。

- 判据从"身份对不对"扩展为"身份对 **且** 心跳新鲜"：`Get-HookGuardDecision` 新增
  `-HeartbeatAgeSeconds` 与 `-HeartbeatStaleRepairSeconds`（配置项 `HeartbeatRepairSeconds = 120`），
  心跳超过 120 秒即判 `inject`，原因写成 `worker heartbeat is stale (...s)`。
- 心跳文件不存在时传 `-1`，视为"未启用该判据"，避免文件缺失导致每 2 分钟重注一次。
- `-Mode Status` 输出新增 `heartbeatAgeSeconds`，一眼能看出是"活着但心跳不动"还是"真死了"。
- 实测：11:24:03 计划任务按新判据尝试重注失败（`WxBridgeWorker active confirmation` 10s 超时），
  11:24:36 重试成功，随后 HTTP 与心跳同时恢复（`heartbeat age 0.3s`）。
- 局限：注入本身偶发失败，守护会按冷却与每小时 6 次预算重试；一次失败不等于永久失效。

## Alternatives considered

- **只把钩子检查挂在看门狗里（最初的实现）**：最强理由是零新增调度面，看门狗本来每轮都要触网探测。否掉的原因：现场任务实际是 `PT15M`，钩子掉线后最长 15 分钟发不出消息；而且这条链路要求看门狗本身健康，钩子故障却可能让看门狗把整个栈判成不健康而触发重启。
- **把看门狗任务重注册回 `PT2M`，不做新任务**：最强理由是恢复到安装器默认值，零新增组件。否掉的原因：看门狗一轮要做全量快照、canary、修复预算与账本判断，15 分钟是现场现状（可能是有意的降频）；为了钩子把它拉回 2 分钟，等于把整套故障判定、日志与外部探测的频率一起翻 7 倍。钩子守护只需要一次 HTTP 探活，独立任务的影响面小得多。
- **再快一点，做成 1 分钟任务**：最强理由是恢复窗口更短。否掉的原因：2 分钟已经够用（注入本身还要 10-20s），1 分钟只是把唤醒次数与日志翻倍，收益边际。
- **把 19088 探测塞进 `Get-HealthSnapshot` 当故障成员**：最强理由是快照就能直接反映钩子状态。否掉的原因：快照 `healthy=false` 会驱动 `Get-WatchdogRepairPlan` 的修复预算、故障指纹与 canary 语义，钩子掉线会污染整套冷却账本；端到端 canary 迟早会把这种故障暴露出来。
- **让 bridge（node）自己重注**：最强理由是谁发现故障谁修，链路最短。否掉的原因：注入要 python + Win32 远程线程 + DLL，bridge 里没有这套能力；bridge 进程本身也可能被重启，把自愈能力放进它内部等于把鸡蛋放在同一个篮子。
- **在注入的 DLL 里做自愈**：物理上做不到——DLL 随客户端进程消失，没有执行载体。

## Consequences

- 收益：微信重启后 ≤2 分钟自动恢复出站，不再需要人喊；每次尝试写进 `cyberboss-hook-guard.log` 与状态文件，可追溯。
- 收益：成功修复后的再次掉线立即处理，连续重启不再有 5 分钟哑窗；失败重试仍有冷却与每小时 6 次上限，不会形成注入风暴。
- 代价：多一个计划任务、一个隐藏启动器与一个安装器脚本；任务被删除/禁用时守护失效——此时看门狗那 15 分钟一轮的内嵌调用是最后的兜底。
- 代价：看门狗每轮多一次 HTTP 探活与一个 powershell 子进程（约 1s），15 分钟一次可忽略；独立任务 2 分钟一次。
- 边界：守护只修钩子。bridge 进程死亡、UIA/weflow 故障仍走原看门狗路径；微信客户端没登录 pin 账号时守护只记 `target_missing`，不会盲目注入到别的账号。
- 未覆盖：`CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE` 若被改成 `warn`，账户守卫不再拒绝错误身份，守护的判据（身份=pin）就只管"钩子在不在"，不管"往外发的是不是对的号"。
