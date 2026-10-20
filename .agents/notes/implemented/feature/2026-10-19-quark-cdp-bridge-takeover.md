# Agent Note: 夸克客户端无鼠标接管（cdp-bridge.js：store / IPC / React handler 直调）

Status: implemented

## Problem

`tools/quark-cli` 原先靠两条通道驱动夸克客户端：Win32 原生层（`quarkctl.py`）与 CDP 网页层（`cdp-ops.js`，用 `Input.dispatchMouseEvent` 模拟真实输入）。2026-09-18 的实测把边界钉死了：**主窗顶部动作栏（下载 / 分享 / 复制…）对所有合成输入无反应**，只有人手点得动；当时结论是"下载那一下由人点，其余交给 CLI"（见 [隔离会话验证笔记](../testing/2026-09-18-quark-share-download-in-isolated-session.md) 与 [quark CLI 设计笔记](2026-09-18-quark-client-cli-driver.md)）。

2026-10-19 用户要求"彻底接管夸克、不要鼠标和焦点"。客户端的 RDP 隔离栈已退场（[退场记录](../process/2026-10-01-retire-rdp-isolated-session-stack.md)），旧方案（UIA / 真指针注入）还依赖会话与前台窗口，已不成立。

## Decision

**不再模拟输入，直接调用渲染层内部接口。** 客户端是 Electron/Chromium 混合应用，页面暴露了两条内部通路：

1. `window.store`：Redux store，含 `getState` / `dispatch` 与全部 model action；
2. `window.quantum.ipc`：Electron/Quantum 桥，可用 `consume("IPC_CLOUDDRIVE_BRIDGE").invoke({channel:"bridge", method, args})` 调主进程方法；
3. 元素上的 `__reactProps$*` 保留 `onClick` / `onMouseDown`，可直接调用（不派发 Input 事件）。

新增 `tools/quark-cli/cdp-bridge.js`（Node ≥ 22、零依赖），命令面如下：

| 命令 | 作用 |
|---|---|
| `targets` / `state` / `files` | 页面列表、登录态 / 目录 / 任务计数、当前目录条目 |
| `download --fid/--name --save-path [--wait N]` | 建下载任务并轮询落盘（核心能力） |
| `dispatch --model <m> --action <a> --args <json>` | 通用 Redux model action（带超时） |
| `call --method <ipc> [--channel bridge] [--args]` | 通用 IPC 调用（带超时） |
| `react-click --text <label> [--event]` | 直调 React handler（不依赖指针） |
| `eval --expr/--file` | 任意页面内 JS |
| `download --async` / `wait --job` / `jobs` | 异步下载：建任务立即返回 jobId；后台进程等 Quark 完成信号并写回任务文件 |
| `prefs` / `notify-enable` | 读写通知偏好；打开 Quark 自己的完成通知权限 |

下载的内部链路（`dist/renderer/index.js` 里的 downloadTask model）：

`store.dispatch.downloadTask.create({savePath, infos, source, extraParams})` → `createNormalTasks` → `downloadManager.shipTask({fid, name, dirFid, size, path, nodeType})`；`infos[i]` 用当前目录的 file 对象补 `dir_fid = pdir_fid`、`file = true`。

**异步 + 后台提醒（2026-10-19 追加）**：大文件前台等待会占住 agent 回合，因此把"建任务"和"等完成"拆开：

1. `download --async`：dispatch 后把 job 元数据写进 `tmp/quark-jobs/<jobId>.json`（fid/name/size/savePath/taskId），立即返回。
2. `wait --job <id>`：每 1s 通过 CDP 读一次 `downloadTask`（本地 IPC，不消耗 token），按 `taskId` 精确匹配新任务（不能只按 fid/name——同名历史任务会造成误判，已踩过），完成后留 6 秒抓 Quark 自己的通知窗（`modal-notification.html`，浏览器级 `Target.setDiscoverTargets` + `Target.attachToTarget` 读取文本），写回 job 文件并 exit。
3. 把 `wait` 挂成 agent 的后台任务：进程退出即触发 harness 提醒，agent 在下载期间可以并行做别的事。

Quark 的通知需要两个开关都为真：`permissionSwitch.notificationEnable`（本机实测默认 **false**）与 `notificationSwitch.downloadEnable`（默认 true）。新增 `notify-enable` 调 `user.setUserPreference` 打开前者（客户端自己的设置，可逆）。

**便携化 / agent 无关（2026-10-19 追加）**：工具目录要能单独发给其他 agent（Codex / Claude / DSH / 自定义）和另一台电脑（同一份夸克客户端）。做法：

- 不引入 npm / pip 依赖；Node ≥ 22（内置 fetch/WebSocket）+ Python 3（原生层可选）。
- 机器相关配置全走环境变量：`QUARK_CLIENT_EXE` / `QUARK_PYTHON` / `QUARK_JOB_DIR` / `CDP_HOST` / `CDP_PORT`；旧 `CYBERBOSS_*` 名继续兼容。
- 异步任务目录默认落在工具自己的 `tmp/quark-jobs`（随目录拷走，自包含）。
- 新增 `launch`（Node 独占：taskkill + WMI 启动 + 等 CDP；已在跑则复用）与 `doctor`（页面数 / 登录态 / 通知开关 / 客户端版本）做换机自检。
- **Node-only 闭环**：`launch/doctor/state/files/download/wait/notify-enable` 全部在 `cdp-bridge.js` 里，不需要 Python / ctypes；`quarkctl.py`（Python 3 + ctypes）只保留原生窗口 / 鼠标 / GDI 截图兜底，可完全不装。两侧互不依赖。
- `--detach-wait` 在 Windows 用 WMI 创建等待进程，避开 agent 对子进程树的回收；普通 shell 也能用。
- 跨仓库笔记引用降级为普通文本并标注"仅 monorepo 内"，单发时不会出现死链。

REA 的使用（用户指定）：本会话的 REA MCP 桥不可用（任何 `mcp__rea__*` 调用都在 dispatch 前被中止），改用本机 `rea` CLI 6.4.0：

- `rea doctor`：无 Ghidra / IDA provider（原生反编译不可用），JS/CDP 能力可用；
- `rea list-browser-targets http://127.0.0.1:9222`：`targets=[]`、`excluded.unsupported_url=6` —— Quark 页面是 `uccd://` 自定义 scheme，REA 只收 HTTP(S)；
- `rea analyze-javascript-application`：对"package.json + dist/main + dist/preloads"子集分析成功（12 个 JS 源，evidence `ev_4de46f94616231c5265fa38889e8baf9df12c49ab1e26ebbe4582df3e33f3ee5`），得到 app 图与 `IPC_CLOUDDRIVE_BRIDGE` 等入口；完整 JSON 落在 `tmp/rea-quark-subset.json`（gitignored）。原目录 `Resources/app.asar` 是目录而非归档，真正的 ASAR 归档是 `Resources/app_asar.dll`（246,654,616 B）。

## Verification

2026-10-19 在 agent 会话（Windows Session 8）实测，客户端由 WMI 启动以跨调用存活，窗口位于屏幕外 `(-25600,-25600)`、`window-state` 报告 `hasFocus=false`：

- `cdp-bridge.js download --name "夸克网盘使用指南.pdf" --save-path D:\Projects\cyberboss\tmp\quark-bridge-dl` → 落盘 **1,028,784 字节**，与源文件大小一致；
- `cdp-bridge.js download --name "夸克网盘使用指南.jpg" --save-path ...\quark-bridge-dl2` → 落盘 **1,048,183 字节**；
- 两次均无鼠标事件、无前台切换；`downloadTask.completeTasks` 由 6 增至 8；
- `dispatch --model downloadTask --action updateTasks` 正常返回 `{"type":"downloadTask/updateTasks"}`；
- `react-click --text 文件` 命中并调用了 `onClick`（返回 `handled: null`）；
- 异步：`download --async` 后立即启动 `wait` 作为后台任务，47,654,277 B 的 mp4 下载期间 agent 并行改文档；后台任务完成时触发 in-session 提醒（DSH 后台 job 退出），耗时 66,791 ms；job 文件记录 `state=completed`、`file.bytes=47,654,277`、`download.status=FINISH`；
- 通知：`notify-enable` 把 `permissionSwitch.notificationEnable` 从 false 改为 true 后，`wait` 抓到 Quark 自己的通知窗（`modal-notification.html`，title `通知`），正文为 `网盘文件下载 / 夸克网盘使用指南.jpg / 1023.6KB 下载完成 / 查看任务列表打开本地目录`（JPG 1,048,183 B，waitedMs 5,326）；
- 踩坑：`wait` 最初只按 fid/name 匹配 `completeTasks`，被同名历史任务骗过（6 秒即返回、文件尚未落盘）；改为优先按 `taskId` 精确匹配，并对 fid/name 回退加 `finishTime >= job.createdAt` 约束。
- `call --method clouddrive.getSystemInfo` 返回 `method ... not found`（桥是通的）；`clouddrive.getRecentDirs` 超时（转发方法没有响应）—— 因此 `call` / `dispatch` 都加了超时。
- 便携：把 `tools/quark-cli` 整体拷到 `C:\Users\79388\AppData\Local\Temp\quark-cli-portable\quark-cli`（仓库外）后，`doctor`（ok:true、6 页面、登录态、通知开关、版本 6.6.7.727）、`state`、`cmd\quarkctl.cmd status` 均正常；`QUARK_JOB_DIR` 覆盖生效；默认 job 目录为 <拷贝目录>/tmp/quark-jobs。
- 独立等待：`download --async --detach-wait` 经 WMI 创建 `wait`（`waitPid=12596`、`waitMethod=wmi`），跨调用存活并在 10.2 秒后把 job 写成 `state=completed`、`file.bytes=1,048,183`。
- `doctor` 退出码修复：早期在 libuv 关闭 WebSocket 期间 `process.exit` 触发 assertion（0xC0000409）；延后 300ms 强制退出并去掉额外 Node fetch 后稳定为 0。
- Node-only 启动：`launch` 检测到 9222 已在听→`alreadyRunning`；`--force` 走 `taskkill` + WMI 启动，1.0 秒后 CDP 出现页面；6 秒后 `doctor` 登录态恢复、6 个页面。全程未调用 Python。

文档与 README 已同步（`README.md` 新增"无鼠标接管"与"便携性 / 其他 agent"两节、`docs/spec.md` 新增"渲染层内部接口"与"便携配置"表、`docs/operations.md` 新增命令表 / 踩坑 / 便携节、`docs/status.md` / `docs/history.md` 回填）。`npm run verify-notes` 通过。

## Alternatives considered

- **继续走 UIA / 真实指针注入**：最强理由是它是真正的"用户级"操作，链路与人工点击完全一致，风险最低。否决原因：UIA 树里没有动作栏元素（`--force-renderer-accessibility` 会弹「发生个人资料错误」并让页面空白），真指针注入又要求目标窗口在前台且 RDP 隔离栈已退场——依赖条件已经不成立。
- **用 Frida / 原生 IPC hook 或内存补丁直控客户端**：最强理由是完全绕开渲染层，甚至能覆盖原生控件。否决原因：需要注入/管理员权限与反检测对抗，成本高、脆弱且不可回滚；而渲染层本来就把同样的能力以 JS API 暴露出来，没必要下沉到原生层。
- **只用 CDP 的 Input.dispatchMouseEvent 点 React 元素**：最强理由是改动最小，不碰应用内部。否决原因：动作栏按钮对任何输入事件都无反应（2026-09-18 已逐一排除），且"点元素"最终仍要落到 handler 或 store，既然能直接调用就没理由再模拟指针。
- **走网页版 / 后端 API（带 cookie）**：最强理由是彻底脱离客户端，可服务器化。否决原因：需要解密客户端 cookie 并复现签名头，账号风控与维护成本最高；本次目标只需"本机无鼠标自动化"，渲染层直调已足够。
- **把能力塞进 `quarkctl.py`（原生层）**：最强理由是保持单一 CLI 入口。否决原因：该能力完全建立在 CDP + 渲染层 JS 上，放进 Python 只会增加一层调用；新增 `cdp-bridge.js` 与既有 `cdp-*.js` 同层，职责清晰。
- **异步等待用前台阻塞（agent 在 `download` 里等）**：最强理由是调用方只写一条命令、结果直接返回。否决原因：等待期间 agent 回合被占住，大文件（47 MB 约 40 秒，2 GB 更久）会白烧 token/时间；改用 `--async` + 后台 `wait`，进程退出由 harness 提醒，下载期间可并行做别的。
- **只保留 Python 单运行时（去掉 Node）**：最强理由是原生层本来就是 Python，能少装一个运行时。否决原因：Python 标准库没有 WebSocket 客户端，要在 `urllib` 上手写握手/帧解析才能连 CDP，代码量与脆弱性都更高；而 Node ≥22 内置 `fetch`/`WebSocket`，零依赖即可完成全部 CDP 操作，Node-only 是成本更低的单边方案（Python 保留为可选原生兜底）。
- **只面向 DSH（用它的后台 job / MCP 工具做提醒）**：最强理由是当前会话里验证最省事，提醒直接进聊天。否决原因：用户明确要求 Codex / Claude 等任意 agent 与另一台电脑都能用；DSH 专有机制会把工具锁死在一个宿主里。最终把完成信号做成"进程退出码 + stdout JSON + job 文件"，任何 agent 用自有后台能力或普通 shell 都能消费。
- **用 `config.json` 代替环境变量**：最强理由是对非技术用户更直观、路径集中。否决原因：Python / Node / 批处理三方读同一份 JSON 要各自实现解析，且现有 `CYBERBOSS_*` 变量还在用；5 个配置项不值得引入格式，环境变量是三种进程都原生支持的最小公约数。
- **只轮询目标文件是否出现，不抓 Quark 通知**：最强理由是最稳、不依赖客户端内部事件。否决原因：文件出现 ≠ 任务成功（目录/多文件/失败重试），而且用户明确要求用 Quark 自己的通知；实现里两者都留：任务状态是成功判据，通知窗是"完成提醒"的可读证据。

## Consequences

- **收益**：下载不再依赖鼠标、前台或窗口可见性；`state` / `files` / `dispatch` 把客户端的 model 层变成可脚本接口，后续上传 / 分享 / 批量操作可以按同一模式扩展；失败时能直接看到 store 状态与任务计数，比"点不动"可诊断。
- **运行时取舍**：推荐 Node-only；Python + ctypes 只在原生窗口 / 坐标 / 截图 / 强置顶场景需要，装不装都能用 CDP 接管。
- **便携性的代价**：目录里会生成 `tmp/quark-jobs/`（根 .gitignore 的 `tmp/` 规则覆盖）；`--detach-wait` 依赖 Windows + PowerShell（WMI），非 Windows 不可用（工具本身也只在 Windows 跑）；`doctor` 只证明能连上并读到偏好，不校验文件系统权限。
- **代价**：接口是客户端内部实现（`window.store`、`quantum.ipc`、Redux model 名），客户端升级随时可能改；`cdp-bridge.js` 需要跟着实测重标。绕过 UI 也意味着跳过了页面层可能做的校验，使用时必须自己保证参数正确、只操作授权范围内的文件。
- **未覆盖**：上传 / 分享 / 批量 / 删除等 model action 尚未逐一实测；部分转发型 IPC 会超时（已加超时，但原因未查清）；大文件、断点续传、磁盘不足等失败路径未验证；`react-click` 只能调 handler，不等价于完整用户手势（依赖 `isTrusted` 的流程不适用）。
- **遗留**：客户端窗口当前被保存到屏幕外 `(-25600,-25600)`；需要 GUI 操作时先 `quarkctl.py move --hwnd <hwnd> --x 100 --y 100` 挪回。REA 的 Ghidra/IDA provider 未安装，原生层反编译仍缺位。
- **2026-10-19 后续**：本笔记验证完成后，用户要求只依赖 Node，原生层 `quarkctl.py`（Python + ctypes）已删除；`cdp-bridge.js` 补了 `launch` 后成为完整 Node-only 入口。见 [simplification note](../simplification/2026-10-19-quark-cli-drop-python-native-layer.md)。
