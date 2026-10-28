# Agent Note: ACP initialize 超时后的启动失败改为干净退出

Status: implemented

## Problem

2026-10-27 20:24:44，正在跑的机器人在一条 `[cyberboss] wechat-db inbox stats` 后停住：服务日志、`wechat-db-inbox-cursor.json`、`cyberboss-pipeline-activity.json` 都不再更新。20:45 看门狗判定 `activity_snapshot_stale` 并执行机械 `Restart`，两个 DSH 进程几乎同时用 `~/.dsh/profiles/acp` 启动：

- 20:46:07 写 `cyberboss-repair-request.json`，20:46:08 触发 `repair-dispatch`：
  `{"dispatched": false, ..., "profile": "acp", "error": "dsh request timed out: initialize"}`（`cyberboss-repair-dispatch.out.log`）
- 20:46:30 服务脚本重启 bot（Launcher 75460 / Bridge 57088）；bot 的 ACP 子进程 20:47:47 起来，20:49:48 写 stderr `[cyberboss] dsh request timed out: initialize`。

随后 bot 进程 57088 一直活着：CPU 冻结在 1.03s、9 个线程全部 Wait、WorkingSet 5.9MB，pid 文件仍指向它，`shared-start`（75460）也活着。任何后续 `Start` 都被单例检查拒绝（"already running / overall service status is DOWN"），看门狗的下一轮修复又被 `deferred_not_idle` 与冷却推迟。从 20:24 到 21:45 人工拉起新的[服务控制台](../process/2026-10-27-service-console-window-owned-by-task-scheduler.md)为止，服务整段不可用。

同样的形状 2026-10-13 17:46 已经出现过（[阅读器那篇](./2026-10-13-wechat-db-reader-single-instance-cache.md) 第 74 条："新实例…卡在运行时初始化（err：`dsh request timed out: initialize`）…inbox 从未启动"）。两次都没有代码修复，直到本次。

机制（代码事实）：

- `src/core/app.js` 的 `start()` 先 `await this.runtimeAdapter.initialize()`（`:344`），而用于清理的 `try/finally`（`:433`）在初始化**之后**才建立。initialize 抛错时 `runtimeAdapter.close()` 从未执行，dsh 子进程与它的 stdio 管道继续持有事件循环。
- `bin/cyberboss.js` 的 catch 只设 `process.exitCode = 1`，不调用 `process.exit`；Node 在有活跃句柄时不会因为退出码而退出，于是形成「pid 活着、服务已死」的僵尸。

## Decision

`src/index.js` 的 `start` 分支在 `getApp().start()` 失败时做两件事，然后把原错误抛给 `bin/cyberboss.js`：

1. **先设上界**：`scheduleForcedExitAfterStartupFailure()` 注册一个 20s、`unref()` 的定时器，到点 `process.exit(1)`。顺序必须是先定界再清理——清理会 await 子进程 shutdown（10s）和服务端 close，而这两者都可能停在一个永不回应的对象上；把定时器放在清理之后就不是上界了。`unref()` 保证它不拖住事件循环：清理及时释放干净时，进程按 `bin/cyberboss.js` 设的 exit code 1 立刻退出，定时器根本不触发。
2. **清理 runtime**：`closeRuntimeAfterFailedStart(app)` 调 `app.runtimeAdapter.close()`，关掉 dsh 子进程与 approval endpoint；close 自己抛错只记一行 `[cyberboss] startup cleanup failed: ...`，绝不覆盖启动错误。`DshRpcClient.shutdown()` 自带 10s 请求 + 5s 等待 + `kill()` 的上界。

两个函数都从 `src/index.js` 导出，参数可注入（`logger` / `delayMs` / `exit`），供单测直接调用。没有做：给 initialize 加"换新子进程重试"（见 Unresolved），也没有把 `CyberbossApp.start()` 的 try/finally 整体提前（那会碰到尚未创建的下游组件）。

## Verification

- `node --test test/startup-failure-cleanup.test.js`：5/5 通过。覆盖 close 被调用一次；close 抛错被吞掉并记录；app 尚未构建时不报错；兜底定时器不立即触发、宽限期后以 code 1 退出；以及源文本断言 catch 里是 `schedule → close → throw` 的顺序。
- `npm run check` 退出 0（`src/index.js` 在清单里）。
- **实机失败注入（隔离 HOME，不碰生产实例）**：生产实例持有全局进程锁（`~/.cyberboss/cyberboss.pid` = 17792），所以测试用 `USERPROFILE=<tmp>` 把状态目录换到临时目录，并以 `CYBERBOSS_DSH_BIN` 指向一个假 runtime：
  - 假 runtime 读完启动参数后**保持存活、永不回应**（复现 2026-10-27 的形状），`CYBERBOSS_DSH_INITIALIZE_TIMEOUT_MS=3000` 时：stderr 打出 `[cyberboss] dsh request timed out: initialize`，进程 **9 秒**后以 exit code 1 退出，临时 `cyberboss.pid` 不存在，假 runtime 子进程也没留下。
  - 指向不存在的 bin 时：`dsh runtime exited (code=1)`，进程 **1 秒**退出，pid 文件同样不存在。
  - 修复前同样的"子进程存活但不回应"会一直挂到外部杀掉为止（本次事故里是 50 分钟）。这条实测直接覆盖了原始故障形态，不只是单测。
- 正常启动路径没有改（catch 只在失败时进入）；当前运行的实例是改动前启动的，下一次重启才会加载这段代码。

## Unresolved

- **为什么两个 acp 子进程同时 initialize 会超时**：时间上高度相关，但本轮没有直接证据指出共享资源。候选：profile 目录的启动竞争（每次启动都会重写 `~/.dsh/profiles/acp/cordis.yml`，20:47:59 的 mtime 就是 bot 的子进程写的）、DSH 的 runtime/session 存储锁、机器 I/O 过载。需要在隔离环境并发启动两个 `dsh --profile acp` 复现。
- initialize 超时本身仍会发生；本次只保证失败后不再留下僵尸、pid 让位。控制台窗口会先显示 `dsh request timed out: initialize`，再显示退出码，排障起点从"日志停在半行"变成"一行明确的启动失败"。2026-10-28 补：丢帧已由客户端重发兜底，见 [ACP initialize 丢帧那篇](./2026-10-28-dsh-acp-initialize-frame-lost.md)。

## Alternatives considered

- **只让看门狗更勤快地杀掉重拉**：最强理由是零代码、当天就能生效。否决原因是它治不了根：启动失败后 bot 仍以"进程活着"的形态存在，看门狗的 pid + activity 判据会把它当活实例，冷却期内服务一直是死的。
- **在 `bin/cyberboss.js` 里直接 `process.exit(1)`**：最强理由是一行、立刻解决僵尸。否决原因是会跳过 `runtimeAdapter.close()`，dsh 子进程变成孤儿（虽然 stdin EOF 通常会带走它），而且日志可能来不及 flush；先 close 再兜底退出信息更完整。
- **把 `start()` 的 try/finally 提前包住 initialize**：最强理由是一次性覆盖所有清理路径。否决原因是 finally 里会调用 `closeWechatDbInbox` 等尚未创建的组件，改动面大且容易触发二次异常；只补 `runtimeAdapter` 这一条精确覆盖本次故障。
- **把兜底定时器放在清理之后（最初实现）**：最强理由是"清理完再算 5s"看起来更精确。实测推翻了它：`runtimeAdapter.close()` 里的 `server.close(resolve)` 会等既有连接结束，清理没有硬上界；定时器放在后面时，清理一卡住，兜底永远不会被注册。最终改成先定界（20s）再清理。

## Consequences

- 收益：启动失败不再留下"活着但已死"的进程；pid 文件随之释放，看门狗或操作者的下一次 `Start` 不再被单例检查拒绝。控制台窗口里会先看到启动错误，再看到退出码。
- 收益：失败路径的清理有单测，兜底定时器 `unref()`，正常成功路径与快速失败路径的退出时间都不变。
- 代价/限制：只关 runtime adapter。若 start 在 initialize 之后、shutdown controller 建立之前失败（例如某个 inbox 启动抛错），其他组件（python reader 等）仍可能成为孤儿，直到 20s 兜底退出；reader 的下一代由 reader-lock 的 reap 收掉。
- 代价/限制：兜底退出会截断晚于 20s 的诊断输出，这是"不留僵尸"换来的。
- 未覆盖：根因（两个 acp 子进程并发 initialize 为何超时）仍未定；initialize 重试没有做。下一次真实故障要把"失败后 pid 是否释放、下一次 Start 是否成功"补记到本篇。
