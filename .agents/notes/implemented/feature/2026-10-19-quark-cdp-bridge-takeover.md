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

下载的内部链路（`dist/renderer/index.js` 里的 downloadTask model）：

`store.dispatch.downloadTask.create({savePath, infos, source, extraParams})` → `createNormalTasks` → `downloadManager.shipTask({fid, name, dirFid, size, path, nodeType})`；`infos[i]` 用当前目录的 file 对象补 `dir_fid = pdir_fid`、`file = true`。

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
- `call --method clouddrive.getSystemInfo` 返回 `method ... not found`（桥是通的）；`clouddrive.getRecentDirs` 超时（转发方法没有响应）—— 因此 `call` / `dispatch` 都加了超时。

文档与 README 已同步（`README.md` 新增"无鼠标接管"节、`docs/spec.md` 新增"渲染层内部接口"表、`docs/operations.md` 新增命令表与踩坑、`docs/status.md` / `docs/history.md` 回填）。`npm run verify-notes` 通过。

## Alternatives considered

- **继续走 UIA / 真实指针注入**：最强理由是它是真正的"用户级"操作，链路与人工点击完全一致，风险最低。否决原因：UIA 树里没有动作栏元素（`--force-renderer-accessibility` 会弹「发生个人资料错误」并让页面空白），真指针注入又要求目标窗口在前台且 RDP 隔离栈已退场——依赖条件已经不成立。
- **用 Frida / 原生 IPC hook 或内存补丁直控客户端**：最强理由是完全绕开渲染层，甚至能覆盖原生控件。否决原因：需要注入/管理员权限与反检测对抗，成本高、脆弱且不可回滚；而渲染层本来就把同样的能力以 JS API 暴露出来，没必要下沉到原生层。
- **只用 CDP 的 Input.dispatchMouseEvent 点 React 元素**：最强理由是改动最小，不碰应用内部。否决原因：动作栏按钮对任何输入事件都无反应（2026-09-18 已逐一排除），且"点元素"最终仍要落到 handler 或 store，既然能直接调用就没理由再模拟指针。
- **走网页版 / 后端 API（带 cookie）**：最强理由是彻底脱离客户端，可服务器化。否决原因：需要解密客户端 cookie 并复现签名头，账号风控与维护成本最高；本次目标只需"本机无鼠标自动化"，渲染层直调已足够。
- **把能力塞进 `quarkctl.py`（原生层）**：最强理由是保持单一 CLI 入口。否决原因：该能力完全建立在 CDP + 渲染层 JS 上，放进 Python 只会增加一层调用；新增 `cdp-bridge.js` 与既有 `cdp-*.js` 同层，职责清晰。

## Consequences

- **收益**：下载不再依赖鼠标、前台或窗口可见性；`state` / `files` / `dispatch` 把客户端的 model 层变成可脚本接口，后续上传 / 分享 / 批量操作可以按同一模式扩展；失败时能直接看到 store 状态与任务计数，比"点不动"可诊断。
- **代价**：接口是客户端内部实现（`window.store`、`quantum.ipc`、Redux model 名），客户端升级随时可能改；`cdp-bridge.js` 需要跟着实测重标。绕过 UI 也意味着跳过了页面层可能做的校验，使用时必须自己保证参数正确、只操作授权范围内的文件。
- **未覆盖**：上传 / 分享 / 批量 / 删除等 model action 尚未逐一实测；部分转发型 IPC 会超时（已加超时，但原因未查清）；大文件、断点续传、磁盘不足等失败路径未验证；`react-click` 只能调 handler，不等价于完整用户手势（依赖 `isTrusted` 的流程不适用）。
- **遗留**：客户端窗口当前被保存到屏幕外 `(-25600,-25600)`；需要 GUI 操作时先 `quarkctl.py move --hwnd <hwnd> --x 100 --y 100` 挪回。REA 的 Ghidra/IDA provider 未安装，原生层反编译仍缺位。
