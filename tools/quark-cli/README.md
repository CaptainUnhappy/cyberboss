# quark-cli — 夸克网盘客户端命令行驱动（Node-only）

> **文档入口**：规则和目录地图见 [`AGENTS.md`](AGENTS.md)；事实 / 操作 / 状态 / 历史见 [`docs/`](docs/)。

夸克桌面客户端没有 CLI、没有本地 HTTP API、也没有可用的 URL 协议；本工具用 **CDP** 接管它的 Chromium 页面，并通过页面暴露的 `window.store`（Redux）与 `window.quantum.ipc` 直接调用内部接口——**不模拟鼠标、不抢焦点**。

**运行时：Node.js ≥ 22，零 npm 依赖。** 不需要 Python，也没有 ctypes。原生层 `quarkctl.py`（Python + Win32/ctypes）已于 2026-10-19 删除；历史见 [`docs/history.md`](docs/history.md) 与 git。

## 快速开始

```bash
node src/cdp-bridge.js launch            # 启动客户端 + --remote-debugging-port=9222（WMI 独立进程；已在跑则复用）
node src/cdp-bridge.js doctor            # 自检：页面数 / 登录态 / 通知开关 / 客户端版本 / job 目录
node src/cdp-bridge.js state             # 登录态 / 当前目录 / 下载任务计数
node src/cdp-bridge.js files --filter pdf  # 当前页面目录条目（fid / name / size）
node src/cdp-nav.js cd --root             # 回「转存的内容」根
node src/cdp-nav.js ls --filter 关键字    # 列根目录 / 当前文件夹
node src/cdp-nav.js cd --name 关键字      # 进入子文件夹
node src/cdp-nav.js tree --depth 2        # 递归看子文件夹与内容
node src/cdp-bridge.js search --name 关键字 # 全盘搜索（返回 dir/doc/other/package 分组）
node src/cdp-bridge.js download --name 大文件.mp4 --async     # 默认存到 <工具>/downloads
node src/cdp-bridge.js wait --job <jobId> --timeout 3600
node src/cdp-bridge.js notify-enable     # 首次：打开 Quark 自己的下载完成通知（默认关）
```

## 命令

### src/cdp-bridge.js（推荐入口）

| 命令 | 作用 |
|---|---|
| `targets` / `state` / `files` | 页面列表、登录态 / 目录 / 任务计数、当前目录条目 |
| `search --name <keyword> [--type dir\|doc\|other\|package] [--saveas] [--limit]` | 全盘搜索（Quark 搜索接口），返回分组 + 条目；`--saveas` 只看转存来源 |
| `launch [--url <share>] [--force]` | 启动客户端并等 CDP；`--force` 重启 |
| `doctor` | 换机自检：Node / CDP / 页面 / 登录 / 通知开关 / 版本 |
| `download --fid/--name [--save-path <目录>] [--async] [--detach-wait]` | 建下载任务；默认存 `<工具>/downloads`；异步模式立即返回 jobId |
| `wait --job <id> [--timeout] [--out <file>]` | 等任务完成 + 抓 Quark 通知窗；退出码 0/1/2 |
| `jobs` | 列出异步任务 |
| `prefs` / `notify-enable` | 查看通知偏好 / 打开 Quark 通知权限 |
| `dispatch --model <m> --action <a> [--args]` | 通用 Redux model action（带超时） |
| `call --method <ipc> [--args]` | 通用 IPC 调用（带超时） |
| `react-click --text <label> [--event]` | 直调元素的 React handler（不发输入事件） |
| `eval --expr/--file` | 任意页面内 JS |

### src/cdp-nav.js（文件夹浏览：转存的内容 / 子文件夹）

| 命令 | 作用 |
|---|---|
| `pwd` | 当前路径（转存的内容 / 子文件夹栈） |
| `ls [--filter] [--limit]` | 当前层的文件 / 文件夹 |
| `cd --name <substr> \| --fid <fid> \| --root` | 进子文件夹 / 按 fid 跳 / 回根 |
| `back` | 返回上一层 |
| `tree [--depth 2] [--max-dirs 8] [--limit 300]` | 递归展开子文件夹与内容 |
| `find --name <substr> [--depth 3]` | 在当前范围内递归找名字 |

浏览器导航状态存在 `tmp/quark-nav.json`，所以每条命令之间知道自己在哪。

### src/cdp-ops.js（页面级 CDP 操作）

`list-targets` / `share-info` / `share-enter` / `share-select` / `share-save` / `main-open-saveas` / `main-list` / `main-refresh` / `main-select` / `main-select-item` / `main-click-control` / `main-click-button` / `main-filter` / `window-state` / `bring-front`。

### 辅助脚本

`src/cdp-drive.js`（低层 CDP：`list/frames/dom/text/click/eval`）、`src/cdp-ax-click.js`（按无障碍名点击）、`src/cdp-eval-file.js`（注入 JS 文件）、`src/cdp-search-share.js`（分享页搜索）。

> 下载默认落在 **`<工具>/downloads/`**，不需要也不建议让 agent 自己挑系统目录；要换位置显式传 `--save-path`，或设 `QUARK_DOWNLOAD_DIR`。

## 检查一个文件夹（示例：15.MIniMAX-H3视频生成）

```bash
node src/cdp-nav.js cd --root                       # 到「转存的内容」根
node src/cdp-nav.js ls --filter 15.MIniMAX          # 找到目标文件夹（fid + name）
node src/cdp-nav.js cd --name 15.MIniMAX            # 进入；输出 12 个子文件夹
node src/cdp-nav.js tree --depth 2 --max-dirs 4     # 看两层：子文件夹 + 里面的文件/大小
node src/cdp-nav.js find --name MiniMax --depth 3   # 递归找名字
node src/cdp-nav.js pwd / back                      # 看当前路径 / 返回上一层
```

实测（2026-10-20）：目标文件夹下 12 个子文件夹（`custom_nodes` / `diffusion_models` / `loras` / `text_encoders` 等）；`tree` 能列出 `diffusion_models` 里的 `.gguf` / `.safetensors` 及字节数；`find MiniMax` 返回多条文件名、路径与大小。

## 搜索（全盘，不用逐层进文件夹）

```bash
node src/cdp-bridge.js search --name MiniMax --limit 10
node src/cdp-bridge.js search --name InfiniteTalk --type doc
node src/cdp-bridge.js search --name MiniMax --saveas        # 只看转存来源
```

实测（2026-10-20）：`MiniMax` 命中 40 项，按 `dir`(2) / `doc`(12) / `other`(24) / `package`(2) 分组；找到目标文件夹 fid 后可直接 `download --fid <fid>`（搜到的文件也能直接下载，实测 42,198 字节落盘）。搜索会临时切到搜索页路由，读完自动切回。

## 异步下载 + 后台提醒（推荐大文件）

建任务和等完成拆开，agent 在下载期间可以继续做别的事：

```bash
node src/cdp-bridge.js download --name 大文件.mp4 --async     # 默认存到 <工具>/downloads
# 用当前 agent 自己的后台任务能力跑：
node src/cdp-bridge.js wait --job <jobId> --timeout 3600
# 或只有普通 shell：
node src/cdp-bridge.js download --name 大文件.mp4 --async --detach-wait
```

- job 文件：`tmp/quark-jobs/<jobId>.json`，含 `state` / `file.bytes` / `download.status` / `notification`（Quark 通知窗文本）
- 完成信号与 agent 无关：`wait` 退出码 0=成功 / 1=失败 / 2=超时，stdout 与 job 文件各一份 JSON
- Quark 的通知需要两个开关：`permissionSwitch.notificationEnable`（实测默认 false）与 `notificationSwitch.downloadEnable`（默认 true）；先 `notify-enable`
- 实测：mp4 47,654,277 B，后台 `wait` 66.8 秒退出并提醒；JPG 1,048,183 B，5.3 秒；通知正文含文件名与 `下载完成`

## 分享链接 → 转存（Node-only）

```bash
node src/cdp-bridge.js launch --force --url "<share-url>"
node src/cdp-ops.js share-info                    # 当前目录条目
node src/cdp-ops.js share-enter --name <文件夹>    # 逐层进入
node src/cdp-ops.js share-select --name .pdf --only
node src/cdp-ops.js share-save
node src/cdp-ops.js main-open-saveas && node src/cdp-ops.js main-refresh
node src/cdp-ops.js main-list --filter <关键字>     # 成功判据：转存列表出现条目
```

一键：`cmd\quark-share-save.cmd <share-url> [name-filter] [--enter <folder>] [--only]`；`cmd\e2e-share-pdf.cmd [share-url] [.pdf]`。

## 便携 / 任意 agent / 另一台电脑

- 复制整个 `quark-cli/` 目录即可；零 npm/pip 依赖，Node ≥ 22。**代码里没有绝对路径**：job / 下载目录都相对工具目录，客户端 exe 自动发现（`QUARK_CLIENT_EXE` → 运行进程 → App Paths → 常见目录）。
- 客户端需同一版本并已登录（本机验证 `6.6.7.727`）；`node src/cdp-bridge.js launch` 自动发现客户端并带调试端口启动；发现失败时用 `--exe` 或 `QUARK_CLIENT_EXE`。
- 配置（环境变量，都有默认值）：`QUARK_CLIENT_EXE`（客户端 exe，缺省自动发现）、`QUARK_DOWNLOAD_DIR`（默认 `<工具>/downloads`）、`QUARK_JOB_DIR`（默认 `<工具>/tmp/quark-jobs`）、`CDP_HOST` / `CDP_PORT`（默认 `127.0.0.1:9222`）。
- 换机先跑 `node src/cdp-bridge.js doctor`；缺什么它会直接报。

## 注意 / 踩坑

1. Quark 页面是 `uccd://` 自定义 scheme：REA 等只收 HTTP(S) 的工具看不到它们，用 `src/cdp-bridge.js targets` 或 `src/cdp-ops.js list-targets`。
2. 会输入/搜索的 CDP 操作前先 `src/cdp-ops.js bring-front`；页面 `hasFocus=false` 时输入会被吞。
3. `wait` 按 `taskId` 精确匹配，不能只按 fid/name——同名历史任务会造成误判（已踩过）。
4. 通知窗只显示几秒；`wait` 抓不到时仍按任务状态收尾（`notification=null`）。
5. `--detach-wait` 用 Windows WMI 起独立进程，避开 agent 对子进程树的回收；非 Windows 不适用（工具本身也只在 Windows 跑）。

## 相关笔记（仅 cyberboss monorepo 内有效；单独分发时忽略）

- `../../.agents/notes/implemented/feature/2026-10-19-quark-cdp-bridge-takeover.md` — 无鼠标接管 / 异步下载
- `../../.agents/notes/implemented/feature/2026-10-20-quark-cli-folder-navigation.md` — 转存的内容 / 子文件夹浏览
- `../../.agents/notes/implemented/feature/2026-10-20-quark-cli-search.md` — 全盘搜索
- `../../.agents/notes/implemented/simplification/2026-10-19-quark-cli-drop-python-native-layer.md` — 删除 Python/ctypes 原生层
- `../../.agents/notes/implemented/testing/2026-09-18-quark-share-download-in-isolated-session.md` — 分享链接历史验证

