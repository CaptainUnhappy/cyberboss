# 状态

开工前读这页。**这是唯一会天天变的地方**：规则在 AGENTS.md，事实在 spec.md。
更新约定：改完东西就改这页，并在 history.md 顶部加一行。

**一句话**：Node-only 客户端接管已完成：`launch` / `doctor` / 下载（同步+异步）/ 后台 `wait` + Quark 通知 / 分享转存 / **全盘搜索（search）** / **转存内容与子文件夹浏览（cdp-nav）** 均可用；下一步覆盖上传 / 分享 / 批量等 model action 与失败路径。

## 已完成

- 2026-09-18：`quarkctl.py` 原生层 19 个子命令落地（**2026-10-19 已删除**）；CDP 通道固化为 `src/cdp-ops.js` + 一键 cmd。
- 2026-10-19：用 REA CLI 分析客户端 JS（evidence `ev_4de46f94…`）；新增 `src/cdp-bridge.js`，无鼠标 / 无焦点下载 PDF 1,028,784 B、JPG 1,048,183 B。
- 2026-10-19：异步模式 `download --async` + `wait` + `notify-enable`；47 MB mp4 后台等待 66.8 秒，通知窗文本完整。
- 2026-10-19：便携化：`QUARK_*` 环境变量、自包含 job 目录、`doctor`、`--detach-wait`（WMI）；仓库外拷贝目录实测可用。
- 2026-10-20：默认下载目录收敛到 `<工具>/downloads`（`QUARK_DOWNLOAD_DIR` 可覆盖）；清理了本轮测试下载与 REA 临时文件。
- 2026-10-20：新增 `search --name`：dispatch `searchResult.search`，输出 dir/doc/other/package 分组；实测 `MiniMax` 40 项、`InfiniteTalk --type doc` 2 项；搜索结果可直接 `download --fid`（42,198 字节验证）。
- 2026-10-20：新增 `src/cdp-nav.js`：`pwd/ls/cd/back/tree/find`，支持在「转存的内容」中逐层进入子文件夹、递归列内容；实测进入 `15.MIniMAX-H3视频生成`（12 个子文件夹）并用 `tree`/`find` 列出模型文件与大小；`download` 支持从转存列表直接下载。
- 2026-10-20：去掉硬编码路径：客户端 exe 自动发现（env → 运行进程 → App Paths → 开始菜单/固定盘浅扫），代码与文档 0 绝对路径；工具整目录移动后 `doctor` / `launch` / 下载均可用。
- 2026-10-20：目录收敛：6 个运行脚本移入 `src/`，根目录只剩 `AGENTS.md` / `README.md` + 目录；`node src/cdp-bridge.js ...` 为新的调用路径。
- 2026-10-19：Node-only 闭环 `launch`（WMI 启动 + CDP 等待）；**删除 `quarkctl.py` / `cmd\quarkctl.cmd`，移除 Python + ctypes 依赖**。

## 下一步

1. 用 `dispatch` 枚举并实测上传 / 分享 / 批量 / 建文件夹等 model action，补 payload 样例。
2. 失败路径：断点续传、磁盘不足、网络中断、任务暂停/恢复（`downloadTask.pause/resume/remove`）。
3. 客户端升级后检查 `window.store` / `downloadTask` 字段 / 通知窗是否变化；`doctor` 未覆盖的接口靠实测。
4. `test/lab` 探针按需提升为运行本体 —— 先确认真的会反复用。

## 工具清单

| 工具 | 版本 | 位置 | 用途 | 状态 |
|---|---|---|---|---|
| Node.js | v24.14.1 | PATH（需 ≥ 22） | 全部脚本 | 可用 |
| 夸克网盘客户端 | 6.6.7.727 | 自动发现（`QUARK_CLIENT_EXE` 可覆盖） | 被驱动目标 | 2026-10-19 实测可 CDP 驱动 |
| Chromium DevTools | 随客户端 | `127.0.0.1:9222` | CDP 通道 | `launch` 自动带端口 |
| REA CLI | 6.4.0（可选） | PATH | JS / Electron 静态分析 | 可用（无 Ghidra / IDA） |

## 环境 / 版本台账

- 工具目录：`<解压目录>\quark-cli`（可整体移动；代码不依赖绝对路径，客户端路径自动发现）。
- 客户端 exe：`6.6.7.727`，14,082,608 字节，2026-04-30；SHA-256 `f0f1e1e6eb2fe0f5238b65795b90fa586ce3aefa4c5d611952472f50b54cb9cd`。**路径由 `findClientExe()` 自动发现，升级后重记 hash**。
- 配置：`QUARK_CLIENT_EXE`（客户端路径）、`QUARK_JOB_DIR`（任务目录，默认 `<工具>/tmp/quark-jobs`）、`CDP_HOST` / `CDP_PORT`（默认 `127.0.0.1:9222`）。
- 运行会话（2026-10-19）：agent 会话（Windows Session 8，Console）+ CDP；历史：2026-09-18 在 RDPWrap session 4，2026-10-01 退场。
- 本机 OS：Windows `10.0.26200.9457`（2026-10-19 记录）。

## 已知现象（不是 bug，别去修）

- 保存成功后分享窗不自动关闭：必须去 `转存的内容` 刷新核验。
- 下载前 `download.db` 没有任务行：正常；原生 `verify` 已删除，改看任务状态 / job 文件。
- 通知窗只显示几秒：`wait` 抓不到时 `notification=null`，仍以任务 `FINISH` + 文件字节数为准。
- 客户端窗口可能在屏幕外（实测 `(-25600,-25600)`）：CDP 不受影响；需要看见窗口时手动挪回。
- 从 agent 进程直接 spawn 的客户端会随调用结束被回收：`launch` / `--detach-wait` 已用 WMI 规避。
- 没有原生窗口 / 鼠标 / 截图能力：2026-10-19 随 Python 一起删除，按设计只用 CDP。

