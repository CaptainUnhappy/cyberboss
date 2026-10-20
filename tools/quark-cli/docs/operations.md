# 操作

只放**怎么做**：命令、固定流程。领域规则在 AGENTS.md，事实在 spec.md，两边不重复。

## 常用操作（Node-only）

| 操作 | 做法 | 注意 |
|---|---|---|
| 启动 / 重启客户端 | `node src/cdp-bridge.js launch [--url <share>] [--force] [--exe <path>]` | 自动发现客户端 exe；WMI 起独立进程；已在跑则复用 |
| 换机自检 | `node src/cdp-bridge.js doctor` | 页面数 / 登录态 / 通知开关 / 版本 / job 目录 |
| 看客户端内部状态 | `node src/cdp-bridge.js state` | 登录态 / 当前目录 / 任务计数 |
| 列当前目录 | `node src/cdp-bridge.js files --filter <关键字>` | 读 Redux state，只读 |
| 下载（前台等） | `node src/cdp-bridge.js download --name <关键字> [--save-path <目录>] --wait 60` | 默认存 `<工具>/downloads`；小文件用 |
| 下载（异步） | `node src/cdp-bridge.js download --name <关键字> [--save-path <目录>] --async` | 立即返回 jobId；默认同上 |
| 等完成 + 提醒 | `node src/cdp-bridge.js wait --job <jobId> --timeout 3600` | 放后台跑；退出码 0/1/2 |
| 列异步任务 | `node src/cdp-bridge.js jobs` | 读 `tmp/quark-jobs/` |
| 开 Quark 通知 | `node src/cdp-bridge.js notify-enable` | 默认权限是关的，首次需开 |
| 查通知 / 下载偏好 | `node src/cdp-bridge.js prefs` | — |
| 看页面 target | `node src/cdp-ops.js list-targets` | 客户端需带调试端口 |
| 页面置顶 | `node src/cdp-ops.js bring-front [--page share-link-window]` | 输入 / 搜索前必做 |

## src/cdp-bridge.js 命令

| 命令 | 作用 |
|---|---|
| `targets` / `state` / `files` | 页面、登录态 / 目录 / 任务计数、当前目录条目 |
| `launch` / `restart` | 启动客户端 + CDP；`--force` 重启 |
| `doctor` | Node / CDP / 页面 / 登录 / 通知 / 版本 / job 目录 |
| `download` | 建下载任务；`--async` 立即返回 jobId；`--detach-wait` 自动起独立 wait |
| `wait` | 等任务完成 + 抓 Quark 通知窗；`--out <file>` 另写结果 |
| `jobs` / `prefs` / `notify-enable` | 任务、偏好、通知权限 |
| `dispatch` / `call` / `react-click` / `eval` | 通用 Redux action / IPC / React handler / 页面 JS |

## src/cdp-bridge.js search（全盘搜索）

| 命令 | 作用 |
|---|---|
| `search --name <keyword> [--limit N]` | 全盘搜索；输出 total + 分组（dir/doc/other/package）+ 条目（fid/name/size/source） |
| `search --name <keyword> --type dir\|doc\|other\|package` | 只看某一类结果 |
| `search --name <keyword> --saveas` | 只看转存来源（`save_share`） |

```bash
node src/cdp-bridge.js search --name MiniMax --limit 10
node src/cdp-bridge.js search --name InfiniteTalk --type doc
node src/cdp-bridge.js search --name MiniMax --saveas
node src/cdp-bridge.js download --fid <搜到的 fid>   # 搜索结果可直接下载
```

实测：`MiniMax` 40 项（dir 2 / doc 12 / other 24 / package 2）；搜索会临时切到 `#/list/search`，读完自动切回原路由。

## src/cdp-nav.js（文件夹浏览：转存的内容 / 子文件夹）

| 命令 | 作用 |
|---|---|
| `pwd` | 当前路径 + 模式（saveas 根 / folder） |
| `ls [--filter <substr>] [--limit N]` | 当前层的文件 / 文件夹（fid / name / size） |
| `cd --name <substr> \| --fid <fid> \| --root` | 进子文件夹 / 按 fid 跳 / 回「转存的内容」根 |
| `back` | 返回上一层 |
| `tree [--depth 2] [--max-dirs 8] [--limit 300]` | 递归列出子文件夹与内容（扁平 path 数组） |
| `find --name <substr> [--depth 3]` | 递归按名字查找，返回 path / size |

导航状态存 `tmp/quark-nav.json`，每条命令独立执行也知道当前路径。

示例（2026-10-20 实测）：

```bash
node src/cdp-nav.js cd --root                     # 转存的内容根（20 项）
node src/cdp-nav.js ls --filter 15.MIniMAX        # 找到目标文件夹
node src/cdp-nav.js cd --name 15.MIniMAX          # 进入（12 个子文件夹）
node src/cdp-nav.js tree --depth 2 --max-dirs 4   # 子文件夹 + 内容
node src/cdp-nav.js find --name MiniMax --depth 3 # 递归找
node src/cdp-nav.js back / pwd
```

注意：树 / 查找会临时切换页面路由（`#/list/all/<fid>`），结束后自动回到起点；不要并发跑多个 nav 命令。

## src/cdp-ops.js（页面操作）

`list-targets` / `share-info` / `share-enter` / `share-select` / `share-save` / `main-open-saveas` / `main-list` / `main-refresh` / `main-select` / `main-select-item` / `main-click-control` / `main-click-button` / `main-filter` / `window-state` / `bring-front`。

## 辅助脚本

| 脚本 | 作用 |
|---|---|
| `src/cdp-drive.js` | 低层 CDP：`list/frames/dom/text/click/eval` |
| `src/cdp-ax-click.js` | 按无障碍名定位并派发真实鼠标事件，`click <name> [dbl]` |
| `src/cdp-eval-file.js` | 把 JS 文件注入页面执行 |
| `src/cdp-search-share.js` | 分享窗搜索框输入并转储结果 |

## 异步下载（推荐大文件）

```bash
node src/cdp-bridge.js download --name 大文件.mp4 --async     # 立即返回 jobId；默认 <工具>/downloads
node src/cdp-bridge.js wait --job <jobId> --timeout 3600                          # 放后台跑
```

- job 文件：`tmp/quark-jobs/<jobId>.json`（`state` / `file` / `download` / `notification` / `waitedMs`）。
- 完成判据：任务 `status=FINISH` + 文件字节数匹配；通知窗只作为可读证据。
- 后台方式二选一：当前 agent 的后台任务能力跑 `wait`；或 `--detach-wait`（WMI 独立进程）。
- 落点：默认 `<工具>/downloads`，`--save-path` 或 `QUARK_DOWNLOAD_DIR` 可改；不要把 agent 的临时下载撒到仓库根 / 用户目录。

## 分享链接 → 转存（Node-only）

```
1) node src/cdp-bridge.js launch --force --url "<share-url>"
2) node src/cdp-ops.js share-info
3) node src/cdp-ops.js share-enter --name <文件夹>      # 若是文件夹，逐层进
4) node src/cdp-ops.js share-select --name .pdf --only
5) node src/cdp-ops.js share-save
6) node src/cdp-ops.js main-open-saveas && node src/cdp-ops.js main-refresh
7) node src/cdp-ops.js main-list --filter <关键字>       # 成功判据：转存列表出现条目
```

一键：`cmd\quark-share-save.cmd <share-url> [name-filter] [--enter <folder>] [--only]`；`cmd\e2e-share-pdf.cmd [share-url] [.pdf]`。

## 容易踩的点

1. **Quark 页面是 `uccd://` 自定义 scheme**：REA 等只收 HTTP(S) 的工具看不到它们；用 `src/cdp-bridge.js targets` / `src/cdp-ops.js list-targets`。
2. **会输入的操作用前先 `bring-front`**：`window-state` 显示 `hasFocus=false` 时搜索 / 键盘输入会被吞。
3. **`wait` 按 `taskId` 精确匹配**：只按 fid/name 会被同名历史任务骗过（已踩过）。
4. **通知默认关**：`permissionSwitch.notificationEnable=false` 时 Quark 不弹通知窗；先 `notify-enable`。通知窗只显示几秒，抓不到时 `notification=null`。
5. **`--detach-wait` 依赖 Windows WMI**：用来避开 agent 对子进程树的回收；普通 shell / 自带后台任务的 agent 可直接跑 `wait`。
6. **job / 日志放 `tmp/quark-jobs/`**：运行时可删；别提交。
7. **没有原生窗口 / 鼠标能力了**：`quarkctl.py` 已于 2026-10-19 删除；需要截图 / 坐标点击时不要再回去找它，改用 CDP。

## 截图索引（不落库）

本工具不把截图入库；需要页面截图时用 CDP (`Page.captureScreenshot`)，调试图写到系统临时目录，用完删。

