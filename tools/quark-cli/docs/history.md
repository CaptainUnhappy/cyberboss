# 历史

一行一次会话，新的在最上面。**只读前 10 行**。

- 2026-10-20 · 全盘搜索：`cdp-bridge.js search --name`（searchResult.search 分组输出，支持 --type/--saveas），搜索条目可直接下载；实测 MiniMax 40 项 / InfiniteTalk doc 2 项。
- 2026-10-20 · 文件夹浏览：新增 `src/cdp-nav.js`（pwd/ls/cd/back/tree/find），用 hash 路由在「转存的内容」与 `#/list/all/<fid>` 之间切换；实测 `15.MIniMAX-H3视频生成` 12 个子文件夹、tree/find 列出内容与大小。
- 2026-10-20 · 去掉硬编码路径：客户端 exe 自动发现（env → 运行进程 → App Paths → 常见目录）；`cmd\quark-share-save.cmd` 改走 `launch`，不再写死安装路径；docs 里机器路径改为相对/自动发现。
- 2026-10-20 · 下载落点：默认目录改为 `<工具>/downloads`（`QUARK_DOWNLOAD_DIR` 覆盖），清理测试下载 / job / REA 临时文件。
- 2026-10-20 · 目录收敛：`cdp-*.js` 全部移入 `src/`；根目录只保留文档与目录，命令路径改为 `node src/cdp-bridge.js ...`；cmd 脚本同步。
- 2026-10-19 · 精简：删除 `quarkctl.py`（Python + ctypes 原生层）与 `cmd\quarkctl.cmd`；`e2e-share-pdf.cmd` 改 Node-only；项目只依赖 Node ≥ 22。
- 2026-10-19 · Node-only 闭环：`launch`（WMI 启动 + CDP 等待）加入 `cdp-bridge.js`；只用 Node 即可启动 / 状态 / 下载 / 异步等待 / 通知。
- 2026-10-19 · 便携化：`QUARK_*` 环境变量 + 自包含 job 目录 + `doctor` + `--detach-wait`（WMI）；仓库外拷贝目录实测可用。
- 2026-10-19 · 异步下载：`download --async` + 后台 `wait`（`tmp/quark-jobs/*.json`），完成即退出提醒；`notify-enable` + 通知窗抓取（mp4 47 MB / 66.8 s）。
- 2026-10-19 · 无鼠标接管：REA 分析客户端 JS 后新增 `cdp-bridge.js`（store / IPC / React handler 直调）；下载 PDF 1,028,784 B、JPG 1,048,183 B。
- 2026-10-19 · 重验运行环境：agent 会话（Session 8）+ CDP 9222；`list-targets` 6 个页面。
- 2026-10-19 · 建立文档规范：AGENTS.md + docs/ + test/ 归位。
- 2026-10-01 · RDP 隔离会话栈退场；quark-cli 的 session 4 前提失效。
- 2026-09-18 · CDP 通道固化 `cdp-ops.js` + 原生层 `quarkctl.py`（现已删除）。

