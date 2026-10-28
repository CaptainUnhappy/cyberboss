# Agent Note: 服务控制台窗口由计划任务拉起，不再挂在 agent 会话里

Status: implemented

## Problem

2026-10-14 已经记过一次：从 agent 会话里 `Start-Process` / `Cyberboss-Start.bat` 拉起的机器人会落在那次命令的作业对象里，命令收尾时整棵树被收割（[meinv 那篇](../bug-fix/2026-10-14-meinv-orphan-ack-echo-ledger.md) 的「运维坑」）。当时给的操作配方是临时建一个一次性计划任务。

2026-10-27 又复发了：20:24 机器人日志停在 `wechat-db inbox stats`，20:46 看门狗重启后的实例卡在 `dsh request timed out: initialize`（见 [ACP initialize 超时那篇](../../proposed/bug-fix/2026-10-27-acp-initialize-timeout-wedges-startup.md)）。用户的要求是两件事：服务不要依赖 DSH 会话存活；启动和日志要在一个独立 cmd 窗口里可见。

现有入口都不满足：

- `Cyberboss-Start.bat` → `cyberboss-service.ps1 -Mode Start` 把服务 detach 到后台，没有窗口，也没有本次启动的实时日志（日志只在 `cyberboss.service.<stamp>.out.log` 里）。
- 直接 `npm run shared:start` 有窗口有日志，但窗口是调用者的子进程；从 agent 会话里运行时，窗口和机器人一起被作业对象收割。

## Decision

- 新增 `Cyberboss-Console.bat` → `scripts/cyberboss-console-open.ps1`：注册并运行计划任务 `Cyberboss Service Console`，任务动作是 `cmd.exe /c scripts\cyberboss-console.cmd`。
  - principal 是 `Interactive`（当前用户、只在登录时运行），所以窗口落在操作员桌面上；`ExecutionTimeLimit=0`（不限时）、`MultipleInstances=IgnoreNew`。
  - **必须由计划任务拉起**：任务动作的父进程是 `svchost.exe`（Task Scheduler，session 0），不在 agent 的作业对象里，DSH 关闭不会连带收割。实测进程链是 `bot ← shared-start ← cyberboss-console.js ← cmd.exe ← svchost.exe`。
- 窗口里的链路：`cyberboss-console.cmd` → `node scripts/cyberboss-console.js` → `node scripts/shared-start.js` → `node ./bin/cyberboss.js start --checkin`。
- `cyberboss-console.js` 把子进程 stdout/stderr 同时写到窗口和 `~/.cyberboss/logs/cyberboss-console.<stamp>.log`；窗口是服务的父进程，**关闭窗口 = 停止服务**（banner 里写明），Ctrl+C 由 bot 自己的 SIGINT 处理优雅停止；服务退出后窗口保留并等待回车，方便看退出码。
- 任务常驻注册（窗口关闭后状态回到 Ready）；`-Remove` 删除任务。再次运行 `Cyberboss-Console.bat` 时若任务仍在 Running，直接提示「已经开着」，不重复启动。

## Verification

实测（2026-10-27 21:45，本机 session 8）：

- `powershell -File scripts\cyberboss-console-open.ps1` 返回 0，任务 Running，窗口标题 `Cyberboss Service - live log` 在 `EnumWindows` 里 `IsWindowVisible=True`。
- 进程链：bot 17792 ← shared-start 63948 ← console.js 69184 ← cmd 69300 ← `svchost.exe` 2432（session 0）。**没有 DSH 祖先**。
- 日志副本 `cyberboss-console.20261027-214519.log` 依次出现 `bootstrap ok`、`wechat-db inbox enabled`、`inbox delivered`、`stats polls=1`；`cyberboss-pipeline-activity.json` 的 pid 更新为 17792，`updatedAt` 每轮刷新。
- `node --check scripts/cyberboss-console.js` 通过；`Parser::ParseFile` 解析 `cyberboss-console-open.ps1` 无错误。

## Alternatives considered

- **`Start-Process` / `start ""` 开窗口**：最强理由是零依赖、一行命令。否决原因：它就是 10-14 事故里的形态，窗口和机器人都在调用者的作业对象里，DSH 一关全没；`detached:true` + `unref()` 也挡不住作业对象级收割。
- **`explorer.exe 脚本.cmd`**：最强理由是窗口一定可见，也天然脱离调用者进程树。否决原因：计划任务有稳定的任务身份，能查 Running/Ready、能幂等重跑、能 `-Remove`；explorer 的方式没有状态可查，Explorer 重启或忙碌时行为不确定，排障时说不清「窗口到底起没起」。
- **把窗口做成纯日志查看器，服务由后台 detach 实例提供**：最强理由是误关窗口不会停服务。否决原因：用户要的是「窗口启动服务并显示日志」，一个窗口同时承担启停与观察最符合心智；后台 detach 正是难看清故障的那条路径。代价（误关即停）已经在 banner 里写明，`Cyberboss-Start.bat` 仍是无窗口备选。
- **Windows 服务 / NSSM**：最强理由是开机自启、不依赖登录会话。否决原因：这条栈需要操作员桌面（微信窗口、CUA、注入器），服务化会换掉会话与桌面，等于复制 RDPWrap 那套隔离问题。

## Consequences

- 收益：服务不再依赖 DSH 存活；启动、实时日志、退出码在同一个窗口里，操作者第一次能在现场看到 `dsh request timed out: initialize` 这类启动失败。
- 收益：日志有副本（`cyberboss-console.*.log`），窗口关掉后仍可复盘，不必再从 service 日志的时间戳倒推。
- 代价：多一个常驻计划任务，每次启动多一个 console 日志文件（当前没有清理策略，需要时手动删）。
- 代价：关窗口会停服务，误关的恢复成本是一次重新启动；窗口也不跟着看门狗走——看门狗若在别处重启服务，窗口会停在「已退出」，它只负责这一次启动的观察。
- 未覆盖：`npm run check` 不检查新增的 `.cmd` / `.ps1`（`node --check` 只查 JS），本轮验证是实测加解析检查，没有自动化测试。
