# 状态

开工前读这页。**这是唯一会天天变的地方**：规则在 AGENTS.md，事实在 spec.md。
更新约定：改完东西就改这页，并在 history.md 顶部加一行。

**一句话**：分享链接「读取 → 逐层进入 → 勾选 → 保存 → 转存核验」已跑通（CDP 通道）；**本地下载已可无鼠标、无焦点完成**（`cdp-bridge.js` 直调 Redux store）；大文件走 `--async` + 后台 `wait`，完成时后台任务退出提醒 agent，等待期间不占 token。下一步把同一模式覆盖上传 / 分享 / 批量。**环境已重验**：客户端在 agent 会话（Windows Session 8）+ CDP 可用，不再依赖 RDP 隔离栈。

## 已完成

- 2026-09-18：`quarkctl.py` 原生层 19 个子命令落地，每步打印状态行；窗口识别改按标题、进程发现不 spawn 控制台子进程。
- 2026-09-18：分层边界实测（OS 合成输入 vs 人工输入），确认顶部动作栏只认真人指针；`verify` 改为 walk 目录内容。
- 2026-09-18：CDP 网页层固化为 `cdp-ops.js`（分享读取 / 勾选 / 保存 / 刷新核验）+ 一键编排 `cmd/`；端到端成功基线写入 README。
- 2026-09-18：输入前置顶（`bring-front` / `focus` / `move`），修掉微信抢焦点；`restart` 改用 `taskkill`。
- 2026-10-01：机器绑定清零 —— 客户端 / 解释器路径改为 `CYBERBOSS_QUARK_EXE` / `CYBERBOSS_PYTHON`，启动器从自身位置推导。
- 2026-10-01：RDP 隔离会话栈退场（repo-wide，commit 4567902）→ quark-cli 的 session 4 运行前提失效；2026-10-19 复核账号与任务均已禁用。
- 2026-10-19：建立文档规范（AGENTS.md + docs/ + test/ 归位，一次性脚本移入 test/）。
- 2026-10-19：重验运行环境 —— 在 agent 会话（Windows Session 8）启动客户端 + CDP 9222；`status` 识别窗口，`list-targets` 返回 6 个页面（首页 / 分享链接 / 收银台 / PDF 预览等）。
- 2026-10-19：用 REA CLI 分析客户端 JS（`app.asar` 目录，12 个源，evidence `ev_4de46f94…`）；新增 `cdp-bridge.js`，实测无鼠标 / 无焦点下载 PDF（1,028,784 B）与 JPG（1,048,183 B）成功。
- 2026-10-19：Node-only 模式：`cdp-bridge.js launch/doctor/state/files/download/wait/notify-enable` 可独立完成闭环（含启动客户端，WMI 独立进程），不需要 Python / ctypes；
- 2026-10-19：便携化：全目录零 npm/pip 依赖；客户端 / 解释器 / 任务目录 / CDP 端点全部环境变量化（`QUARK_*`，兼容旧名）；`doctor` 自检；`--detach-wait` 用 WMI 起独立等待进程；整目录拷到仓库外实测 `doctor` / `state` / `quarkctl.cmd` 均可用。
- 2026-10-19：新增异步模式 `download --async` + `wait`（后台进程轮询，不消耗 token）+ `jobs` / `prefs` / `notify-enable`；把 `wait` 挂成 agent 后台任务，完成即退出并带回 Quark 任务状态 / 通知。实测 47 MB mp4：后台 `wait` 66.8 秒退出、通知窗文本完整捕获，下载期间 agent 并行改文档。

## 下一步

1. **用同一模式覆盖更多操作**：从 `store.dispatch` 枚举并实测上传 / 分享 / 批量 / 建文件夹等 model action；优先补 `dispatch` 的 payload 样例。
2. **失败路径**：磁盘空间不足、任务暂停/恢复（`downloadTask.pause/resume/remove`）、网络中断各跑一次，把判据写回 spec；大文件已验证到 47 MB。
3. 客户端升级后重标 UI 常量，并检查 `window.store` / `quantum.ipc` / `wait` 依赖的 `downloadTask` 字段是否变化（改完同步 `docs/spec.md`）。
4. `test/lab` 里的探针按需提升为运行本体 —— 先确认真的会反复用，再动手。

## 工具清单

| 工具 | 版本 | 位置 | 用途 | 状态 |
|---|---|---|---|---|
| Python | 3.11.13 | `D:\Tools\miniconda3\python.exe` | 跑 `quarkctl.py` | 可用（`CYBERBOSS_PYTHON` 可覆盖） |
| Node.js | v24.14.1 | `C:\Program Files\nodejs\node.exe` | 跑 `cdp-*.js` | 可用（需 ≥ 22：内置 fetch / WebSocket） |
| 夸克网盘客户端 | 6.6.7.727 | `D:\Tools\QuarkCloudDrive\quark_cloud_drive.exe` | 被驱动目标 | 2026-10-19 实测：Session 8 可运行 + CDP 可用 |
| Chromium DevTools | 随客户端 | `127.0.0.1:9222` | CDP 通道 | 客户端带 `--remote-debugging-port=9222` 启动时可用 |
| REA CLI | 6.4.0 | `C:\Users\79388\AppData\Roaming\npm\rea` | JS / Electron 静态分析 | 可用（无 Ghidra / IDA provider；MCP 桥本会话不可用） |

## 环境 / 版本台账

可复现所需的一切：哪个二进制是哪个、哈希、补丁偏移、配置改动。
这一节的价值是"半年后还能重建"，不是"今天记一笔"。

- 仓库根：`D:\Projects\cyberboss`；工具目录：`tools\quark-cli`。
- 客户端 exe：`6.6.7.727`，14,082,608 字节，2026-04-30；SHA-256 `f0f1e1e6eb2fe0f5238b65795b90fa586ce3aefa4c5d611952472f50b54cb9cd`。**升级客户端后重记**（hash 变 = UI 常量可能要重标）。
- 配置（环境变量）：`QUARK_CLIENT_EXE`（客户端路径，旧名 `CYBERBOSS_QUARK_EXE`）、`QUARK_PYTHON`（解释器，旧名 `CYBERBOSS_PYTHON`）、`QUARK_JOB_DIR`（异步任务目录，默认 `<工具>/tmp/quark-jobs`）、`CDP_HOST` / `CDP_PORT`（CDP 端点，默认 `127.0.0.1:9222`）。
- 运行会话（2026-10-19 22:45 重验）：客户端可在 **agent 所在会话（Windows Session 8，Console）** 启动；带 `--remote-debugging-port=9222` 后 CDP 可用，`status` 识别 `client_pid` / `main_hwnd`。历史：2026-09-18 跑在 RDPWrap 隔离会话（session 4，用户 `cwinprobe`），该栈 2026-10-01 退场（退场笔记：`../../../.agents/notes/implemented/process/2026-10-01-retire-rdp-isolated-session-stack.md`，仅 monorepo 内）；2026-10-19 复核 `cwinprobe` 已禁用、`cwin*` 任务全部 Disabled、`ServiceDll` 已还原。
- 用户数据：`%LOCALAPPDATA%\QuarkCloudDrive\User Data`；默认下载目录：`%USERPROFILE%\Downloads`。
- 本机 OS：Windows `10.0.26200.9457`（2026-10-19 记录）。

## 已知现象（不是 bug，别去修）

- 从 session 1 跑 `status` 报 `client_pid=None`：两个会话的窗口互不可见，正常。
- 保存成功后分享窗不自动关闭：必须去 `转存的内容` 刷新核验。
- 下载前 `download.db` 没有任务行：正常；`verify` 报零任务只代表没有任务，不代表下载失败。
- 只有在「选中文件后」动作栏才出现「下载」；没选中时找不到它是正常 UI 状态。
- 客户端升级后行坐标 / 按钮位置漂移：是实测常量过期，不是工具逻辑坏了。
- `--force-renderer-accessibility` 启动会弹「发生个人资料错误」且页面空白：本机客户端限制，不是工具 bug。
- `README.md` 里「客户端只在 session 4」是 2026-09-18 的事实；2026-10-19 重验为 agent 会话（Session 8），以本页与 `docs/spec.md` 为准。
- 客户端窗口可能恢复到屏幕外坐标（实测 `(-25600,-25600)`）：`status` 仍报 `visible=True`，但点击会落空；先 `cmd\quarkctl.cmd move --hwnd <hwnd> --x 100 --y 100` 挪回，或手动拖回。
- 从 agent 进程直接 spawn 的客户端会随该次调用结束被回收；要持久运行，用 WMI `Win32_Process.Create` 启动（2026-10-19 重验用的方法）。
- 动作栏按钮仍点不动；但下载已改走 `cdp-bridge.js`，不需要点它。
- 部分 IPC 方法（转发到其他窗口的）会一直不返回：`call` / `dispatch` 已内置超时，超时不要重试同一方法。
