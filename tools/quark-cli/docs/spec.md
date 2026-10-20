# 事实

只放**客观事实**：路径、端口、内部接口、字段、状态。怎么操作去 operations.md，进度去 status.md。
写新结论标注**日期 + 证据**。

> 背景与历史实验记录见 `../README.md`；设计取舍见 `../../../.agents/notes/`（仅 monorepo 内）。

## 已验证

### 客户端与环境（2026-10-19 实测）

| 事实 | 值 | 证据 |
|---|---|---|
| 客户端路径 | 自动发现：`QUARK_CLIENT_EXE` → 运行中的 `quark_cloud_drive.exe` 路径 → 注册表 App Paths → 常见安装目录；`launch --exe` 可显式指定 | cdp-bridge.js `findClientExe()`；2026-10-20 |
| 客户端版本 | `6.6.7.727` | exe VersionInfo / CDP UA，2026-10-19 |
| exe SHA-256 | `f0f1e1e6eb2fe0f5238b65795b90fa586ce3aefa4c5d611952472f50b54cb9cd` | 2026-10-19 本机 exe（14,082,608 字节） |
| 进程名 | `quark_cloud_drive.exe` | 任务管理器 / 代码实测 |
| 用户数据目录 | `%LOCALAPPDATA%\QuarkCloudDrive\User Data` | 2026-09-18 实测 |
| 任务表 | `<User Data>\persistence\<profile>\download.db`（SQLite，表 `download_task`） | 2026-09-18 实测 |
| 客户端下载目录（默认） | `%USERPROFILE%\Downloads` | 2026-09-18 实测 |
| 工具默认下载目录 | `<工具>/downloads`（`QUARK_DOWNLOAD_DIR` 可覆盖；`--save-path` 单次覆盖） | 2026-10-20 实现 |
| 便携配置 | `QUARK_CLIENT_EXE` / `QUARK_DOWNLOAD_DIR` / `QUARK_JOB_DIR` / `CDP_HOST` / `CDP_PORT`；Node ≥ 22，零 npm 依赖 | 2026-10-20 |

**运行会话（按日期读）**

- **2026-09-18**：客户端跑在 RDPWrap 隔离会话 session 4（用户 `cwinprobe`）。
- **2026-10-01**：RDP 隔离栈退场（`cwinprobe` 已禁用、`cwin*` 任务全 Disabled、`ServiceDll` 还原 `termsrv.dll`）。
- **2026-10-19**：从 agent 会话（Windows Session 8）启动客户端 + `--remote-debugging-port=9222`，CDP 可用；`launch` 1 秒后出现页面，6 秒后登录态恢复。

### CDP 通道（2026-09-18 起）

| 事实 | 值 | 证据 |
|---|---|---|
| 调试端口 | `9222`（`--remote-debugging-port=9222`；`CDP_PORT` 可覆盖） | src/cdp-ops.js / src/cdp-bridge.js |
| 页面 target | 主窗 `index.html?name=main#/list/all`、分享窗 `share-link-window.html?name=shareLinkWindow`、收银台、PDF 预览等 | 2026-10-19 `targets` 实测 |
| 点击实现 | `Input.dispatchMouseEvent`；`element.click()` 对 React 按钮无效 | src/cdp-ops.js；2026-09-18 |
| 带 URL 启动 | `launch --url <share>` 直接打开「分享链接」对话框 | 2026-10-19 |

### 渲染层内部接口（2026-10-19 实测）

| 事实 | 值 | 证据 |
|---|---|---|
| 页面全局 | `window.store`（Redux：`getState` / `dispatch`）；`window.quantum`（Electron/Quantum 桥，含 `ipc`） | CDP `Runtime.evaluate` |
| IPC 通路 | `window.quantum.ipc.consume("IPC_CLOUDDRIVE_BRIDGE").invoke({channel:"bridge", method, args})` | 主窗 / 分享窗都可用 |
| 下载链路 | `store.dispatch.downloadTask.create({savePath, infos, source})` → `createNormalTasks` → `downloadManager.shipTask(...)` | `dist/renderer/index.js`；2026-10-19 |
| 任务状态 | `downloadTask.completeTasks[i]`：`id` / `fid` / `name` / `path` / `size` / `progress` / `status`（成功 `FINISH`）/ `finishTime` | 2026-10-19 实测 |
| 通知窗 | 独立页面 `modal-notification.html`，title `通知`；需 `permissionSwitch.notificationEnable` 与 `notificationSwitch.downloadEnable` 都为真 | 2026-10-19 实测 |
| 无输入下载 | 窗口在屏幕外、`hasFocus=false` 时仍可按原字节数落盘 | 2026-10-19 实测 |

### 搜索（2026-10-20 实测）

| 事实 | 值 | 证据 |
|---|---|---|
| 搜索入口 | `window.store.dispatch.searchResult.search({keyword})`；结果在 `searchResult.searchAll[]`（每项 `searchType` = dir/doc/video/img/other/package 等 + `list` + `total`） | 2026-10-20 实测 |
| 搜索路由 | `#/list/search?&keyword=<kw>&searchType=all`；搜索模型内部走 `searchGeneral` | 实测 |
| 结果分组 | `MiniMax` → total 40：dir 2 / doc 12 / other 24 / package 2 | 2026-10-20 |
| 转存来源标记 | 条目 `file_source` / `source` / `source_display` 含 `saveas` / `save_share` | 实测 |
| 陷阱 | 页面停在旧搜索/卡住状态时可能返回 0；重载页面后再搜即可（`searchResult.loading` 卡 true 时同理） | 2026-10-20 实测 |

### 文件夹浏览（2026-10-20 实测）

| 事实 | 值 | 证据 |
|---|---|---|
| 转存的内容根 | 路由 `#/list/saveas`；列表在 `window.store.saveFiles.saveasList`（`listType=saveAs`，本机 20 项） | CDP 实测 |
| 文件夹 | 路由 `#/list/all/<fid>`（fid-only 可用）；列表在 `window.store.allFiles.list`，`currentFid=fid` | 2026-10-20 实测 |
| 子文件夹/文件字段 | `fid` / `file_name` / `size` / `dir`（或 `file_type===0`） | 2026-10-20 实测 |
| 导航状态 | `<工具>/tmp/quark-nav.json`：`stack[{name,fid,hash}]` | cdp-nav.js |
| 陷阱 | 在文件夹上下文里直接 dispatch `saveFiles.loadSaveAs({fid:"0"})` 不会恢复根列表；用 hash 回 `#/list/saveas`（保存的根列表仍在 `saveFiles`） | 2026-10-20 实测 |
| 实测样例 | `15.MIniMAX-H3视频生成` fid `81e461c9…`；下有 12 个子文件夹；`diffusion_models` 里有 15.5 GB / 20.9 GB / 34.0 GB 等模型文件 | 2026-10-20 |

### 下载 / 通知基线（2026-10-19）

- PDF：1,028,784 B；JPG：1,048,183 B；mp4：47,654,277 B（异步后台 `wait` 66.8 秒完成）。
- 通知窗正文示例：`网盘文件下载 / 夸克网盘使用指南.jpg / 1023.6KB 下载完成 / 查看任务列表打开本地目录`。
- job 文件：`tmp/quark-jobs/<jobId>.json`，字段 `state` / `file` / `download` / `notification` / `waitedMs`。

## 还没解决

1. **上传 / 分享 / 批量 / 删除**：`dispatch` 可调任意 model action，但除下载外未逐一实测。
2. **失败路径**：断点续传、磁盘不足、网络中断、任务暂停/恢复未验证。
3. **部分转发型 IPC 会超时**（目标窗口未起）；`call` / `dispatch` 已带超时。
4. **账号状态波动**：服务端权益 / 风控不在工具可控范围。
5. **原生窗口能力已删除**：截图 / 坐标点击 / 强置顶不再支持，按设计只用 CDP。

