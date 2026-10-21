# Agent Note: 注入桥只挂「服务端账号」，多开下按身份选进程

Status: implemented

## Problem

2026-10-15：本机为了跑注入桥装了微信 `4.1.9.23`（并打了多开等长字节补丁），桌面上同时登录着**两个微信实例**。此时 `python/tools/inject_bridge.py` 走的还是老选法：

```python
# wechat_native.py（改动前，节选）
wins = [w for w in find_wechat_windows() if w.get("visible") and pid in proc_by_pid]
if wins:
    main = proc_by_pid[int(wins[0]["pid"])]   # ← 「第一个可见窗口」= 抛硬币
```

多开时这就是抛硬币：hook（DLL + `WxBridgeWorker` + `outbox` + `127.0.0.1:19088` 的 HTTP API）可能整条落在**错的账号**里。而本部署是「读哪个账号的库，就要用哪个账号回信」：读侧 `CYBERBOSS_WECHAT_DB_WXID=wxid_ty69l7hjiqt012`（Ally），写侧 `CYBERBOSS_WECHAT_SEND_BACKEND=bridge`；hook 落在 Azzy（`wxid_s3178hwvzsl922`）的进程里时，`contact.db` 收件人解析用的是 Ally 的库，消息却从 Azzy 的身份发出——账号映射见 [发送白名单笔记](../feature/2026-09-16-send-whitelist.md)。

这个故障的可怕之处是**本地信号全绿**：

- `heartbeat.txt` 每秒在跳，`probeBridge()` 报 `available`；
- 发送拿到的 `ok:true`（worker 只在自己调用成功时写成功回执），机器人侧记 `verified`；
- 唯一不对劲的地方在别人的会话里——回信来自另一个账号，本地没有任何一处在看。

`wechat-update-suppression` 之后本机只剩 `4.1.9.23` 一个安装目录（[笔记](../process/2026-10-13-wechat-update-suppression.md)），**两个实例是同一个二进制**，所以"按安装路径/版本区分"这条路在多开场景下彻底不成立：只有进程里登录的账号能区分它们。

## Decision

**注入桥有了显式的「服务端账号」契约：hook 必须挂在指定的那个账号的进程里，确认不了就不许挂、不许发。**

### 桥侧（`tools/jqr/wx_hook_bridge`）

- `python/inject/wechat_native.py` 新增身份读取：`read_login_profile(pid, base, size)` / `probe_process_account(pid)` / `describe_wechat_instances()`。只读目标进程的登录管理器（原生侧 `wxb_self_profile_json` 用的同一个锚点），回答"这个进程当前服务哪个账号"。读不到就 `ok=False` + 原因（`login_profile_pattern_not_found` / `not_logged_in` / `wxid_unreadable`），**不给猜测值**。镜像扫描改为分块（8 MiB + pattern 长度重叠），不再为一个指纹把整个 `Weixin.dll` 读进单块 buffer。
- `resolve_wechat_target(...)` 取代"取第一个可见窗口"，规则 fail-closed：单实例→就是它；**多实例且没有 pin（`--wxid`/`--account`/`--exe-match` 或 `WX_TARGET_*`）→ 拒绝并打印候选表**；pin 命不中任何进程→拒绝；pin 无法在进程内确认（身份读不出）→拒绝；命中 `WX_DENY_WXIDS`/`--deny-wxid` 的账号→即使显式 `--pid` 也拒绝。`choose_wechat_target()` 保留为薄包装（读侧 `scan_self_profile`/`scan_contacts` 走它，因此同样不再猜）。
- `python/tools/inject_bridge.py`：`--list` 打印每个客户端**及其账号**（身份读不出写明 unknown）；新增 `--status`（桥现在服务谁）、`--stop`（写 `stop.txt` 并等心跳停）、`--wxid/--account/--exe-match/--deny-wxid`、`--allow-unverified`（只在显式 `--pid` 时才有意义）。挂载后自己复核：`POST /api/userInfo` 报的 wxid 必须等于 pin，**不符就写 `stop.txt` 卸载并以非零退出**。
- 「服务端账号」只允许一个：`stop.txt` 是桥根级别的开关，两个 worker 会互相抢 `19088` 与同一个 outbox，这本身也是"azzy 不做"的理由。

### 机器人侧（cyberboss）

- `src/integrations/wechat-bridge/client.js`：`expectedBridgeSelfWxid()`（键 `CYBERBOSS_WECHAT_BRIDGE_SELF_WXID`，缺省回落读到哪个账号的 `CYBERBOSS_WECHAT_DB_WXID`）、`bridgeAccountMode()`（`strict` 默认 / `warn` / `off`）、`fetchBridgeIdentity()`（`POST /api/userInfo`）、`assertBridgeAccount()`（成功结果缓存 60 s，失败不缓存）。
- `sendWeChatBridgeText()` 在**写任何东西之前**调用 `assertBridgeAccount()`：账号不符 → `BRIDGE_WRONG_ACCOUNT`；确认不了（HTTP 打不通/未登录）→ `BRIDGE_ACCOUNT_UNVERIFIED`。两个错误码都**不在** `weixin/index.js` 的回退名单里（那里只放 `BRIDGE_BAD_RECIPIENT`，以及显式开启的 `BRIDGE_UNAVAILABLE`），所以不会静默切到 Cua——错误账号发送必须是一条**响亮的失败**。
- `.env` 写入 pin：`CYBERBOSS_WECHAT_BRIDGE_SELF_WXID=wxid_ty69l7hjiqt012`、`CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE=strict`。

`must / never`：桥 `must` 服务读侧正在读的那个账号；`never` 往被 deny 的账号注入（哪怕 `--pid`）；身份确认不了时 `must not` 留下一个不知归属的 worker。

## 现场修复与日常核对

一键（双击仓库根的 `Cyberboss-Fix-WeChat-Hook.bat`，或）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\cyberboss-fix-wechat-hook.ps1
```

它会：打印每个客户端+账号 → 摘掉现有 worker（`stop.txt` + 结束残留的 `inject_bridge.py` 进程）→ 按 `.env` 的 pin 重新注入（`--wxid <pin> --deny-wxid <名单>`，注入器以隐藏窗口常驻，日志 `~\.cyberboss\logs\wechat-hook-injector.err.log`）→ 轮询 `POST /api/userInfo` 确认它服务的正是 pin → 跑 `scripts\cyberboss-service.ps1 -Mode Restart` → 默认再跑 `scripts\repair-verify.js` 做端到端验证（`-SkipVerify` 跳过）。退出码：2 = 配置/路径缺件，3 = hook 没验成，4 = 服务重启失败，5 = 端到端验证失败。

手工等价步骤：

```powershell
cd D:\Projects\cyberboss\tools\jqr\wx_hook_bridge
# 1) 先看清桌上都有谁（这一步在多开下是必做的）
python python\tools\inject_bridge.py --list
# 2) 摘掉现在挂着的 worker（多开时一次会停掉所有 worker，这正是只留一个账号的原因）
#    如果旧的 inject 窗口还在跑，先 Ctrl+C 它，否则心跳会被它重新写活
python python\tools\inject_bridge.py --stop
# 3) 只把 hook 挂到 Ally
python python\tools\inject_bridge.py --wxid wxid_ty69l7hjiqt012 --deny-wxid wxid_s3178hwvzsl922
# 4) 复核：这一行必须报 Ally 的 wxid
python python\tools\inject_bridge.py --status
```

第 3 步成功时 stderr 会同时打印 `Target: … wxid=…`、被**放过**的其它实例（`left alone: …`）与 `bridge serves: wxid=…`。
deny 名单也可以放在 `.env` 的 `CYBERBOSS_WECHAT_BRIDGE_DENY_WXIDS`（本机 = Azzy 的 wxid），脚本与注入侧都以它为准。

## Testing

- 新增 `test/wechat-bridge-account-pin.test.js`（11 条）：pin 的取值优先级、`strict` 是缺省且非法值不构成退出口、`/api/userInfo` 的解析（含 `code=0` 未登录）、账号相符时的缓存命中、账号不符时 `BRIDGE_WRONG_ACCOUNT`（含 `servingWxid`/`expectedWxid`）、`warn` 只告警、HTTP 不可达时 strict 拒发 / warn 放行、无 pin 或 `off` 时不发请求、以及端到端两条：**账号不符时 outbox 一个字节都不许写**、相符时正常发出且只校验一次。
- 待跑（本会话 shell 不可用：`bash`/`pwsh` 都是 `DSH workspace preparation failed`，因此没有真机证据）：

  ```powershell
  node --test ./test/wechat-bridge-account-pin.test.js   # 新用例
  node --test ./test/wechat-bridge-client.test.js        # 回归：无 pin 时行为不变
  node --check ./src/integrations/wechat-bridge/client.js
  node --check ./src/integrations/wechat-bridge/outbound.js
  python -m py_compile python\inject\wechat_native.py python\tools\inject_bridge.py
  npm run verify-notes
  ```

- 真机验证边界：本次**没有**对运行中的两个微信实例做重新注入（无 shell，且改注入对象属于会动现场的操作），因此「注入侧选对了进程」这一条目前的证据是代码 + 单测，不是现场读数。上面第 1–4 步就是把它变成现场证据的最小流程。
- **现场验证（2026-10-16 12:00，本机多开双实例，已补齐上面那条边界）**：`--list` 读出 pid=31468=Ally（`wxid_ty69l7hjiqt012`）与 pid=48900=Azzy（`wxid_s3178hwvzsl922`）；`--status` 当时报 `bridge serves: Azzy`（即事故态）。按上面 1–4 步执行后：`--status` 报 `bridge serves: wxid=wxid_ty69l7hjiqt012`（Ally），`POST http://127.0.0.1:19088/api/userInfo` 回 `wxid_ty69l7hjiqt012 / Ally`；`node scripts/wechat-self-chat-e2e.js` 六项 checks 全 true（探针 `filehelper localId=779`，同号会话 `89 处理中 → 90 回复`，静默窗内无孤儿回执）。
- **操作坑（本次实测）**：第 3 步的注入进程是**长驻**的 —— 在前台 shell 里跑会被命令超时杀掉，杀掉后心跳立刻转 `STALE`（worker 随之失效），`--status` 仍会打印旧的 `bridge serves` 让人误判成功。必须 detached 常驻（本次用 `Start-Process` 无窗口启动、日志落 `%TEMP%\wx-hook-inject.{out,err}.log`）。另外 Windows PowerShell 5.1 的 `Start-Process` 会因 `NO_PROXY`/`no_proxy` 这类**仅大小写不同**的重复环境键抛 `Item has already been added`，需要在同一进程里先删掉小写变体再启动。

## Alternatives considered

- **只写文档：「多开时请只登录一个账号」**。最强理由：零代码改动，桌面本来就是操作者自己摆的。否掉的原因：hook 是长期在跑的**后台服务**，一次顺手多开就能把身份换掉，而失败在本地所有信号里都是绿的（心跳、回执、`verified`）——靠人记住约束的地方，总会忘。
- **按安装路径/客户端版本选（`--exe-match`）**。最强理由：桥的 324 个偏移锁死 `4.1.9.23`，["只能挂 4.1.9.23" 是真约束](../../proposed/architecture/2026-10-13-wx-hook-bridge-offset-port.md)。否掉的原因：更新抑制之后本机只剩一个安装目录，两个实例是**同一个 `Weixin.exe`**，路径区分不出 Ally 与 Azzy；版本过滤只能挡住"别把桥注进别的版本"，挡不住本次事故。保留为**附加**过滤条件，不做主判据。
- **pin 一个 PID 文件（像 UIA 桥那样）**。最强理由：最便宜，无需读进程内存。否掉的原因：PID 每次重启客户端都会变，pid 文件记的是"上次注入的那个"而不是"该注入的那个"；同类"pid 文件指错进程"的故障本仓库已经修过一次（[笔记](2026-09-29-watchdog-recovers-uia-pid-file-from-endpoint-owner.md)）。PID 只作为 `--pid` 显式覆盖保留。
- **只检查不拦：注入后把身份打进日志**。最强理由：零新增失败面，发送路径完全不动。否掉的原因：本次事故的定义就是"本地信号全绿"，一行日志拦不住用错账号发出的那条回复；而拦截的代价很小——本地 HTTP 一次、结果缓存 60 s。
- **让机器人从消息库反推身份**（读侧已知自己打开的是哪个账号）。最强理由：不用改桥。否掉的原因：读侧知道的是"库是谁的"，不知道"hook 在谁的进程里"，而校验要的恰恰是后者——这个事实只有桥自己（`/api/userInfo`）能回答。
- **多开直接判违规、一律拒绝运行**。最强理由：单实例最安全，也符合 [多席位笔记](../../proposed/architecture/2026-10-04-multi-tenant-access.md) 里"同桌面多开是多席位要避免的形态"。否掉的原因：那篇的结论是"席位 = 机器"，而本机是**开发/验证机**，操作者为了跑 `4.1.9.23` 的桥本来就要多开；把"多开"一刀禁掉等于把注入桥也禁掉。这里要做的是**在多开里选对人**，不是否认多开。

## Consequences

- 收益：**错账号发送从静默变成响亮失败**。桥侧选不出唯一目标就拒注入，挂载后自证一次身份；机器人侧在写 outbox 之前核对身份，不符（或无法确认）就不发，也不回退到 Cua。
- 收益：多开下的目标选择从"第一个可见窗口"变成"登录账号"，`--list` / `--status` 两条命令就能把"谁是谁、谁在服务"读出来，事故不再需要靠翻日志复现。
- 收益：身份读取顺手把镜像扫描改成分块，不再为一个指纹分配整镜像大小的 buffer；`scan_self_profile` / `scan_contacts` 也吃到了同一份实现。
- 代价：身份判据依赖 `Weixin.dll` 内登录管理器的内存锚点（`48 8B 0D …`）。客户端换版本后若锚点漂移，身份会变成 `unknown`：多开下必须显式 `--pid` + `--allow-unverified`，而**机器人侧会直接拒发**（`BRIDGE_ACCOUNT_UNVERIFIED`）——这是刻意的，宁可不发也不冒充另一个账号；应急出口是 `CYBERBOSS_WECHAT_BRIDGE_ACCOUNT_MODE=warn`。
- 代价：`strict` 下身份 API 打不通就发不出消息，即便走文件队列本来能发。缓解是缓存 60 s + `warn` 出口；取舍理由是"错账号"比"晚一点发"贵得多。
- 代价：读侧的 `choose_wechat_target()` 也变严了——多开且没有 `WX_TARGET_*` 时，`scan_self_profile` / `scan_contacts` / 面板类工具会直接失败而不是随便挑一个。这是行为变更，按"宁可不答也别答错"处理。
- 未覆盖：本笔记不解决"桥本体偏移锁死 `4.1.9.23`"这件事（见[偏移移植方案](../../proposed/architecture/2026-10-13-wx-hook-bridge-offset-port.md)），也不改变[发送后端](../feature/2026-10-13-wechat-bridge-send-backend.md)的选择；它只保证**桥落在哪个账号里是被指名的、可核对的**。
- 未覆盖：Cua 侧找窗的身份判据是另一条线（按客户端二进制过滤，见[笔记](2026-10-14-wechat-window-picker-prefers-client-binary.md)）；两条线共用同一个前提——"先确认这是对的客户端/账号，再谈发送"。**2026-10-16 更新**：Cua 那条线不再试图识别账号——候选跨多个客户端进程时直接拒绝，且 CUA 写侧在本部署关闭，见[CUA 关掉，azzy 不再是服务可操作对象](2026-10-16-cua-disabled-and-azzy-off-limits.md)。
