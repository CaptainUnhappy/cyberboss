# Agent Note: CUA 前台动作后由我们自己归还焦点（不再把保证交给驱动）

Status: implemented

## Problem

CUA 写侧有四类动作必须真的占用前台：切到没打开的会话（前台点击）、发送（前台换行 `type_text "\n"`）、点 `发送` 按钮的重试梯级、以及没有按钮时的前台回车。驱动**本该**在每次之后把前台还回去，0.31.0 上多数时候确实还：2026-10-01 实测一次切换占用 151/313/252ms 后归还、一次发送占用 125ms 后归还。

问题是"多数时候"。同一套调用在 2026-10-06 的一次会话里给出三种结果：两轮 131/136ms 激活后归还、三轮完全没有激活、**一轮抢走且 15 秒后仍在前台**（[Cua 的后台投递不可验证](../../proposed/bug-fix/2026-10-06-cua-background-delivery-unverifiable.md) §4）。上游把这件事记在 [trycua/cua#2206](https://github.com/trycua/cua/issues/2206)（"foreground delivery as action-scoped activation with guaranteed restoration"），修复落在 0.33.1 那条线；本机装的是 `cua-driver 0.31.0`（`cua-driver --version` 实测），在这条修复之前。操作者的原话就是本篇的起因：**「有时候cua不恢复原始窗口焦点 请你检查」**。

关键事实是：**"归还"从来不是我们的保证**。已退役的 UIA 桥有自己的 `restore_foreground_window()` / `foreground_return()`（[回复送出后归还前台窗口](2026-09-17-weflow-uia-restore-foreground.md)），而 CUA 客户端一行都没有——它把这个副作用完整地委托给了一个自己承认无法自证的行为（同一次调用的每一种结果，驱动的回答都是 `effect: unverifiable`）。

## Decision

1. **新增 `src/integrations/wechat-cua/foreground-guard.js`（+ `foreground-guard-worker.js`）**：一个常驻 PowerShell 进程，启动时 `Add-Type` 编译一次 user32 的 P/Invoke，之后用**一行 JSON 一问一答**的协议回答两件事——`capture`（当前前台窗口句柄 + 属主 pid）与 `restore`（把前台还给指定窗口）。Node 没有 FFI、本项目不加运行时依赖，Win32 只能在 PowerShell 里；而"每次调用起一个 PowerShell"要 1-2 秒（`Add-Type` 编译占大头），比它保护的驱动调用还慢，所以进程常驻。
2. **同步外形**：客户端整条链路是同步的（`CuaSession` 内部 `execFileSync`），所以门面走 **worker 线程 + `MessageChannel` + `receiveMessageOnPort`**，与 `mcp-transport.js` 同一套办法（那边已经证明这条路可行）。门面 API 只有 `begin()` / `endIfStolen(token, ownerPid)` / `stats()` / `close()`。
3. **只有一个挂点**：`CuaSession.call()`。凡是参数里带 `delivery_mode: "foreground"` 的调用，都在前面 `capture`、在 `finally` 里 `restore`。不放在五个调用点上，是因为**第六个前台动作将来加进来时不可能忘记**（这个仓库已经因为"要改很多处才能对齐"的闸门踩过六次坑）。
4. **只在被抢走时才还**：`restore` 先读当前前台窗口的属主，只有它等于**我们刚驱动的那一方**（`owner_pid`，即调用参数里的 `pid`）才动；如果用户在这 150-300ms 里点了别的窗口，那前台是他的，一个字都不碰。这是与旧桥 `foreground_return()` 的**有意差别**（旧实现无条件归还）。
5. **尽力而为，永不反噬**：helper 起不来、超时、拒绝——一律退化成"这次没有守卫"（等于修复前的行为），最多按 60 秒冷却打一条 `cua foreground guard degraded` 之后闭嘴一次；`CYBERBOSS_CUA_FOREGROUND_GUARD=0` 可关；**注入了 `exec` 的 session（测试seam）永远不建 helper**，否则测试会去碰操作者真实桌面。
6. **启动时预热**：`app.js` 在启用 CUA/DB 通道时调 `warmUpCuaForegroundGuard()`，把那次编译放在启动阶段，而不是第一次回复里面。

## Verification

- **离线（新增）**：`test/wechat-cua-foreground-guard.test.js` 12 例全绿——捕获→归还的完整往返与参数形状、没有前台窗口时不动作、用户抢走焦点时不夺回、没有 client pid 时连 helper 都不问、helper 答不了就退化成无守卫、失败后 60 秒冷却内不再问、`=0` 关闭、注入 `exec` 的 session 不建守卫、前台调用被"捕获/归还"包住而后台调用不会、守卫抛异常也绝不让送达失败。
- **真机（决策路径，沙箱内用文件重定向跑通）**：本会话的沙箱禁止带管道的 `spawn`（EPERM），于是用 `cmd /c powershell -File tmp/fg-helper.ps1 < input > output` 直接喂 helper 三条请求，实测原始输出：
  ```
  {"ready":true}
  {"ok":true,"hwnd":1838028,"id":1,"pid":12888}                      # capture：句柄 + 属主 pid
  {"ok":true,"reason":"already","id":2,"restored":false}              # 前台没动过 -> 不动作
  {"ok":true,"reason":"gone","id":3,"restored":false}                 # 窗口已消失 -> 不动作
  {"ok":true,"reason":"not-ours","restored":false,"foreground":1838028}  # 别人持有 -> 不夺回
  ```
- **留下可复跑的只读探针**：`scripts/cua-foreground-guard-probe.js`（`node scripts/cua-foreground-guard-probe.js [--json] [--gates-only]`）覆盖上面三条"拒绝"路径；它在真机上不需要驱动。
- **驱动版本**：本机 `cua-driver 0.31.0`。升级到 ≥0.33.1 仍然是值得做的事（那是上游的正解），但本守卫让它从"必须"变成"可选"。

## 2026-10-09：守卫其实一直没在工作（两个成因，探针的盲区是第三个）

操作者反馈"发完消息后短时间还是占用窗口和焦点，没有还原"。查下去发现三件事，前两件是真缺陷：

1. **PowerShell helper 里每一条 `restore` 都抛异常。** `GetWindowThreadProcessId` 的 `out uint` 参数被传了 `[IntPtr]::Zero`，PowerShell 直接抛 `参数"2"应为 System.Management.Automation.PSReference，请使用 [ref]`。异常被 helper 的 catch 兜住 → 回 `ok:false` → 门面按设计**降级 60 秒**（这期间 `begin()` 也返回 null，等于守卫整个关掉），然后循环：能用的时候捕获成功、一归还就又降级。生产日志里唯一痕迹是那行 `cua foreground guard degraded (参数"2"应为 …PSReference…)`。修法：`$foregroundThread = [uint32]0; [void][…]::GetWindowThreadProcessId($foreground, [ref]$foregroundThread)`。
2. **`AttachThreadInput` 拿到的是 pid，不是 thread id**（这一条才是主因）。`GetWindowThreadProcessId` 的**返回值是线程 id**，写进 out 参数的是**进程 id**；第一版把 out 参数当线程 id 用，于是 `AttachThreadInput($current, 12888, $true)` 拿一个 pid 当线程去附着，稳定失败（Win32 错误 87 / `ERROR_INVALID_PARAMETER`），`attachedForeground=false` → `SetForegroundWindow` 被前台锁拒绝 → **每一条归还都被静默拒绝**（`restored=false reason=refused`，只落在 `stats().leftAlone` 里，日志一行都没有）。修法：`$foregroundThread = [Win]::GetWindowThreadProcessId($foreground, [ref]$pidOut)`，target 同理。修完后真机探针 9/9 全 PASS，包括两次真实的 `SetForegroundWindow`（`attachedForeground=true setOk=true restored=true`，前台从`1838028` → 一次性窗口 → 再回`1838028`，`stats().restored=2`）。
   （顺带验过一条不需要的假设：给该线程造一个隐藏窗口以"建消息队列"**不是**必要条件 —— 去掉它探针同样全绿，所以脚本里没有这段。）
3. **探针只验了闸门，没验动作。** 原探针只跑 `already` / `not-ours` / `gone` 三条"不动作"的分支——它们都在真正 `SetForegroundWindow` **之前**返回，所以整条归还路径一次都没被执行过，闸门全绿而动作是坏的。现在第 4 项由探针自己制造：spawn 一个 PowerShell 建一个一次性 WinForms 窗口，把"用户窗口"作为目标、当前前台作为属主，让守卫真的执行一次 `SetForegroundWindow`；随后再把用户窗口还回去，并断言 `stats().restored === 2`。前台若确实不可附着（提权窗口，UIPI），探针把结论标成 `SKIPPED … Bring a NON-elevated window to the front and re-run`（测量无效，不判守卫失败）。

同一批还做了一处加固：挂载判据从"只看 `delivery_mode === \"foreground\"`"改成**按工具**（`FOCUS_CAPABLE_TOOLS`：click / type_text / press_key / set_value / hotkey / clipboard_write / bring_to_front / scroll / drag）。理由是驱动对"后台"投递是尽力而为，失败时**会自己爬上前台档**（2026-10-06 实测 5 轮后台里 2 轮出现 ~130ms 激活、1 轮抢走不还），那种升级当时完全没被包住。

`stats().lastAnswer` 现在保留 helper 的整份回答（`setOk` / `lastError` / `attachedForeground` / `attachedTarget` / 两个 thread id），"为什么没还"不再需要靠猜。

## Alternatives considered

- **只等驱动升级（0.31.0 → 0.33.1）**：最强理由是上游才是这条行为的正确所有者，一次安装、零新进程、零自研风险。否决原因是它把"焦点一定还回来"继续留在我们进程之外：升级要重新验证扫码登录与打包一致性，而 0.33.1 的"guaranteed restoration"本身也只能靠驱动自证；守卫每次前台动作只多付约 15-30ms，却把这条保证收进我们自己的代码里，两者不冲突。
- **无条件归还（照抄旧桥的 `foreground_return()`）**：最强理由是它是本仓库验证过的实现、语义简单、少一次"谁持有前台"的判断。否决原因是无条件归还会把前台从**用户**手里抢走——用户在这 150-300ms 内点了别的窗口时，我们的"归还"就是一次新的抢占；而 helper 顺手读一次属主 pid 是免费的。
- **连鼠标指针一起还原**：最强理由是 2026-10-06 实测前台档会把指针搬到固定像素且不还（`SetCursorPos` 三个起点都落到 `508,223`），这是操作者同样看得见的副作用。否决原因是**指针位移无法归因**——可能是驱动搬的，也可能是用户自己挪的，误把光标拽回去比留着更糟；这条留在那篇笔记里作为已知未解决项，不在这里赌一个启发式。
- **编译一个 helper exe（`Add-Type -OutputAssembly`），每次调用起一个进程**：最强理由是没有常驻进程、没有管道协议、代码量约为现在的三分之一，每次 40-80ms 的 .NET 启动也不是不能接受。否决原因是每个前台动作要两次启动（capture + restore），合计约 100-160ms，而这条路径正是操作者抱怨"处理中太慢"的那条；常驻进程是 15-30ms 一级。
- **把归还包住整次 send，而不是每个前台动作**：最强理由是每轮只多两次 helper 调用、代码更少、语义更粗。否决原因是最后一次前台动作之后还有一段送达确认（轮询预览行），包整轮就等于让微信在确认期间继续占着前台——旧桥正是为了把"抢焦点的时间窗"压到最短，才在 GUI 动作结束、确认开始前就归还（见那篇笔记的 Alternatives 第一条）。
- **`SetWindowPos(HWND_BOTTOM)` / `SW_MINIMIZE` 之类不抢焦点的替代**：旧桥笔记里已经否决过（不恢复用户原本的前台窗口 / 改变用户自己的窗口状态），本篇不重开。

## Consequences

收益：

- "焦点一定还回来"从**驱动的行为**变成**我们的代码**，并且有可复跑的探针与 `stats().lastAnswer`（`already` / `not-ours` / `gone`）回答"这次为什么没还"。
- 用户自己在动作期间接管焦点时，我们不再抢回来——这是旧实现没有的性质。
- 抢焦点的时间窗没有变长：驱动自己的归还仍是快路径，我们只在它没还时补一次。
- 守卫与送达解耦：它抛异常、超时、起不来，回复照发（有测试锁死）。

代价与边界：

- 机器人运行期间多一个常驻 PowerShell（约 20-40MB）与一个 worker 线程；第一个前台动作若赶在编译完成前，最多等 `warmUpTimeoutMs`（6 秒）才轮到"没有守卫"，预热后不出现。
- 每次前台动作多两次进程内往返（约 15-30ms，暖机后）。
- **只认 `delivery_mode: "foreground"` 这一个判据**：将来驱动若新增一个不靠这个字段就占用前台的工具，必须把它加进这个判据（一处，一个谓词）。
- **不还原鼠标指针**（有意，见 Alternatives）；那篇 2026-10-06 笔记里"指针被搬走不还"的风险仍然有效。
- helper 不可用时是**静默降级 + 一条冷却日志**：从外面看它和"驱动这次自己还了"无法区分，只能靠 `stats()`；这是有意的取舍（宁可少一层保护，也不要因为一次 PowerShell 失败而丢回复）。
- 沙箱里带管道的 `spawn` 被拒（EPERM），所以本会话**没能**在真机上跑通 worker → PowerShell 那条管道协议；协议本身的逻辑用文件重定向逐条验证过，端到端由真实发送覆盖。
