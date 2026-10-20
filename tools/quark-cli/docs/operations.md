# 操作

只放**怎么做**：界面路径、CLI 用法、固定流程。
领域规则在 AGENTS.md，格式事实在 spec.md，两边都不在这里重复。

## 常用操作

| 操作 | 做法 | 注意 |
|---|---|---|
| 看客户端状态 | `cmd\quarkctl.cmd status` | 隔离栈已退场；`client_pid=None` 先当作环境问题排查 |
| 换机器先自检 | `node cdp-bridge.js doctor` | 页面数 / 登录态 / 通知开关 / 客户端版本 |
| **无鼠标下载（推荐）** | `node cdp-bridge.js download --name <关键字> --save-path <目录> --wait 60` | 直调 store，无鼠标 / 无焦点；窗口在屏幕外也能跑 |
| 看客户端内部状态 | `node cdp-bridge.js state` | 登录态 / 当前目录 / 下载任务计数 |
| 列当前目录文件 | `node cdp-bridge.js files --filter <关键字>` | 读 Redux state，只读 |
| 看页面 target | `node cdp-ops.js list-targets` | 客户端需带 `--remote-debugging-port=9222` 启动 |
| 读分享窗 | `node cdp-ops.js share-info` | 只显示**当前目录**的条目 |
| 进入分享里的文件夹 | `node cdp-ops.js share-enter --name <文件夹名>` | 逐层进 |
| 勾选文件 | `node cdp-ops.js share-select --name .pdf --only` | `--only` 会取消其它勾选 |
| 保存到网盘 | `node cdp-ops.js share-save` | 成功判据是转存列表出现条目，不是窗口关闭 |
| 核验已转存 | `node cdp-ops.js main-open-saveas && node cdp-ops.js main-refresh && node cdp-ops.js main-list --filter <关键字>` | 必须刷新后再看 |
| 让页面真正置顶 | `cmd\quarkctl.cmd focus` + `node cdp-ops.js bring-front [--page share-link-window]` | 输入前必做 |
| 查看焦点状态 | `node cdp-ops.js window-state` | `hasFocus=false` 时输入会被吞 |
| 检查桌面是否黑屏 | `cmd\quarkctl.cmd desktop` | 黑屏时任何点击都是空转 |
| 截图（临时） | `cmd\quarkctl.cmd shot --out <临时路径>\x.png` | 不作交付物，用后删 |

## 子命令（quarkctl.py，19 个）

| 子命令 | 作用 |
|---|---|
| `status` | 客户端 pid / 窗口几何、前台窗口、保存对话框、`download.db`、下载目录 |
| `windows` | 顶层窗口列表；盖住客户端的标 `COVER` |
| `close --cls X [--title Y]` | `PostMessage(WM_CLOSE)` 关窗，不抢焦点 |
| `shot --out a.png` | 截会话桌面（GDI，纯 ctypes，无第三方依赖） |
| `pref --dir <路径>` / `pref --disable` | 写 `preference.json` 的 `downloadPosition`；首写留 `.quarkctl.bak` |
| `row --index N` | 选中第 N 行（点复选框） |
| `click --x X --y Y [--hover] [--mode mouse\|message\|both]` | 客户端坐标系点 / 悬停，报告命中的子窗口与是否弹出保存对话框 |
| `download [--mode ...] [--hard]` | 点工具栏「下载」，报告 `picker` / `nothing` / 任务表变化 |
| `keys --tabs N --key enter\|space\|down\|none [--shot-each P]` | 键盘策略：按 N 次 Tab 再按键，逐次截图 |
| `probe-keys` | 在选中行上逐个试候选快捷键，逐个截图并判定是否有反应 |
| `picker [--dir <路径>] [--enter]` | 检查保存对话框并转储子控件；`--dir` 用剪贴板粘贴路径 + 回车确认 |
| `desktop` | 用亮度采样判断会话桌面是否在渲染（黑屏守卫） |
| `clickwin --window/--hwnd --x --y` | 在指定子窗口的客户区点击（`--hwnd` 优先，避免 ANSI 控制台吃掉中文标题） |
| `wheel --clicks N [--x X --y Y]` | 在客户端内滚动（负数向下） |
| `restart [--debug-port 9222] [--url ...]` | 重启客户端，可带调试端口与 URL；用 `taskkill` |
| `cdp [--port 9222]` | 探测 Chromium DevTools 端点 |
| `focus [--hwnd/--title]` | 置顶窗口并验证真的拿到前台 |
| `move [--hwnd/--cls/--title] [--x --y]` | 移动窗口（把抢焦点的窗口挪到屏幕外） |
| `verify` | 下载目录内容 + 客户端任务表快照 |

## 辅助脚本

| 脚本 | 作用 |
|---|---|
| `cdp-ops.js` | 高层操作：`list-targets` / `share-*` / `main-*` / `window-state` / `main-filter` / `bring-front` |
| `cdp-drive.js` | 低层 CDP：`list` / `frames` / `dom` / `text` / `click` / `eval` |
| `cdp-ax-click.js` | 按无障碍名（AX name）定位并派发真实鼠标事件，`click <name> [dbl]` |
| `cdp-eval-file.js` | 把 JS 文件注入页面执行（避免 shell 转义吃掉 `\s` 之类） |
| `cdp-search-share.js` | 在分享窗搜索框输入并转储结果（`cmd\e2e-share-pdf.cmd` 依赖） |
| `cdp-bridge.js` | **无鼠标 / 无焦点接管**：读 store、跑 model action、调 IPC、直调 React handler |

## Node-only 最小路径（不需要 Python）

只用 `cdp-bridge.js` 就能完成日常闭环，不需要 Python / ctypes：

```bash
node cdp-bridge.js launch        # 启动 + --remote-debugging-port=9222（WMI 独立进程）
node cdp-bridge.js doctor        # 自检：页面 / 登录 / 通知开关 / 版本
node cdp-bridge.js state         # 登录态 / 当前目录 / 任务计数
node cdp-bridge.js download --name 大文件.mp4 --save-path D:\tmp\dl --async
node cdp-bridge.js wait --job <jobId> --timeout 3600
node cdp-bridge.js notify-enable # 首次：打开 Quark 自己的通知
```

需要原生窗口 / 坐标点击 / GDI 截图 / 强置顶时才用 `quarkctl.py`（Python + ctypes）；两侧互不依赖。

## 无鼠标接管（cdp-bridge.js，2026-10-19）

渲染层是普通 Electron/Chromium 页面，暴露了 `window.store`（Redux）与 `window.quantum.ipc`。`cdp-bridge.js` 直接调它们，**不发输入事件、不需要前台窗口**：

| 命令 | 作用 | 例 |
|---|---|---|
| `state` | 登录态 / 当前目录 / 任务计数 | `node cdp-bridge.js state` |
| `files` | 当前目录条目（fid / name / size） | `node cdp-bridge.js files --filter pdf` |
| `download` | 建下载任务并轮询落盘；`--async` 立即返回 `jobId` | `node cdp-bridge.js download --name "指南.pdf" --save-path D:\tmp\dl --wait 60` |
| `wait` | 后台等 Quark 完成信号（任务状态 + 通知窗），不阻塞 agent | `node cdp-bridge.js wait --job <jobId> --timeout 3600` |
| `jobs` | 列出异步任务 | `node cdp-bridge.js jobs` |
| `launch` | 启动客户端 + CDP（WMI 独立进程；已在跑则复用，`--force` 重启） | `node cdp-bridge.js launch [--force] [--url <share>]` |
| `prefs` | 查看通知 / 下载偏好 | `node cdp-bridge.js prefs` |
| `notify-enable` | 打开 Quark 自己的通知权限（默认 false） | `node cdp-bridge.js notify-enable` |
| `dispatch` | 通用 model action | `node cdp-bridge.js dispatch --model downloadTask --action createNormalTasks --args '[...]'` |
| `call` | 通用 IPC 调用（带超时） | `node cdp-bridge.js call --method clouddrive.getRecentFiles --timeout-ms 3000` |
| `react-click` | 直调元素的 React onClick / onMouseDown | `node cdp-bridge.js react-click --text 文件` |
| `eval` | 任意页面内 JS | `node cdp-bridge.js eval --expr 'JSON.stringify(Object.keys(window.store.getState()))'` |

全局参数：`--page <url/title 子串>`（默认 `index.html`）、`CDP_HOST` / `CDP_PORT`。

`wait` 的 `notification` 字段（Quark 自己的通知窗）：`{ targetId, url, title, text, via }`。实测 `title="通知"`，`text` 形如 `网盘文件下载 / 夸克网盘使用指南.jpg / 1023.6KB 下载完成 / 查看任务列表打开本地目录`；窗口只显示几秒，`wait` 会在任务 `FINISH` 后留最多 9 秒抓它，并通过该通知页自己的 CDP 连接读取正文。

内部链路（排查用）：`download` → `store.dispatch.downloadTask.create({savePath, infos, source})` → `createNormalTasks` → `downloadManager.shipTask({fid, name, dirFid, size, path, nodeType})`。

实测判据：文件按预期字节数落盘即成功（2026-10-19：PDF 1,028,784 B、JPG 1,048,183 B），与窗口是否可见、是否有焦点无关。

**异步模式（推荐给大文件）**：

```bash
node cdp-bridge.js download --name 大文件.mp4 --save-path D:\tmp\dl --async   # 立即返回 jobId
node cdp-bridge.js wait --job <jobId> --timeout 3600                          # 放到后台跑
```

`download --async` 把任务写进 `tmp/quark-jobs/<jobId>.json`；`wait` 进程每 1 秒读一次 CDP（本地 IPC，不消耗 agent token），完成条件：Quark 任务进入 `completeTasks` 且 `status=FINISH`。完成前会给 Quark 自己的通知窗留 6 秒抓取窗口，结果里带 `notification`（含通知文本，取不到则为 null）。`wait` 结束时写回 job 文件并打印 JSON，因此可以当 agent 的后台任务用——退出即提醒。

## 便携 / 任意 agent（2026-10-19）

整个目录可单独拷到另一台 Windows 机器（同一份夸克客户端），无需 npm/pip：

1. Node ≥ 22（`cdp-bridge.js` / `cdp-ops.js`）；原生层 `quarkctl.py` 另需 Python 3。
2. 客户端已登录，并以 `--remote-debugging-port=9222` 启动。
3. `node cdp-bridge.js doctor` → `ok:true`、页面数、登录态、通知开关、客户端版本。

配置全部走环境变量（不写死路径）：

| 变量 | 作用 | 兼容旧名 |
|---|---|---|
| `QUARK_CLIENT_EXE` | 客户端 exe | `CYBERBOSS_QUARK_EXE` |
| `QUARK_PYTHON` | 跑 `quarkctl.py` 的 Python | `CYBERBOSS_PYTHON` |
| `QUARK_JOB_DIR` | 异步任务目录（默认 `<工具>/tmp/quark-jobs`） | — |
| `CDP_HOST` / `CDP_PORT` | CDP 端点 | — |

任意 agent 的异步接法（不依赖 DSH）：

- 有后台任务能力（Codex / Claude / DSH 等）：`download --async` 拿 jobId → 用该 agent 的后台命令跑 `wait --job <id>` → 进程退出即完成提醒 / 结果在 job 文件。
- 只有普通 shell：`download --async --detach-wait`（Windows WMI 起独立进程，避开 agent 进程树回收）→ 之后读 `tmp/quark-jobs/<jobId>.json`。
- 完成判据不依赖 harness：`wait` 退出码 0=成功 / 1=失败 / 2=超时，stdout 与 job 文件各一份 JSON。

## 端到端配方（分享链接 → 转存 → 下载）

```
1) 重启客户端（带调试端口与分享 URL），等约 22 秒：
   taskkill /im quark_cloud_drive.exe /f
   start "" "%CYBERBOSS_QUARK_EXE%" --remote-debugging-port=9222 "<share-url>"
2) 置顶：cmd\quarkctl.cmd focus
        node cdp-ops.js bring-front
        node cdp-ops.js bring-front --page share-link-window
3) node cdp-ops.js share-info                    # 当前目录条目
   node cdp-ops.js share-enter --name <文件夹>    # 若是文件夹，逐层进
4) node cdp-ops.js share-select --name .pdf --only
5) node cdp-ops.js share-save
6) node cdp-ops.js main-open-saveas && node cdp-ops.js main-refresh
   node cdp-ops.js main-list --filter <关键字>
   cmd\quarkctl.cmd verify                       # 本地任务表 + 下载目录
7) 下载（无鼠标）：node cdp-bridge.js download --name <关键字> --save-path <目录> --wait 60
   （旧路径 picker / verify 保留作兜底，不再需要人工点动作栏）
```

一键脚本：`cmd\quark-share-save.cmd <share-url> [name-filter] [--enter <folder>] [--only]`；`cmd\e2e-share-pdf.cmd [share-url] [.pdf]`（后者依赖 `cdp-search-share.js`）。

## 容易踩的点

1. **运行会话的前提变了**：2026-09-18 客户端在 RDPWrap 隔离会话（session 4，用户 `cwinprobe`）；该栈 2026-10-01 已退场（2026-10-19 复核：账号禁用、任务全 Disabled、RDPWrap 注册已撤）。**用前先重验**客户端从哪个会话启动、CDP 是否可用；旧文档里"从 session 1 跑 `status` 报 `client_pid=None`"只在两会话并存时成立。
2. **有些会话里的 `python` 是 Microsoft Store 占位符**（2026-09-18 实测）：必须用真实解释器，`cmd\quarkctl.cmd` 已按 `QUARK_PYTHON` → `CYBERBOSS_PYTHON` → miniconda → PATH 解析。
3. **杀客户端只能用 `taskkill /im quark_cloud_drive.exe /f`**；从别的会话 `Stop-Process` 会静默失败（Access denied）。
4. **输入前必须置顶两层**：OS 层 `quarkctl.py focus`、渲染层 `cdp-ops.js bring-front`。WeChat 常占前台，`hasFocus=false` 时搜索 / 输入会被吃掉。
5. **遮挡会让点击"没反应"**：`windows` 里标 `COVER` 的窗口（如 WeFlow 全屏窗口）会吃掉落点；先把抢焦点的窗口 `move` 到屏幕外，不要关闭。
6. **RDP 客户端最小化会让桌面黑屏**：`desktop` 自检失败时任何点击都是空转；截图全黑、区域哈希三次相同可佐证。
7. **保存成功后分享窗不一定关闭**：必须切到 `转存的内容` 并刷新，再按条目核验。
8. **不要在隔离会话里 spawn 控制台子进程**（`tasklist` / `schtasks` / `cmd`）：worker 会 300 秒超时且用户桌面会弹终端；进程外用 `taskkill`，进程内用窗口枚举。
9. **`click` / `clickwin` 是客户区坐标**：别拿屏幕坐标或截图缩放后的像素直接点。
10. **REA CLI 的 `list-browser-targets` 只收 HTTP(S)**：Quark 页面是 `uccd://` 自定义 scheme，会被全部排除（`unsupported_url`）；枚举页面用 `cdp-ops.js list-targets` 或原始 CDP `/json`。
11. **部分 IPC 方法会一直不返回**（转发到其他窗口、目标窗口没起）：`call` 与 `dispatch` 都带超时，超时不要重试同一方法；换 `dispatch` 走 store 内部链路更可靠。
12. **`download` 只处理当前目录**：先 `files` 确认目标在 `allFiles.list` 里；跨目录要先在页面里导航（或用 `cdp-ops.js share-enter` / 主页面切目录），`savePath` 必须可写。
13. **Quark 自己的完成通知默认是关的**：`permissionSwitch.notificationEnable=false` 时不会弹通知窗；先 `notify-enable`。通知窗可能只显示几秒，`wait` 会抓它的标题/文本；抓不到时仍会按任务状态收尾（`notification=null`）。
14. **长任务不要在前台 `download` 等**：用 `--async` + 后台 `wait`；前台等待会占住当前 agent 回合。

## 截图索引（不落库）

本工具不把截图入库：调试截图由 `shot` / `--shot` / `--shot-each` 写到系统临时目录，看完即删。成功基线截图已沉淀为 `README.md` 中的文字记录。
