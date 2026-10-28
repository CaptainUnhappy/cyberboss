# Agent Note: ACP initialize 超时会把启动卡成僵尸（服务起不来，pid 文件还占着）

Status: proposed

## Problem

2026-10-27 20:24:44，正在跑的机器人在一条 `[cyberboss] wechat-db inbox stats` 后停住：服务日志、`wechat-db-inbox-cursor.json`、`cyberboss-pipeline-activity.json` 都不再更新。20:45 看门狗判定 `activity_snapshot_stale` 并执行机械 `Restart`，两个 DSH 进程几乎同时用 `~/.dsh/profiles/acp` 启动：

- 20:46:07 写 `cyberboss-repair-request.json`，20:46:08 触发 `repair-dispatch`：
  `{"dispatched": false, ..., "profile": "acp", "error": "dsh request timed out: initialize"}`（`cyberboss-repair-dispatch.out.log`）
- 20:46:30 服务脚本重启 bot（Launcher 75460 / Bridge 57088）；bot 的 ACP 子进程 20:47:47 起来，20:49:48 写 stderr `[cyberboss] dsh request timed out: initialize`。

随后 bot 进程 57088 一直活着：CPU 冻结在 1.03s、9 个线程全部 Wait、WorkingSet 5.9MB，pid 文件仍指向它，`shared-start`（75460）也活着。任何后续 `Start` 都被单例检查拒绝（"already running / overall service status is DOWN"），看门狗的下一轮修复又被 `deferred_not_idle` 与冷却推迟。从 20:24 到 21:45 人工拉起新控制台为止，服务整段不可用。

同样的形状 2026-10-13 17:46 已经出现过（[阅读器那篇](../../implemented/bug-fix/2026-10-13-wechat-db-reader-single-instance-cache.md) 第 74 条："新实例…卡在运行时初始化（err：`dsh request timed out: initialize`）…inbox 从未启动"）。两次都没有代码修复。

机制（代码事实）：

- `src/core/app.js` 的 `start()` 先 `await this.runtimeAdapter.initialize()`（`:344`），而用于清理的 `try/finally`（`:433`）在初始化**之后**才建立。initialize 抛错时 `runtimeAdapter.close()` 从未执行，dsh 子进程与它的 stdio 管道继续持有事件循环。
- `bin/cyberboss.js` 的 catch 只设 `process.exitCode = 1`，不调用 `process.exit`；Node 在有活跃句柄时不会因为退出码而退出，于是形成「pid 活着、服务已死」的僵尸。

## Proposal

1. **启动失败必须收尾**：`src/index.js` 的 `start` 分支捕获 `getApp().start()` 的错误，先 `await app?.runtimeAdapter?.close?.()`，再把原错误抛出。`DshRpcClient.shutdown()` 已有上界（`shutdown` 请求 10s + `waitForExit` 5s + `kill()`），不会无限等。
2. **退出兜底**：`bin/cyberboss.js` 的 catch 在 `process.exitCode = 1` 之后注册 `setTimeout(() => process.exit(1), 5000).unref()`。正常无句柄时进程立刻退出，定时器只在仍有句柄时生效，且不会被它拖住。
3. **（可选，需单独拍板）initialize 超时后换一个全新子进程重试一次**：initialize 是幂等的，重试不会建会话；但若根因是 acp profile 的并发启动（见 Unresolved），重试只会更快地重复失败。

## Unresolved

- **为什么两个 acp 子进程同时 initialize 会超时**：时间上高度相关，但本轮没有直接证据指出共享资源。候选：profile 目录的启动竞争（每次启动都会重写 `~/.dsh/profiles/acp/cordis.yml`，20:47:59 的 mtime 就是 bot 的子进程写的）、DSH 的 runtime/session 存储锁、机器 I/O 过载。需要在隔离环境并发启动两个 `dsh --profile acp` 复现。
- 在根因落地前，修复 1+2 至少把「僵尸占着 pid」变成「干净退出、pid 释放」，看门狗下一轮就能重新拉起。

## Alternatives considered

- **只让看门狗更勤快地杀掉重拉**：最强理由是零代码、当天就能生效。否决原因是它治不了根：启动失败后 bot 仍以「进程活着」的形态存在，看门狗的 pid + activity 判据会把它当活实例，冷却期内服务一直是死的。
- **在 `bin/cyberboss.js` 里直接 `process.exit(1)`**：最强理由是一行、立刻解决僵尸。否决原因是会跳过 `runtimeAdapter.close()`，dsh 子进程变成孤儿（虽然 stdin EOF 通常会带走它），而且日志可能来不及 flush；先 close 再兜底退出信息更完整。
- **把 `start()` 的 try/finally 提前包住 initialize**：最强理由是一次性覆盖所有清理路径。否决原因是 finally 里会调用 `closeWechatDbInbox` 等尚未创建的组件，改动面大且容易触发二次异常；只补 `runtimeAdapter` 这一条精确覆盖本次故障。

## Acceptance criteria

- 用一个必然失败的 initialize（临时把 initialize 超时调到极短，或在测试里注入一个不回应的客户端）启动 bot：进程在 close 的上界内退出（exit code 1），不残留 pid 文件；`shared-start` 打出 `service child ... exited ... code=1`。
- 上述场景下，下一次 `Start` 不再撞 "already running"，而是真正尝试启动。
- 正常启动路径不受影响：initialize 成功时不会调用新增的 close，也不会提前触发退出定时器。
- 单测：至少覆盖「启动抛错时清理被调用」与「退出兜底定时器只在该路径注册」（可直接对 `src/index.js` 抽小函数，或按本仓库既有做法做源断言）。

## Risks

- `runtimeAdapter.close()` 在 initialize 失败后的半初始化状态上是否幂等，需要实机验证；`shutdown()` 最坏让失败退出延迟 15 秒。
- 兜底 `process.exit` 会切断任何仍挂在事件循环上的诊断信息（例如 dsh 子进程 stderr 的最后一段），所以必须排在 close 之后，且只给失败路径。
- 若根因其实是 `acp` profile 的并发启动，本提案只把失败变干净，不减少失败次数：操作者仍会在控制台窗口里看到 `dsh request timed out: initialize`，需要继续查 Unresolved。
