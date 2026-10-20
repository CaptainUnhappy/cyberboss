# 事实

只放**与工具无关的客观事实**：格式、字段、协议、地址、常数、枚举。
多个工具依赖同一份事实时只写这一份 —— 不要在任何工具的 README 里复制。

**该写**：布局与偏移表、编码 / 加密 / 校验、调色板 / 状态码 / 枚举、关键函数地址。
**不该写**：怎么调用某个工具（去 operations.md）、当前做到哪（去 status.md）。

写新结论时标注**日期 + 证据**：哪个地址、哪次实测、哪份样本。
没有证据的写成"推测"，不要写成结论。分开列"已验证"和"还没解决"。

> 完整实验过程与判断依据见 `../README.md`；设计取舍见 `../../../.agents/notes/`。

## 已验证

### 客户端与环境（2026-10-19 本机实测）

| 事实 | 值 | 证据 |
|---|---|---|
| 安装路径（默认） | `D:\Tools\QuarkCloudDrive\quark_cloud_drive.exe` | 文件存在；可用 `CYBERBOSS_QUARK_EXE` 覆盖（quarkctl.py:122） |
| 客户端版本 | `6.6.7.727` | exe VersionInfo（FileVersion / ProductVersion），2026-10-19 |
| exe SHA-256 | `f0f1e1e6eb2fe0f5238b65795b90fa586ce3aefa4c5d611952472f50b54cb9cd` | 2026-10-19 本机 exe（14,082,608 字节，2026-04-30） |
| 进程名 | `quark_cloud_drive.exe` | 2026-09-18 实测；从别的会话杀进程必须 `taskkill /im quark_cloud_drive.exe /f`，`Stop-Process` 静默失败 |
| 用户数据目录 | `%LOCALAPPDATA%\QuarkCloudDrive\User Data` | quarkctl.py `user_data_dir()` |
| 任务表 | `<User Data>\persistence\<profile>\download.db`（SQLite，表 `download_task`） | quarkctl.py `download_db_path()`；2026-09-18 实测 |
| 下载目录（默认） | `%USERPROFILE%\Downloads` | quarkctl.py `download_dir_default()` |
| 下载目录偏好 | `preference.json` → `downloadPosition {enable, lastSavePath}`；首次写留 `.quarkctl.bak` | quarkctl.py `cmd_pref`；2026-09-18 实测 |

**运行会话（状态变化，按日期读）**

- **2026-09-18（当时事实）**：客户端跑在 RDPWrap 隔离会话 session 4（用户 `cwinprobe`）；从 session 1 跑 `status` 会报 `client_pid=None`（两个会话的窗口互不可见）。
- **2026-10-19（复核）**：RDP 隔离栈已退场 —— `cwinprobe` 账号 Disabled（最后登录 2026-09-30）、`cwin*` 计划任务全部 Disabled、TermService 的 `ServiceDll` 已还原为 `C:\WINDOWS\System32\termsrv.dll`、客户端进程未运行、CDP 9222 未监听。→ 退场记录（仅 monorepo 内）：`../../../.agents/notes/implemented/process/2026-10-01-retire-rdp-isolated-session-stack.md`。
- **2026-10-19 22:45（重验）**：从 agent 会话（Windows Session 8，Console）启动客户端 + `--remote-debugging-port=9222` 后，`status` 识别 `client_pid` / `main_hwnd`；`cdp-ops.js list-targets` 返回 6 个 page target（`index.html?name=main`、`share-link-window.html?name=shareLinkWindow`、收银台、PDF 预览等）。→ **CDP 在非隔离会话里可用；当前运行会话 = Session 8**。窗口首次恢复在屏幕外 `(-25600,-25600)`，输入前先挪回。

### 便携配置（2026-10-19）

| 事实 | 值 | 证据 |
|---|---|---|
| 客户端路径 | `QUARK_CLIENT_EXE` → 旧名 `CYBERBOSS_QUARK_EXE` → 历史默认 `D:\Tools\QuarkCloudDrive\quark_cloud_drive.exe` | quarkctl.py:122；2026-10-19 加通用名 |
| 解释器 | `QUARK_PYTHON` → `CYBERBOSS_PYTHON` → 历史 miniconda → PATH | cmd\\quarkctl.cmd |
| 异步任务目录 | `QUARK_JOB_DIR` → 默认 `<工具目录>/tmp/quark-jobs`（随目录拷走，自包含） | cdp-bridge.js |
| CDP 端点 | `CDP_HOST` / `CDP_PORT`（默认 `127.0.0.1:9222`） | cdp-ops.js / cdp-bridge.js |
| 运行依赖 | Node ≥ 22（内置 fetch/WebSocket）；原生层 Python 3（标准库）；零 npm / pip 依赖 | package.json / requirements 均不存在 |

### 运行时与 ctypes（2026-10-19）

`quarkctl.py` 是**原生层**，用 Python 标准库 `ctypes` 直接调 Win32：

| ctypes / Win32 | 用途 | 对应子命令 |
|---|---|---|
| `EnumWindows` / `GetWindowThreadProcessId` / `GetWindowTextW` / `GetClassNameW` / `GetWindowRect` | 枚举顶层窗口、按标题找客户端、取几何 | `status` / `windows` / `focus` / `move` / `clickwin` |
| `GetForegroundWindow` / `SetForegroundWindow` | 前台判定与置顶 | `focus` / `status` |
| `SendInput`（KEYBDINPUT）/ `SetCursorPos` / `mouse_event` | 合成键盘 / 鼠标输入 | `click` / `download` / `keys` / `probe-keys` / `wheel` |
| `PostMessage(WM_CLOSE)` | 关窗且不抢焦点 | `close` |
| `SetWindowPos` | 移动窗口 / 挪出屏幕 | `move` |
| GDI（`CreateCompatibleDC` / `BitBlt` / `GetDIBits`） | 桌面截图与亮度采样（黑屏守卫） | `shot` / `desktop` |

**不需要 Python 的场景**：只用 `cdp-bridge.js`（CDP / Redux / IPC）做启动、状态、下载、异步等待、通知时，全程不碰 ctypes；Node 侧零依赖。只有需要原生窗口操作 / 坐标输入 / GDI 截图 / 强置顶兜底时才需要 Python 与 ctypes。

### 窗口与输入（2026-09-18 实测）

| 事实 | 值 | 证据 |
|---|---|---|
| 窗口识别 | 可见、类名前缀 `Chrome_WidgetWin`、标题含 `夸克` / `网盘` / `分享链接` / `上传` / `传输` / `备份`；不能只按类名（与 Chrome / Edge / Electron 共用） | quarkctl.py `client_pids()`；从 session 1 只按类名抓到过 Chrome |
| 主窗口选择 | 同 pid、可见、`Chrome_WidgetWin*`、取面积最大且有标题的窗口 | quarkctl.py `main_window()` |
| 坐标语义 | `click` / `clickwin` 用**目标窗口客户区坐标**；屏幕坐标需加 `client_origin` | README 踩坑记录 1；2026-09-18 |
| 分享窗几何 | `rect=(190,66,1090,686)`；保存按钮 DOM `client (777,568,103x32)` → 传 `client (829,584)` | 2026-09-18 实测 |
| 文件行常量 | 复选框 `x=70`、首行 `y=249`、行高 `44` | quarkctl.py `row` 默认参数；2026-09-18 实测 |
| 工具栏「下载」默认点 | `client (533,172)` | quarkctl.py `download` 默认参数；客户端改版会失效 |
| 保存对话框 | 窗口类 `#32770`、标题「选择文件」；剪贴板粘贴路径 + 回车可关闭，点确认按钮无效 | 2026-09-18 实测 |
| 前台判据 | `GetForegroundWindow` 是目标窗口；输入前页面 `hasFocus` 必须为 true | 2026-09-18 实测；`quarkctl.py focus` + `cdp-ops.js bring-front` |

### CDP 通道（2026-09-18 起）

| 事实 | 值 | 证据 |
|---|---|---|
| 调试端口 | `9222`（启动参数 `--remote-debugging-port=9222`；`CDP_HOST` / `CDP_PORT` 可覆盖） | cdp-ops.js / cdp-drive.js 的 `HOST` / `PORT` |
| 页面 target | 主窗 `index.html?name=main#/list/all`、分享窗 `share-link-window.html?name=shareLinkWindow`（代码用 `index.html` / `share-link-window` 做子串匹配）；另有收银台、PDF 预览等 | 2026-10-19 `list-targets` 实测；cdp-ops.js `MAIN` / `SHARE` |
| 点击实现 | `Input.dispatchMouseEvent`（真实输入事件）；`element.click()` 对 Quark 的 React 按钮无效（保存按钮实测无反应） | cdp-ops.js 头注释；2026-09-18 实测 |
| 带 URL 启动 | `quark_cloud_drive.exe --remote-debugging-port=9222 <share-url>` 直接打开「分享链接」对话框 | 2026-09-18 实测 |
| 分享页搜索 | 可用，但**必须先置顶**；结果行显示完整路径（`文件夹名 / 文件名`） | 2026-09-18 实测 |

### 渲染层内部接口（2026-10-19 实测）

| 事实 | 值 | 证据 |
|---|---|---|
| 页面全局 | `window.store`（Redux store：`getState` / `dispatch`，主窗 40+ model）；`window.quantum`（Electron/Quantum bridge：`ipc` / `dialog` / `prefHelper` / `quarkDialog` 等）；`window.quark.quantum`（窗口 API） | CDP `Runtime.evaluate`；主窗与分享窗都有 `store` + `quantum` |
| IPC 通路 | `window.quantum.ipc.consume("IPC_CLOUDDRIVE_BRIDGE").invoke({channel:"bridge", method, args})`；主进程对应 `quantum.ipc.produce(...)` | `dist/preloads/ai_page.js`、`dist/renderer/index.js`（模块 369013 / 28542） |
| 下载链路 | `store.dispatch.downloadTask.create({savePath, infos, source, extraParams})` → `createNormalTasks` → `downloadManager.shipTask({fid, name, dirFid, size, path, nodeType})`；`infos[i]` 需 `fid` / `file_name` / `size` / `file`（文件为 true），`dir_fid` 取 `pdir_fid` | `dist/renderer/index.js`（downloadTask model）；2026-10-19 实测 |
| 无输入下载 | 客户端窗口在屏幕外 `(-25600,-25600)`、`hasFocus=false` 时，`cdp-bridge.js download` 仍把 `夸克网盘使用指南.pdf`（1,028,784 B）与 `.jpg`（1,048,183 B）按原字节数落盘 | 2026-10-19 实测；`downloadTask.completeTasks` 6 → 8 |
| 分享窗内部 | `window.store` 的 model 为 `app` / `user` / `preview` / `search` / `modal` / `multipleShare`；同样有 `quantum.ipc` | 2026-10-19 CDP 实测 |
| 下载任务状态 | `downloadTask.completeTasks[i]` 的字段：`id` / `fid` / `name` / `path` / `size` / `progress` / `status`（成功为 `FINISH`）/ `finishTime`；任务也在 `rootCompleteTasks` | 2026-10-19 实测（47,654,277 B mp4） |
| Quark 完成通知 | 独立渲染窗 `modal-notification.html`（窗口名 `notification`，346x150，alwaysOnTop）；主进程 `notification.showNotificationWindow` 创建 | `dist/main/main.js` 通知路由 + 2026-10-19 代码路径确认 |
| 通知开关 | `user.getUserPreference()` 返回 `permissionSwitch.notificationEnable`（默认 **false**）与 `notificationSwitch.downloadEnable`（默认 true）；两者都真才弹通知 | `dist/main/main.js` 默认配置；2026-10-19 实测该账号 `notificationEnable=false` |
| 异步任务文件 | `tmp/quark-jobs/<jobId>.json`：`state`（running/completed/failed/timeout）、`fid/name/size/savePath`、`download`、`file`、`notification`、`waitedMs` | `cdp-bridge.js` 2026-10-19 |
| 通知窗内容（实测） | `title=通知`；正文：`网盘文件下载` / `夸克网盘使用指南.jpg` / `1023.6KB  下载完成` / `查看任务列表打开本地目录`；目标 URL `uccd://cloud.quark/clouddrive/renderer/modal-notification.html` | 2026-10-19 `wait` 抓取（JPG 1,048,183 B） |
| 异步下载基线 | mp4 47,654,277 B：`download --async` → 后台 `wait` 66,791 ms 后返回 `state=completed`、`download.status=FINISH`、`file.bytes=47,654,277`、通知窗文本完整；下载期间 agent 并行执行其他任务，完成时由 harness 后台任务退出提醒 | 2026-10-19 实测 |
| React handler | 元素上的 `__reactProps$*` 保留 `onClick` / `onMouseDown`，可直接调用（传最小事件对象） | 2026-10-19 实测（`文件` 标签成功触发） |
| 应用包结构 | `Resources\app.asar` 是**目录**（`dist/main` / `dist/preloads` / `dist/renderer` / `node_modules`）；真正的 ASAR 归档是 `Resources\app_asar.dll`（246,654,616 B，首部即 ASAR JSON） | 2026-10-19 文件系统实测 |
| REA 分析 | REA CLI 6.4.0 可分析该 app 目录（12 个 JS 源，evidence `ev_4de46f94…`）；REA 的 CDP `list-browser-targets` 只收 HTTP(S)，`uccd://` 页面被列为 unsupported | 2026-10-19 本机实测；完整 JSON 在 `tmp/rea-quark-subset.json`（不入库） |

### 下载 / 保存成功基线（2026-09-18 同一晚）

- 人工点「下载」之后整条链跑通：31 个 `.mp4` 落地，合计 `1,944,969,888` 字节（1,854.9 MiB），`partial=0`。
- `download.db` 从空表长到 `290,816` 字节，`download_task` 出现 17 行 —— 证明任务确实进了客户端自己的队列。
- 该基线的判据被固化进 `verify` / `picker`：看**任务表 + 下载目录内容**，不看单个条目自身大小（Windows 目录通常只有 24KB）。

## 还没解决

1. **主窗顶部动作栏（下载 / 分享 / 复制…）的合成输入**：真鼠标、窗口消息、`SendInput`、悬停、Tab 走焦、10 个候选快捷键、剪贴板下载、CDP 文字定位点击都没有成功记录；UIA 树里也没有动作栏元素。→ **下载已改走渲染层内部接口绕过按钮**（2026-10-19 实测）；按钮本身仍未打通，非下载类按钮操作未逐一验证。
2. **上传 / 分享 / 批量操作**：`dispatch` 可以调任意 model action，但除下载外没有逐一实测；对应 action 名与 payload 需从 `window.store.dispatch` 现场枚举。
3. **客户端改版后的 UI 常量重标**：行高 / 按钮坐标 / 对话框标题没有自动探测，只能实测后更新本文件。
4. **账号状态波动**：2026-09-18 某次实测出现「账号涉嫌违规已被封禁」提示，同一账号晚些时候人工操作成功 —— 服务端权益 / 风控不在工具可控范围，遇到时先人工验证。
5. **客户端从 agent 会话持久启动**：直接 `spawn` 的进程会随调用结束被回收；2026-10-19 用 WMI `Win32_Process.Create` 启动后跨调用存活。换启动方式（计划任务 / 手动双击）需重验，但不影响工具本身。
