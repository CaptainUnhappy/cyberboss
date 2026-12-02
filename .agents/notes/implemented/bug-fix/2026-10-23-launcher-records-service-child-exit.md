# Agent Note: launcher 必须记下服务子进程是怎么结束的

Status: implemented

## Problem

2026-10-19T01:32Z 与 2026-10-23T08:51Z，`cyberboss` 核心进程**两次无声死亡**，两次都查不出原因：

- 服务自己的 stdout 在一条 `[cyberboss] wechat-db inbox stats polls=…` 之后**直接断掉**，没有异常栈、没有 shutdown 行；
- 它的 stderr（`cyberboss.service.*.err.log`）里没有 OOM / uncaughtException，最后一次写入还在死亡前 20 多分钟（只有 `slow poll costMs=…` 与旧的 `poll failed: fetch failed`）；
- Windows 事件日志在死亡窗口内**没有** node.exe 的 Application Error / WER 报告，系统日志也没有非正常关机。

而**唯一知道答案的进程把这个答案丢了**：`scripts/shared-start.js` 是 `bin/cyberboss.js` 的 launcher，它的 `child.on("exit", (code, signal) => …)` 只做两件事——删 pid 文件、按子进程的退出码/信号退出自己：

```js
child.on("exit", (code, signal) => {
  cleanup();
  if (signal) { process.kill(process.pid, signal); return; }
  process.exit(code ?? 0);
});
```

`code` 与 `signal` 读进来就再也没出现过。于是两次死亡的记录都只剩"日志停在半行"，连"是被外部杀掉（signal）还是自己退出（code 0/1/…）"都无从判断——这正是本轮无法给出根因的唯一原因。

## Decision

- 新增纯函数 `formatServiceChildExit({ pid, code, signal, at })`：

  ```
  [cyberboss] service child pid=29932 exited at 2026-10-23T08:51:16.000Z signal=SIGTERM
  [cyberboss] service child pid=29932 exited at 2026-10-23T08:51:16.000Z code=1
  ```

  有 `signal` 时写信号（外部终止 / 操作系统），否则写退出码；`code` 为 `null/undefined` 时写 `code=unknown`，不写成 `code=null`。`pid` 缺失写 `unknown`，时间缺省取当前 UTC。
- `child.on("exit")` 在清理 pid 文件**之前**把这一行打到 stderr——launcher 的 stderr 被 `scripts/cyberboss-service.ps1` 重定向到 `cyberboss.service.<ts>.err.log`，所以这行会和服务日志落在同一处。
- 顺手把 `main()` 的调用包进 `if (require.main === module)`，并 `module.exports = { formatServiceChildExit }`：否则任何 `require("./shared-start")` 都会**直接启动服务**，这条纯函数也就无法单测。以 `node scripts/shared-start.js` 启动时行为完全不变（`require.main === module` 成立）。

## Verification

- 新单测 `test/shared-start-exit-log.test.js`（2 条，`node --test` 全绿）：
  - `code=1` / `code=0` / `signal=SIGTERM`（信号优先）/ `code=null` → `code=unknown` / `pid` 与时钟缺省，逐条钉住输出格式；
  - `require("../scripts/shared-start")` 不启动服务，并用源文本断言 `if (require.main === module) { main()` 这道闸在。
- `npm run check` 退出 0（`scripts/shared-start.js` 在 check 清单里）。
- 运行时验证的边界：**这一行要等下一次子进程结束才会出现**——正在跑的实例（pid 29932）是旧代码启动的，本轮不重启它（重启属于看门狗/操作者，且服务此刻健康）。所以本轮只能证明"格式与调用点正确"，不能证明"已经记到过一次死亡"。

## Alternatives considered

- **在 `bin/cyberboss.js` 里装 `uncaughtException` / `unhandledRejection` / `process.on("exit")` 钩子**：最强理由是从应用内部记录，信息最全（还能带上当时的 turn/reader 状态）。否掉的原因：前两次死亡**没有**任何 JS 层异常（stderr 干净、无 WER），说明很可能是外部 `TerminateProcess` 或原生层中止——这类死亡下应用内钩子根本不会执行；而 launcher 的 exit 事件在**任何**结束方式下都会触发，是覆盖面最广的那个点。两者不冲突，但先修覆盖最广的。
- **改 `scripts/cyberboss-service.ps1`，在启动后等 launcher 退出并把结果写进状态**：最强理由是它还能顺带把结果并入看门狗快照。否掉的原因：服务脚本是"启动即返回"的模型（`Start-Process` 后立刻报 started），要等退出就得改启动语义；launcher 自己记一行是同样的信息、零语义变化。
- **开 WER LocalDumps 抓 node.exe 的 dump**：最强理由是能拿到原生崩溃的调用栈。否掉的原因：需要管理员改注册表（`HKLM\...\Windows Error Reporting\LocalDumps`），本轮没有管理员权限路径；而且必须先知道"是不是原生崩溃"才值得开——这一行日志正是那个判据。报告里把它写成后续动作。
- **现在就给 pid 29932 挂 procdump 等下一次死亡**：最强理由是一次就能抓到根因。否掉的原因：本机没有 procdump（`where procdump` 为空），下载二进制属于新工具引入；且常驻 attach 对正在服务的进程有额外风险。等下一次死亡带上 code/signal 再决定要不要抓 dump 更划算。

## Consequences

- 收益：下一次核心退出时，`cyberboss.service.*.err.log` 里会有一行带 pid、UTC 时间与 `code=`/`signal=` 的记录——"被外部终止"与"自己退出"当场可分，根因调查第一次有了起点。
- 收益：launcher 现在可以被 `require` 而不产生副作用（纯函数可测），为以后给启动路径加断言留了口子。
- 代价：launcher 的 stderr 多一行（每个实例一次），可忽略。
- 未覆盖：死亡原因本身仍未定；`code` 若为 `null` 且无信号（Windows 上 `TerminateProcess` 常见），这一行也只能说"unknown"——那时下一步才是 WER LocalDumps / procdump。
- 未覆盖：本轮观察到 `pendingRepairVerification` 一直挂在 `true`（`lastRepairOutcome=verification_pending`），因为 canary 已被 `CYBERBOSS_ENABLE_WEFLOW_CANARY=false` 关掉，修复后的 canary 验证永远 `repair_verification_blocked`。它不会导致升级（`verification_pending` 不在 ineffective 列表里），但"修复永远无法完成验证"这个状态机缺口没有修——那需要一个明确策略（canary 关闭时视为已验证）。
