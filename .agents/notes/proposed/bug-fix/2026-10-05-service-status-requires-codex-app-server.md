# Agent Note: 服务控制器在 dsh-acp 运行时下永久判不健康（正规启停路径失效）

Status: proposed

## Problem

`cyberboss-service.ps1` 自己算过一遍"这个部署需不需要 codex app-server"：

```
$ServiceRuntime = Get-ProjectEnvValue -Name "CYBERBOSS_RUNTIME"   # 缺省 codex
$AppServerRequired = $ServiceRuntime.Trim().ToLowerInvariant() -eq "codex"
```

启动循环（`Start-CyberbossService`）也按它放行（`$appServerIdentityReady = -not $AppServerRequired -or ...`）。但**状态判定没有**：

`Show-ServiceStatus`（`scripts/cyberboss-service.ps1:1217`）的返回值是

```
$bridgeAlive -and $appServerAlive -and $ready -and $weFlowFunctionalReady -and $uiaHealthy
```

其中 `$appServerAlive` 要 pid 文件里的进程身份匹配，`$ready` 要 `ws://127.0.0.1:$Port/readyz` 应答。而 `scripts/shared-start.js:385` 在 runtime 不是 codex 时**按设计跳过** app-server：`return { pid: 0, status: "skipped" }`。本部署 `CYBERBOSS_RUNTIME=dsh-acp`，于是这两项**永远不成立**，状态永远为 false。

后果是一条链，不是一行日志：

1. `Cyberboss-Status.bat` 永远退出 1，`App Server: stopped` / `Readyz: DOWN` 是**结构性误报**（不是故障）。
2. `Start-CyberbossService:1227` 的分支是"bot pid 活着但整体状态不健康"→ 抛 `use guarded Restart/FullRestart recovery`。也就是说**在已有一个健康 bot 的情况下，正规启动/重启路径必然失败**，唯一出路是手工把组件逐个拉起来。
3. 手工拉起又是**没有守护的**：`cwin-s1-bot`、`cwin-weflow-guard`、`cb-launch-weflow`、`cb-restart-weflow`、`Cyberboss Heartbeat Watchdog` 在 2026-10-01 起全部 `Disabled`。于是任何一次意外（微信桌面端被关、桥进程退出）都会变成长时间停摆——2026-10-05 早上的现场就是这个形态。

第二条独立缺陷在同一路径上先炸：`Repair-BridgePidFileFromActivity` / `Repair-PidFileFromListener` 都通过 `Get-CimInstance Win32_Process` 读命令行来验证 pid 身份（`Get-ProcessCommandLine`）。在 WMI 被拒的 shell 里（本机的 agent 沙箱就是），`Test-VerifiedPidAlive` 静默返回 false，于是**正在健康运行的 bot 被判成"活着的陌生进程"**并抛出：

```
Bridge PID file points to live PID 3504 with an unexpected command; it was left untouched
```

实测：提权到 `danger-full-access` 后同一条命令立刻通过，WMI 返回 3504 = `node ./bin/cyberboss.js start --checkin`。⇒ 这是**权限导致的误报**，但错误文案把它说成了身份冲突，误导排查方向。

现场事实（2026-10-05，供下一个排查者省一轮）：

- 生产实例跑在 worktree `D:\Projects\cyberboss-worktrees\cua-portable-v2`（`npm run shared:start` → `bin/cyberboss.js start --checkin`），入站是 `wechat-db-inbox-read.py --serve` 直读 DB，WeFlow 收件箱在它的 `.env` 里是关的。本仓库的工具链看到的 pid/端口都是对的，但代码不是同一份。
- 那次停摆的三段真因：① 微信桌面端不在（登录页只差一次点击）；② UIA 桥从未被启动（没有任何任务负责它）；③ 我自己的启动命令被重复的环境键打断（见 [心跳修复被大小写重复环境变量打断](../../implemented/bug-fix/2026-09-28-duplicate-env-keys-killed-heartbeat-repair.md)，同一现象的又一处现场）。
- 恢复后的验证：桥 `/readyz` 200，向 `filehelper` 发一条自测 → `dispatched=true`，WeFlow 随后读到该行，且 bot 在 4 秒后回了「处理中」——入站、模型、出站三段都在。
- 同日 14:58 的第二次重启补了三条：① **从全停状态执行 `cyberboss-service.ps1 -Mode Start`（worktree 那份）返回 0 并把栈拉起来**，`Bridge: running PID 30504`；所以本笔记第 2 条断言的失败面只在"已有活 bot"的现场，全停现场正规路径是通的。状态输出里 `App Server: stopped` / `Readyz: DOWN` 依旧是结构性误报（第 1 条）。② 出站已不是 8776 的 python 桥：本部署走 **CUA 路径**（`CYBERBOSS_ENABLE_WECHAT_CUA=true` + `cua-driver` 守护进程 + 微信桌面端窗口），`weflow-uia` 通道在 worktree 的 `.env` 里是关的，`shared-start` 因此打印 `WeFlow UIA bridge skipped`——别再照着 09-18 的「把 bridge-restart.ps1 丢进会话 4 队列」配方救火，那台机器的 `C:\ProgramData\cwin-probe` 已经不存在。③ **没有任何东西会自动拉起 bot**：`cyberboss-service.ps1 -Mode Start` 只在人手里跑，计划任务在 agent 沙箱里连查都查不动（`schtasks /query` 报 "The system cannot find the path specified"）；机器 14:52 重启后 WeFlow 与 cua-driver 自己回来了，bot 和微信桌面端没有。

## Proposal

1. `Show-ServiceStatus` 尊重 `$AppServerRequired`：runtime 不是 codex 时，app-server 与 readyz 不参与健康判定，输出改为 `App Server: n/a (runtime=dsh-acp)` / `Readyz: n/a`，返回值与启动循环用**同一个谓词**（现在是两套）。
2. `Get-ProcessCommandLine` 把"读不到"和"读到了但不匹配"分开：前者抛 `cannot inspect PID <n> (command line unreadable)`，`Test-VerifiedPidAlive` 把它当"未知"而不是"不符"，`Repair-*` 的报错文案据此区分（身份冲突 vs 权限不足）。
3. 判据与 `shared-start.js:385` 的 skip 条件同源：两边都只读 `CYBERBOSS_RUNTIME`，避免"启动跳过了、状态却要求它"的再次分叉。

## Alternatives considered

- **在 dsh-acp 下也把 codex app-server 跑起来**：最强理由是让状态机的假设成真、一行判定都不用改。否决原因是它把一个本运行时不使用的进程变成硬依赖：`.env` 与实装不符、白白多一个常驻进程，而且 `shared-start.js` 会继续按 runtime 跳过它——修的是症状。
- **只改 watchdog 或只写文档**：最强理由是零代码风险，手工拉起已经能work。否决原因是 `Start` / `Restart` / `FullRestart` 三条正规路径全部仍不可用，下一次停摆照旧要靠人；文档治不了"控制器判绿/判红"这件事。
- **把健康判定放宽为"任一组件活着即算健康"**：最强理由是能立刻消除误报、不会再抛。否决原因是它同时会把真正的不健康判绿——这正是这套守卫存在的理由（历史上正是它挡住了重复实例）。
- **给 WMI 不可读加"放行"开关**：最强理由是排查环境确实读不到命令行，放行能省事。否决原因是放行等于放弃身份校验，可能让两个 bot 同时跑；把"未知"如实上报、由调用方决定才是安全的方向。

## Acceptance criteria

- `CYBERBOSS_RUNTIME=dsh-acp` 下，bot 活着 + 桥 `/readyz` 200 + WeFlow 功能探针通过时：`Cyberboss-Status.bat` 退出 0，且 app-server/readyz 显示为 n/a 而不是 DOWN。
- 同一状态下重复执行 `-Mode Start` 返回 0 并输出"已在运行且健康"，不再抛 `guarded Restart`。
- WMI 不可读时，报错文案含"command line unreadable"，且不把该 pid 判成"陌生进程"。
- 有回归测试覆盖这三条（`Show-ServiceStatus` 的返回值需要能被测试直接调用，必要时抽出纯函数）。

## Risks

- 判定与 `shared-start.js` 分叉的可能仍在（两处各读一次 `CYBERBOSS_RUNTIME`）。若将来引入第三个 runtime 且它**需要** app-server，而判据只在一边更新，就会出现"启动了却不检查"的静默缺口。
- `Show-ServiceStatus` 目前是纯输出函数，改造它意味着要让测试能注入 runtime 与探针结果；如果直接改成带参数函数，`-Mode Status` 的输出格式会变，任何依赖文本解析的外部脚本（本机有若干 `.bat`/`.ps1`）需要同步检查。
