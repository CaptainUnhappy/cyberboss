# 历史

一行一次会话，新的在最上面。**只读前 10 行**，更早的按需往下翻，不要整份读进来。

- 2026-10-19 · Node-only 闭环：`launch`（WMI 启动 + CDP 等待）加入 `cdp-bridge.js`；只用 Node 即可启动 / 状态 / 下载 / 异步等待 / 通知，Python + ctypes 仅作原生窗口兜底。
- 2026-10-19 · 便携化：`QUARK_*` 环境变量 + 自包含 job 目录 + `doctor` + `--detach-wait`（WMI）；仓库外拷贝目录实测可用。
- 2026-10-19 · 异步下载：`download --async` + 后台 `wait`（`tmp/quark-jobs/*.json`），完成时后台任务退出提醒 agent；`notify-enable` 打开 Quark 通知权限，`wait` 抓 Quark 通知窗（实测 mp4 47 MB / 66.8 s，通知文本完整）。
- 2026-10-19 · 无鼠标接管：REA CLI 分析客户端 JS 后新增 `cdp-bridge.js`（store / IPC / React handler 直调）；实测下载 PDF 1,028,784 B 与 JPG 1,048,183 B，客户端窗口在屏幕外、无焦点。
- 2026-10-19 · 重验运行环境：客户端在 agent 会话（Windows Session 8）启动 + CDP 9222 可用，`list-targets` 返回 6 个页面（首页 / 分享链接 / 收银台 / PDF 预览）。
- 2026-10-19 · 建立文档规范：AGENTS.md + docs/（spec / operations / status / history）+ test/scripts & test/lab 归位；22 个一次性脚本移出根目录，删空目录；README 保留为完整实验记录。
- 2026-10-01 · 机器绑定清零：客户端 / 解释器路径改环境变量（`CYBERBOSS_QUARK_EXE` / `CYBERBOSS_PYTHON`），启动器从自身位置推导（commit 8e25da3）。
- 2026-10-01 · RDP 隔离会话栈退场（repo-wide，commit 4567902）；quark-cli 的 session 4 运行前提失效，2026-10-19 复核账号 / 任务均已禁用。
- 2026-09-18 · 输入前置顶（`bring-front` / `focus` / `move`）+ `restart` 改 `taskkill`，修掉微信抢焦点与 worker 超时（commit 245c14c）。
- 2026-09-18 · CDP 通道固化为 `cdp-ops.js`（分享读取 / 勾选 / 保存 / 刷新核验）+ 一键编排 cmd（commit bfcbeed）。
- 2026-09-18 · 端到端成功基线：人工点「下载」后 31 个 mp4 落地、`download.db` 出现 17 行任务（commit bb520db）。
- 2026-09-18 · 分层边界实测：顶部动作栏只认真人指针，其余可自动化（commit b649a74）。
- 2026-09-18 · `quarkctl.py` 建立：19 个原生层子命令，每步自证（commit e8572c1）。
