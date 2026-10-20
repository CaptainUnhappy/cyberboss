# 状态

开工前读这页。**这是唯一会天天变的地方**：规则在 AGENTS.md，事实在 spec.md。
更新约定：改完东西就改这页，并在 history.md 顶部加一行。

**一句话**：分享链接「读取 → 逐层进入 → 勾选 → 保存 → 转存核验」已跑通（CDP 通道）；本地下载仍卡在「按下动作栏下载按钮」这一步，需要人工点一下，之后 `picker` / `verify` 接手。**环境前提变了**：RDP 隔离会话栈于 2026-10-01 退场，原来的 session 4 假设待重验。

## 已完成

- 2026-09-18：`quarkctl.py` 原生层 19 个子命令落地，每步打印状态行；窗口识别改按标题、进程发现不 spawn 控制台子进程。
- 2026-09-18：分层边界实测（OS 合成输入 vs 人工输入），确认顶部动作栏只认真人指针；`verify` 改为 walk 目录内容。
- 2026-09-18：CDP 网页层固化为 `cdp-ops.js`（分享读取 / 勾选 / 保存 / 刷新核验）+ 一键编排 `cmd/`；端到端成功基线写入 README。
- 2026-09-18：输入前置顶（`bring-front` / `focus` / `move`），修掉微信抢焦点；`restart` 改用 `taskkill`。
- 2026-10-01：机器绑定清零 —— 客户端 / 解释器路径改为 `CYBERBOSS_QUARK_EXE` / `CYBERBOSS_PYTHON`，启动器从自身位置推导。
- 2026-10-01：RDP 隔离会话栈退场（repo-wide，commit 4567902）→ quark-cli 的 session 4 运行前提失效；2026-10-19 复核账号与任务均已禁用。
- 2026-10-19：建立文档规范（AGENTS.md + docs/ + test/ 归位，一次性脚本移入 test/）。

## 下一步

1. **先重验运行环境**：隔离会话栈退场后，客户端从哪个会话启动、CDP 9222 是否仍可用。最小验证：`quarkctl.py status` + `node cdp-ops.js list-targets`；结论回填本页与 `docs/spec.md`。
2. **动作栏那一下**（唯一硬缺口）：① 新环境下注入真实指针（原 RDP 通道已不可用，需另找路径）；② 客户端有其它开无障碍的方式后走 UIA `Invoke`（`--force-renderer-accessibility` 本机已证明会弹「发生个人资料错误」，暂不可用）；③ 绕开客户端走网页版 / 后端 API（需要账号 cookie，成本最高）。
3. 客户端升级后重标 UI 常量：行高、工具栏按钮坐标、保存对话框标题（改完同步 `docs/spec.md`）。
4. `test/lab` 里的探针按需提升为运行本体 —— 先确认真的会反复用，再动手。

## 工具清单

| 工具 | 版本 | 位置 | 用途 | 状态 |
|---|---|---|---|---|
| Python | 3.11.13 | `D:\Tools\miniconda3\python.exe` | 跑 `quarkctl.py` | 可用（`CYBERBOSS_PYTHON` 可覆盖） |
| Node.js | v24.14.1 | `C:\Program Files\nodejs\node.exe` | 跑 `cdp-*.js` | 可用（需 ≥ 22：内置 fetch / WebSocket） |
| 夸克网盘客户端 | 6.6.7.727 | `D:\Tools\QuarkCloudDrive\quark_cloud_drive.exe` | 被驱动目标 | 2026-09-18 在 session 4；当前会话待重验 |
| Chromium DevTools | 随客户端 | `127.0.0.1:9222` | CDP 通道 | 客户端带 `--remote-debugging-port=9222` 启动时可用 |

## 环境 / 版本台账

可复现所需的一切：哪个二进制是哪个、哈希、补丁偏移、配置改动。
这一节的价值是"半年后还能重建"，不是"今天记一笔"。

- 仓库根：`D:\Projects\cyberboss`；工具目录：`tools\quark-cli`。
- 客户端 exe：`6.6.7.727`，14,082,608 字节，2026-04-30；SHA-256 `f0f1e1e6eb2fe0f5238b65795b90fa586ce3aefa4c5d611952472f50b54cb9cd`。**升级客户端后重记**（hash 变 = UI 常量可能要重标）。
- 配置（环境变量）：`CYBERBOSS_QUARK_EXE`（客户端路径）、`CYBERBOSS_PYTHON`（解释器）、`CDP_HOST` / `CDP_PORT`（CDP 端点，默认 `127.0.0.1:9222`）。
- 运行会话（历史）：2026-09-18 客户端跑在 RDPWrap 隔离会话（session 4，用户 `cwinprobe`），部署契约见 [rdpwrap 笔记](../../../.agents/notes/implemented/process/2026-09-18-rdpwrap-isolated-session-deployment.md)；该栈已于 2026-10-01 退场（[退场笔记](../../../.agents/notes/implemented/process/2026-10-01-retire-rdp-isolated-session-stack.md)）。**2026-10-19 复核**：`cwinprobe` Disabled、`cwin*` 任务全部 Disabled、`ServiceDll`=`C:\WINDOWS\System32\termsrv.dll`、客户端未运行、9222 未监听 —— 当前会话归属待重验。
- 用户数据：`%LOCALAPPDATA%\QuarkCloudDrive\User Data`；默认下载目录：`%USERPROFILE%\Downloads`。
- 本机 OS：Windows `10.0.26200.9457`（2026-10-19 记录）。

## 已知现象（不是 bug，别去修）

- 从 session 1 跑 `status` 报 `client_pid=None`：两个会话的窗口互不可见，正常。
- 保存成功后分享窗不自动关闭：必须去 `转存的内容` 刷新核验。
- 下载前 `download.db` 没有任务行：正常；`verify` 报零任务只代表没有任务，不代表下载失败。
- 只有在「选中文件后」动作栏才出现「下载」；没选中时找不到它是正常 UI 状态。
- 客户端升级后行坐标 / 按钮位置漂移：是实测常量过期，不是工具逻辑坏了。
- `--force-renderer-accessibility` 启动会弹「发生个人资料错误」且页面空白：本机客户端限制，不是工具 bug。
- `README.md` 里「客户端只在 session 4」是 2026-09-18 的事实，现已过期；以本页与 `docs/spec.md` 的 2026-10-19 复核为准。
