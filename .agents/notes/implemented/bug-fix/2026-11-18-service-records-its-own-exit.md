# Agent Note: 服务自己记下落幕——启动 / 信号 / 退出码

Status: implemented

## Problem

到今天为止 `cyberboss` 已经**四次无声死亡**（2026-10-19、10-23、10-28、11-18），每一次事后都只有同一句话可写：日志停在半行，没有原因。

- 应用自己的 stdout 停在一行 `[cyberboss] wechat-db inbox stats …` 上，没有异常栈、没有 shutdown 行；
- stderr 里没有 OOM/未捕获错误（本次那一份 501 KB 全是 `slow poll costMs≈2600` 与 `image upgrade … gave up after 90000ms` 的循环噪音）；
- Windows Application 日志在该时间窗内**没有** node.exe 的 Application Error / WER 报告，System 日志也没有资源耗尽或非正常关机；
- 进程退出审计（Security 4689）在本机**没有开启**（实测查询不到任何事件，需要管理员策略）；
- 上一轮我让 **launcher** 打印子进程的 `code/signal`——那条线只在 launcher 自己还活着时有效。2026-11-18 这次死亡，launcher 早已不在了：`cyberboss.service.20261112-103029.err.log` 的最后写入是 `09:24:14`（本地），比核心最后一条日志还早 3 秒，而整份文件里**没有** `service child pid=… exited …` 这一行。

也就是说：**唯一知道答案的那个进程自己也已经不在场**。这四次死亡里只有 10-30 那一对（ilink 会话过期，exit code 1）被解释过。

## Decision

- 新增 `src/core/service-exit-record.js`，让**实例自己**把三种事件写进状态目录的 `service-last-exit.json`（与看门狗/操作者读的其它状态文件同处）：
  - `started`：进程一起步就写（pid + 时间）——即使随后被 `TerminateProcess` 抹掉，也至少留下"它存在过、什么时候"；
  - `signal`：应用自己的 `SIGINT`/`SIGTERM` 处理器里记下**信号名**（`createShutdownController.handleSignal` 现在把 Node 传进来的 signal 写进去）——`taskkill` / 控制台关闭这类事件，此前只表现为一个普通的 `code=0` 甚至什么都留不下；
  - `exited`：`process.on("exit")` 里记下退出码。
- `bin/cyberboss.js` 在 `main()` **之前**调用 `installServiceExitRecorder()`；安装是幂等的。
- 刻意**不**在记录器里注册 `SIGINT`/`SIGTERM` 处理器：应用自己已经拥有那两个信号（`createShutdownController`），再加一个会改变进程真正停止的时机。记录器只观察，不接管。
- 写盘失败只打一行警告，绝不因为"记录"而让关停失败；`describeServiceEvent` 是纯函数（不读时钟、不碰文件），时间戳由调用方传入，非法 pid/code 落成 `null` 而不是 `NaN`。

## Verification

- 新单测 `test/service-exit-record.test.js`（4 条，全绿）：
  - 三种事件写进去、读回来一致；`signal` 被规整成大写（`sigterm` → `SIGTERM`），`started` 的 `code` 为 `null`；
  - 非法事件名抛错；非数字 pid/code → `null`；缺时间戳仍给出可用 ISO 串；写盘失败时记录仍返回、只告警；
  - 路径规则：`CYBERBOSS_STATE_DIR` 优先、空白回退到 `~/.cyberboss`、文件名固定；
  - 安装幂等；源码断言记录器里**没有** `process.on("SIG…"`。
- `node --check bin/cyberboss.js`、`node --check src/core/app.js` 均通过；`npm run check` 退出 0。
- 真机：重启服务栈加载新代码后，`%USERPROFILE%\.cyberboss\service-last-exit.json` 立刻出现
  `{"version":1,"event":"started","pid":46252,"code":null,"signal":"","at":"2026-11-18T01:49:42.956Z"}`，新核心 46252 活动快照正常跳动。
- 本轮 `node scripts/repair-verify.js --force` → exit 0（`REPAIR_OK_20261118T015021-a3bed7`，回执「收到，服务正常没掉线，也没丢消息。」，`transport=wechat-bridge`、`readTransport=wechat-db`），说明记录器的加入没有影响启动与收发。

## Alternatives considered

- **打开 Windows 进程退出审计（Security 4689）或 WER LocalDumps**：最强理由是这是唯一能覆盖 `TerminateProcess` 的证据源，能直接给出退出码/调用栈。否掉的原因：两者都需要**管理员**策略（`auditpol` / `HKLM\…\Windows Error Reporting\LocalDumps`），本机实测 Security 日志里没有任何 4689 事件；运维轮次没有可用的提权路径，写了也只是"请在管理员会话里做"。
- **在 `bin/cyberboss.js` 里直接注册 `SIGINT`/`SIGTERM` 记录后 `process.exit`**：最强理由是不用碰 `app.js`。否掉的原因：那会**抢在**应用自己的 `createShutdownController` 前面结束进程——优雅关停（关 reader、关语音、关 runtime）就被跳过了；而记录器的职责是"见证"，不是"接管"。
- **干脆把 launcher 改成常驻监督者（崩溃后重启子进程并记日志）**：最强理由是一步到位，连"谁来重启"都有了。否掉的原因：重启策略已经归看门狗（有预算、冷却、确认窗口和告警），再叠一层监督会制造第二套互相打架的重启来源；而且 launcher 会被 `cyberboss-service.ps1` 的停止流程一起收掉，常驻也挡不住"整棵树被杀"。
- **只靠已有的 `pipeline-activity.json`（每 10s 一跳）推断死亡时间**：最强理由是零新增文件。否掉的原因：它只能给出"最后活着的时间"，永远给不出 `code`/`signal`——而这四次死亡的共同点恰恰是"分不清自己退出还是被外面杀"。两者互补，不替代。

## Consequences

- 收益：下一次死亡至少有三种可判读的结果——`exited`（带退出码）、`signal`（带信号名），或**两者都没有**（那就是 `TerminateProcess`/原生中止，配合同一份文件里的 `started` 与活动快照的最后跳动，可以给出死亡区间）。"整片空白"变成"三种可区分的空白"。
- 收益：这三种记录落在看门狗与操作者本来就读的状态目录里，下一轮维修不需要再去翻 launcher 是否还活着。
- 代价：每个实例多两次小文件写（启动、退出），每个进程一次 `process.on("exit")` 钩子。
- 未覆盖：`TerminateProcess` 本身仍然写不出任何东西（Windows 不给事件），所以它只能靠"记录缺失 + 活动快照的最后跳动"推定，无法给出真凶；要拿到那个，仍然需要管理员级别的 WER/审计配置。
- 未覆盖：本轮故障单里那次死亡的**原因**依旧未知——只是从现在起，下一次会有答案。同时观察到的另一处噪音（同一张图 `feda1f19…` / `c2586102…` 反复 `gave up after 90s`，持续数天，`slow poll costMs≈2600`）没有修；它与"读侧变慢"有关，值得单独一轮。

## 追加（2026-11-19）：第一版记录器把自己的证据吃掉了

上线第二天就撞上同一个故障指纹（核心又一次无声死亡）。看 `service-last-exit.json` 时发现：**里面只有新实例的 `started`**。原因是我第一版把"最新事件"写进单个 JSON 文件，而**新实例的启动会覆盖上一实例的 `exited`/`signal`**——看门狗在死亡 20 分钟后重启，正好把唯一那条记录盖掉。记录器按设计工作了，读的人永远看不到。

修正：

- 每条记录**同时**追加到 `%USERPROFILE%\.cyberboss\service-exit-history.jsonl`（只增，保留最后 200 行）；那个 JSON 仍保留"最新一条"作便捷视图，但不再是唯一副本。
- 新实例的 `started` 记录里带 `detail="previous=<event> [code=..][signal=..] at=<time>"`（写之前先读，见 `installServiceExitRecorder`），即使有人只看那个 JSON 也知道上一次是怎么结束的。
- 第一版把历史文件推导成 `<record>.history`（在 `service-last-exit.json.history` 里），迁移一次：`migrateLegacyServiceExitHistory` 在安装时把旧文件折进正式历史（按行去重）并删掉旧文件，避免已经在跑的那个实例退出时写进一个没人看的新文件名。
- 单测增到 7 条：历史只增不清、`previous=` 携带、200 行上限、旧文件迁移、**所有测试都必须显式传 `historyPath`**（第一版测试没传，直接往真实状态目录里写了 pid=1/code=0 之类的假记录——已清理，并加了"跑完测试真实历史必须干净"的判据）。

未覆盖（补充）：`TerminateProcess` 仍然留不下记录；`service-exit-history.jsonl` 的 `started` 记录只能证明实例存在过，死亡时刻仍要靠 `pipeline-activity.json` 的最后跳动推算。

## 追加二（2026-11-30）：`started → started` 到底是被重启还是自己死的

历史文件上线十天后第一次真正被读：里面 **11 条记录全是 `started`，没有一条 `exited`/`signal`**，其中包括 2026-11-30 当天 6.5 小时内 7 次重启（03:08、06:34、06:36、06:41、07:46、08:36、09:32Z）。看着像"十一次无声死亡"，其实**分不清两种完全不同的情况**：

- **看门狗/服务脚本主动停**（`Restart`）——`Stop-VerifiedPidValue` 走 `taskkill`（必要时再 `taskkill /F`），这是硬杀，**不会**触发子进程的 `process.on("exit")`，所以也不会留下 `exited`；
- **进程自己消失**（原生崩溃 / 被外部 `TerminateProcess`）——同样什么都留不下。

两者在历史里长得一模一样。修正：

- `scripts/cyberboss-service.ps1` 新增 `Add-ServiceExitStopRecord`，在 `Stop-VerifiedPidValue` **杀之前**先往同一个 `service-exit-history.jsonl` 追加一条
  `{"event":"stopped","pid":…,"detail":"service-stop component=Bridge"}`（同样保留最后 200 行，写失败只打一行提示、不阻断关停）。
- `src/core/service-exit-record.js` 的 `describeServiceEvent` 接受 `stopped` 事件，格式与其它记录一致。
- 于是历史第一次可判读：`started → stopped → started` = "我们主动重启了它"；`started → started`（中间没有 `stopped`）= "它自己没了"。
- 单测增到 8 条：`describeServiceEvent` 接受 `stopped`，并断言 `.ps1` 里 `Add-ServiceExitStopRecord` 的调用位置**在** `Invoke-TaskkillProcessTree` 之前（顺序错了就等于没记）。

未覆盖（补充二）：这条记录只覆盖"经由服务脚本停止"的路径；其他任何 `taskkill`（例如别的会话手动杀、外部工具）仍然不会写 `stopped`，所以 `started → started` 只能说明"不是服务脚本干的"，不能直接等于"自然死亡"。要区分剩余两种，仍然需要管理员级 dump/审计。
