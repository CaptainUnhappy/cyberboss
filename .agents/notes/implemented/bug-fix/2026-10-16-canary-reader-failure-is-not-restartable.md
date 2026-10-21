# Agent Note: canary 读侧失败不再算「可机械修复」

Status: implemented

## Problem

2026-10-16 的故障单：`canary=code=canary_http_error,repairable=true`，`plannedRepair=FullRestart`，看门狗真的执行了。根因在**观测侧**，不在被重启的那套栈里：

- `%APPDATA%\WeFlow\logs\wcdb.log`：`[bootstrap] koffi.load ok` 之后紧跟 `[bootstrap] native runtime policy mismatch value=-101`。按仓库自己的诊断（[WeFlow 诊断与修复路线](../../../downloads/WeFlow-诊断与修复路线.md)），`-101` 是 WeFlow 原生组件**自身策略校验失败**（组件已过期/环境判定不通过），文案「当前电脑环境异常」是误导。
- 实测：WeFlow 起来后 `/api/v1/health` 200，但 `/api/v1/messages?talker=…` 对**每个** talker 都返回 `HTTP 500 {"error":"错误码: -101"}`；不带 token 才返回 401，说明 token 本身是对的。
- 于是 canary 的 `fetchMessages()`（读 `/api/v1/messages` 观察 trigger/reply 行）必然失败，`repair-verify.js` 的轮询读同一接口。

`repairable=true` 从哪来：`buildFailureOutcome()` 只在 `TARGET_NOT_CONFIRMED` 时显式写 `repairable:false`，其余一律交给看门狗侧 `ConvertFrom-NodeRunnerOutput` 的默认值 `$action -eq "failed"` → true。看门狗据此 `Get-WatchdogFailureDisposition=repair` → `Get-WatchdogRepairMode=FullRestart`。

而 FullRestart 对这条故障**不仅无效，还更糟**：启动路径仍以已退役的 WeFlow/UIA 栈为条件，于是它只**停**不启——`[2026-10-16 07:46:47] repair: Stopping WeFlow process tree PIDs 46580, 18560, 17068, 7332`，随后 canary 的错误从「读者拒绝（-101）」变成「`fetch failed`」（端口没人听）。这正是跨轮次记录过的缺陷（watchdog Restart/FullRestart 停 8776 桥与 WeFlow 却不拉起）。

## Decision

- `fetchMessages()` 把读侧的失败标成**非机械可修**（复用文件里已有的 `error.repairable === false` 约定，`main().catch` 早就在用同一个写法）：

  ```js
  } catch (error) {
    // 读侧不是可重启栈的一部分：Restart/FullRestart 只会停掉 WeFlow，不会拉起它。
    if (error && typeof error === "object") error.repairable = false;
    throw error;
  }
  ```

- `buildFailureOutcome()` 从

  ```js
  ...(code === "TARGET_NOT_CONFIRMED" ? { repairable: false } : {}),
  ```

  改为

  ```js
  ...(code === "TARGET_NOT_CONFIRMED" || error?.repairable === false ? { repairable: false } : {}),
  ```

- 只标**读侧**（`fetchMessages`：WeFlow 的 `/api/v1/messages`，含其后的 `extractMessages`）。发送腿（bridge `/api/send`）不动：桥/服务栈是机械修复**能**碰到的东西，那条失败保持 `repairable=true`，该修还是要修。
- 效果链：runner 报 `repairable=false` → 调度文件 `lastRepairable=false` → 快照 `canary.repairable=false` → 看门狗既有的 `Test-CanaryFailureNonRestartable` 命中 → `pipeline_blocked` + `exit 2`（不重启、不消耗修复预算、不唤醒维修会话），指纹也变成 `canary=code=canary_http_error,repairable=false`。

## Verification

- 新单测 `test/watchdog-canary.test.js` → "a reader-side canary failure is non-restartable, never a restart order"：读侧返回 `HTTP 500 {"error":"错误码: -101"}` 时，`result.code=CANARY_HTTP_ERROR`、`result.repairable=false`、`certainPredispatch=true`（什么都没输入，因为读侧在派发**之前**就失败了，`sends=0`）、调度 `lastStatus=failed`/`lastRepairable=false`/`lastError` 含 `-101`，且下一轮是 `waiting_retry` 且仍 `repairable=false`。
- 真机（library 模式 dot-source 看门狗本体，只读、不做修复）：按 runner 现在会报的形状构造 canary → `Test-CanaryFailureNonRestartable=true`；同一形状但 `repairable=true`（修复前的默认）→ `false`。即：这条失败从此进不了重启分支。同一探针确认读侧现状仍是 `HTTP 500 {"error":"错误码: -101"}`。
- `node --test test/watchdog-canary.test.js`：28 项 21 通过。7 项失败**全部是既有失败**——在 `git checkout --` 还原我这版改动后的 HEAD 上跑同一文件，失败集合逐条相同（HEAD 27 项 20 通过）。原因是今天 `.env` 把 Azzy 拉黑（`CYBERBOSS_WECHAT_DENY_TARGETS=wxid_s3178hwvzsl922,Azzy`，见 [CUA 关掉](../bug-fix/2026-10-16-cua-disabled-and-azzy-off-limits.md)），而这些夹具仍以 `Azzy`/`wxid_canary_self` 为目标，启动即被 `CANARY_TALKER_DENIED` 拒掉；与本改动无关，本轮不动它们。
- `npm run check` 退出 0。

## Alternatives considered

- **把 `.env` 的 `CYBERBOSS_ENABLE_WEFLOW_CANARY` 改成 `false`**：最强理由是一行就停掉全部 canary 失败与重启churn，而且 `.env` 里那行注释（"this deployment retired …; its status must read disabled, not failed"）本来就写着这个意图。否掉的原因：那等于把一条**真的坏掉的观测能力**从告警里抹掉——读侧一旦修好（换 WeFlow 6.3.2、或把观测迁到 DB 读侧），canary 会自动恢复绿；关掉开关后没有任何东西会提醒"现在没有端到端探针了"。诊断出的故障要用诊断的方式收尾，不是静音。
- **让 FullRestart 顺手把 WeFlow 也拉起来**：最强理由是它修的是真实的不对称（停 WeFlow 却不启），而且换在任何"WeFlow 只是没在跑"的场合都有效。否掉的原因：对**本故障**无效——WeFlow 起来了也照样 -101，于是看门狗会每隔一个预算窗口继续 FullRestart（每次都要停一遍 bot 栈），churn 没停只是变得没那么致命。
- **把 canary 的观测腿迁到 WeChat DB / hook bridge**：最强理由这是根治——入站早已是 DB 直读，让 canary 从同一条已落地的读侧观察 trigger/reply 行，它和 `repair-verify` 就都不再依赖 WeFlow。否掉的原因：这是一次**传输迁移**（新的读侧 adapter、schema/游标语义、`repair-verify` 的验证契约一起改），属于"另一件事"（另一会话今天的笔记也明确把它列为未覆盖）；维修轮次按纪律只修一个故障，且这类改动需要操作者先决定 WeFlow 的去留。
- **在 `repair-verify.js` 里把读侧换成/补上一个非 WeFlow 的来源**：最强理由是它现在两条腿都断了（发送腿：Cua 关闭后回退到 8776 老桥，没人监听 → `TypeError: fetch failed`；读腿：WeFlow -101），换掉就能重新验证。否掉的原因：验证脚本的权威性恰恰来自"它读的是**部署里真实跑着的**那条链"；在没有确定新读侧之前改写它，等于把验证改成自证。本轮如实报告它不可用，并把迁移列为待决。
- **什么都不改，靠 canary 自己的预算自我抑制**：最强理由是不动代码、预算本来就是设计内的抑制。否掉的原因：预算只限制**频率**，不改变分类——今天已经真的执行了一次破坏性 FullRestart（杀掉 WeFlow，把可诊断的 -101 变成不可诊断的 `fetch failed`）；分类不改，下一次预算解冻会重演。

## Consequences

- 收益：canary 读侧失败不再触发 Restart/FullRestart，WeFlow 与桥不会被这条故障反复停掉；故障单也不再每 15 分钟叫一次维修会话。
- 收益：指纹里 `repairable=false` 直接把"这套栈修不了它"写进观测面，而不是靠读日志才知道。
- 代价：只要 WeFlow 的 -101 还在，canary 会一直是红的，而且**不会**再有任何机械修复尝试；这是刻意的语义（机械修复没有杠杆），但要求人来做那个决定。等读侧恢复后，下一次成功探测自动回到 `healthy`。
- 未覆盖：WeFlow 的 -101 本身（本机自 2026-10-01 起断续出现，`downloads/WeFlow-诊断与修复路线.md` 结论是组件过期、官方无安装包、推荐换替代工具）。本机此刻跑着的 WeFlow 仍是 `D:\Tools\WeFlow\WeFlow.exe`，**它是被 FullRestart 停掉后由本轮重新拉起的**（`/api/v1/health` 200），但读接口照旧 `-101`。
- 未覆盖：`scripts/repair-verify.js` 在本部署下已经**不能执行**——发送腿回退到退役的 8776 桥（`TypeError: fetch failed`），读腿是 WeFlow。它需要和 canary 一起迁移。
