# Agent Note: quark-cli 文件夹浏览（转存的内容 / 子文件夹 / tree / find）

Status: implemented

## Problem

`cdp-bridge.js` 的 `files` / `download` 只看当前页面路由对应的列表，而实际有两个列表模型：

- 转存的内容根：`window.store.saveFiles.saveasList`，路由 `#/list/saveas`；
- 进入文件夹后：`window.store.allFiles.list`，路由 `#/list/all/<fid>`。

因此 agent 只能看到"当前一层"，不能：
1. 明确回到「转存的内容」根；
2. 按名字进入子文件夹；
3. 一次看清某文件夹下的子文件夹与内容（递归）。

用户实测需求："检查 `15.MIniMAX-H3视频生成`（优先在转存的内容中）文件夹下的子文件夹和内容"。

## Decision

新增 `src/cdp-nav.js`（Node-only，零依赖），用 **hash 路由导航** + 导航状态文件实现跨命令的文件夹浏览：

1. `pwd` / `ls [--filter]` / `cd --name|--fid|--root` / `back` / `tree [--depth] [--max-dirs]` / `find --name [--depth]`。
2. 根用 `#/list/saveas`（`saveFiles.saveasList`），文件夹用 `#/list/all/<fid>`（`allFiles.list`，fid-only 可用，不需要构造带名字的编码路由）。
3. 导航状态写 `<工具>/tmp/quark-nav.json`（stack: name/fid/hash），所以每条命令独立执行也知道当前路径。
4. `cdp-bridge.js` 的 `files` / `download` 改为按当前路由自动选列表：saveas 路由读 `saveFiles.saveasList`，否则读 `allFiles.list`；下载时主列表找不到会在另一列表兜底（实测可从转存根直接下载）。
5. `tree` / `find` 用 BFS：每个目录切到 `#/list/all/<fid>` 读列表，结束后切回起点；限制 depth / max-dirs / node 数，避免一次扫爆。

## Verification

2026-10-20 实测（客户端运行中）：

- `cd --root`：转存的内容根 20 项（含 `15.MIniMAX-H3视频生成`，fid `81e461c9…`）；
- `cd --name 15.MIniMAX`：进入后 12 个子文件夹（custom_nodes / diffusion_models / loras / text_encoders / vae …）；
- `ls` / `pwd`：路径栈与当前层正确，空 skeleton 行已过滤；
- `tree --depth 2 --max-dirs 4`：返回子文件夹与内容；`diffusion_models` 下有 15.5 GB / 20.9 GB / 34.0 GB 的 .gguf / .safetensors；
- `find --name MiniMax --depth 1`：返回多条匹配（文件名 + path + size）；
- `download --name "InfiniteTalk数字人-基础.json"`（转存根）：36,501 字节落盘，验证 `files/download` 的 saveas 分支；
- `node --check`、`npm run verify-notes` 通过；全目录静态扫描无绝对路径。

## Alternatives considered

- **只用 `saveFiles.loadSaveAs({fid})` 调 store action**：最强理由是无需改路由、纯数据操作。否决原因：实测在文件夹上下文调 `fid:"0"` 不会恢复根列表（更新条件依赖当前路径 fid），而且 store 里只有一个 `saveasList` 槽位，导航语义不清；hash 路由能让页面自己加载正确的模型。
- **点击 DOM 行 / React handler 导航**：最强理由是跟用户操作完全一致。否决原因：行元素与标签元素文案重叠，`react-click` 容易命中错误元素（实测点到了 TagWrap 标签）；而且目录层级多时 DOM 依赖更脆。
- **构造带名字的完整路由段（`<fid>-<encodeFileName(name)>`）**：最强理由是 URL 与 UI 完全一致、面包屑正常。否决原因：需要复刻私有编码（`-`→`*101` 等）；实测 fid-only 路由 `#/list/all/<fid>` 已能加载文件夹，没必要拼名字。
- **直接调后台 API 拉目录树**：最强理由是快、不依赖 UI 状态。否决原因：要自己处理 cookie / 签名 / 分页，成本高且与现有 CDP 方案重复；本次目标是本机自动化。

## Consequences

- **收益**：agent 能按名字在「转存的内容」里导航、递归看子文件夹与内容、按名字递归查找；状态文件让命令之间无状态化；`tree/find` 有上限，不会失控。
- **代价**：导航会真实改变客户端页面路由（可见 UI 跳转）；`tree/find` 每个目录一次路由切换，深/宽目录较慢（受 depth / max-dirs 限制）；不能并发跑多个 nav 命令（会争同一页面）。
- **未覆盖**：分页（根 20 项 / 文件夹 50 项一页）没有自动翻页；上传 / 分享 / 批量 / 删除仍未接；回收站 / 隐私空间没有专门导航。全盘搜索见 `2026-10-20-quark-cli-search.md`。
