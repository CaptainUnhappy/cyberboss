# Agent Note: 用环境自检区分「服务死了」和「被人为停了」

Status: implemented

## Problem

2026-11-30 14:33–14:36，另一个会话为了把 `C:\Users\<user>\.cyberboss` 搬到 D 盘，按运维约定做了三件事：
禁用三个计划任务、`-Mode Stop` 停掉 bridge、搬完再 WMI 拉起并恢复任务。对外表现和"服务崩了"完全一样：

- bridge 进程消失、pid 文件指向不存在的进程；
- 我并发启动的实例以 `0xC0000409` 退出（目录被搬走，句柄失效的 fast-fail）；
- 看门狗"反应慢"，因为它的计划任务恰好被临时 Disabled。

排查时只能靠翻另一个会话的记录才能分清是非，这在下次维护/搬家时还会重演。

## Decision

新增 `scripts/cyberboss-env-check.ps1`，一次回答三个环境问题：

1. `~/.cyberboss` 是否仍是**指向非系统盘的 junction**（搬家后应为 `D:\Users\<user>\.cyberboss`）；
2. 三个计划任务（Heartbeat Watchdog / Hook Guard / Service Console）是否存在且**未 Disabled**；
3. `logs/shared-wechat.pid` 是否指向**活着的 bridge**（命令行匹配 `bin/cyberboss.js start`）。

- 两种模式：`-Mode Status` 输出一份 JSON（只读，退出码表达健康与否）；`-Mode Once` 只在**结论翻转**时写日志：
  失败首帧写 `cyberboss-env-check.log` 和 `cyberboss-watchdog.log`，恢复时各写一行 `env check recovered`。
  正常态不落任何一行，避免 15 分钟一条的噪音。
- 挂载点：`scripts/cyberboss-watchdog.ps1` 在 hook guard 调用之后、`Get-HealthSnapshot` 之前以子进程跑一次
  `-Mode Once -InvokedBy watchdog`；它失败只写自己的日志，不影响看门狗判定。
- 状态快照落 `cyberboss-env-check.json`（healthy / reason / stateTarget / bridgePid），便于事后翻。

## Testing

- `test/env-check.test.js`：`-Mode Status` 必须输出可解析 JSON，字段齐全（healthy / stateDir / 3 个任务 / bridge）。
- 现场：搬家后的当前环境 `healthy=true`，`stateTarget=D:\Users\79388\.cyberboss`，三个任务 Ready。
- `-Mode Once` 首跑写入状态文件，重复跑不追加日志（结论未翻转）。

## Alternatives considered

- **单独注册一个每小时计划任务**：最强理由是职责独立、不受看门狗节奏影响。否掉的原因：又多一个隐藏启动器和安装器，
  而看门狗本来每 15 分钟就要跑；把它挂在看门狗上覆盖面更广、维护面更小。
- **塞进 hook guard（2 分钟一次）**：最强理由是发现最快。否掉的原因：hook guard 的职责是"把 19188 的钩子挂回去"，
  混进服务/目录检查会让它的失败语义变模糊；2 分钟一次查任务状态也没有额外价值。
- **让看门狗把 junction 异常当作核心故障直接重启**：最强理由是自愈。否掉的原因：junction 断了重启服务也修不好，
  这属于"要人看"的环境问题；先记录、再让人决定，比盲目重启更安全。
- **什么都不做，靠人记住**：最强理由是没有新增组件。否掉的原因：这次正是靠人翻另一个会话才解释清楚，
  下次维护时同样的误判会再来一遍。

## Consequences

- 收益：以后再出现"进程没了"，看门狗日志里会先有一行 `env check FAILED state=... / task=... / bridge=...`，
  能立刻区分人为停机和真实崩溃。
- 收益：搬家/改任务这类维护如果忘了恢复，最迟 15 分钟会被点名。
- 代价：看门狗每轮多一个 powershell 子进程（约 0.5–1s），15 分钟一次可忽略。
- 边界：只检查"环境事实"，不修任何东西；junction 丢了、任务被禁用都需要人工处理。
