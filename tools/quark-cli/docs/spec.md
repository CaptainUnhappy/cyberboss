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
- **2026-10-19（复核）**：RDP 隔离栈已退场 —— `cwinprobe` 账号 Disabled（最后登录 2026-09-30）、`cwin*` 计划任务全部 Disabled、TermService 的 `ServiceDll` 已还原为 `C:\WINDOWS\System32\termsrv.dll`、客户端进程未运行、CDP 9222 未监听。→ 退场记录见 [2026-10-01-retire-rdp-isolated-session-stack](../../../.agents/notes/implemented/process/2026-10-01-retire-rdp-isolated-session-stack.md)。
- **2026-10-19 22:45（重验）**：从 agent 会话（Windows Session 8，Console）启动客户端 + `--remote-debugging-port=9222` 后，`status` 识别 `client_pid` / `main_hwnd`；`cdp-ops.js list-targets` 返回 6 个 page target（`index.html?name=main`、`share-link-window.html?name=shareLinkWindow`、收银台、PDF 预览等）。→ **CDP 在非隔离会话里可用；当前运行会话 = Session 8**。窗口首次恢复在屏幕外 `(-25600,-25600)`，输入前先挪回。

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

### 下载 / 保存成功基线（2026-09-18 同一晚）

- 人工点「下载」之后整条链跑通：31 个 `.mp4` 落地，合计 `1,944,969,888` 字节（1,854.9 MiB），`partial=0`。
- `download.db` 从空表长到 `290,816` 字节，`download_task` 出现 17 行 —— 证明任务确实进了客户端自己的队列。
- 该基线的判据被固化进 `verify` / `picker`：看**任务表 + 下载目录内容**，不看单个条目自身大小（Windows 目录通常只有 24KB）。

## 还没解决

1. **主窗顶部动作栏（下载 / 分享 / 复制…）的合成输入**：真鼠标、窗口消息、`SendInput`、悬停、Tab 走焦、10 个候选快捷键、剪贴板下载、CDP 文字定位点击都没有成功记录；UIA 树里也没有动作栏元素（`--force-renderer-accessibility` 重启会弹「发生个人资料错误」并让页面空白）。→ 目前分工：**下载那一下由人点**，其余交给 CLI。
2. **从 session 1 向 session 4 注入真实指针**（经 RDP 通道）：未验证，且该通道随隔离栈退场已不可用 —— 要在新环境自动化「下载」按钮，得另找注入路径。
3. **客户端改版后的 UI 常量重标**：行高 / 按钮坐标 / 对话框标题没有自动探测，只能实测后更新本文件。
4. **账号状态波动**：2026-09-18 某次实测出现「账号涉嫌违规已被封禁」提示，同一账号晚些时候人工操作成功 —— 服务端权益 / 风控不在工具可控范围，遇到时先人工验证。
5. **客户端从 agent 会话持久启动**：直接 `spawn` 的进程会随调用结束被回收；2026-10-19 用 WMI `Win32_Process.Create` 启动后跨调用存活。换启动方式（计划任务 / 手动双击）需重验，但不影响工具本身。
