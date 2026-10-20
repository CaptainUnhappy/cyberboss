# Agent Note: quark-cli 全盘搜索（search）

Status: implemented

## Problem

`cdp-nav.js` 已经能逐层浏览 / `find` 当前子树，但没有"不动目录、直接按关键词全盘搜"的能力。用户明确问："有单独的搜索功能吗"。

夸克客户端顶部有搜索框，但它是 React 受控组件：直接改 DOM value / 调 `onChange` / CDP `Input.insertText` 都不能稳定把关键词送进搜索（实测 value 被回滚或输入无效）。真正可用的是渲染层搜索模型：

- `window.store.dispatch.searchResult.search({keyword})`；
- 结果写入 `searchResult.searchAll[]`，每组有 `searchType`（dir/doc/video/img/other/package…）、`list`、`total`；
- 页面路由会被更新为 `#/list/search?&keyword=...&searchType=...`。

## Decision

在 `src/cdp-bridge.js` 新增 `search` 子命令，复用官方搜索模型，不自己拼搜索 API：

1. `search --name <keyword> [--type dir|doc|other|package] [--saveas] [--limit N]`。
2. 执行：切到搜索路由 → `dispatch.searchResult.search({keyword})` → 轮询 `searchResult.loading/searchAll`（最多 12s）→ 扁平化所有组的 `list`，保留 `fid/name/dir/size/type/source`，其中 `saveas` = source 命中 `saveas|save_share`。
3. 读完把路由切回原位置；结果留在 store 里，`download --fid` 会从 `searchResult.searchAll` 兜底查找并直接建下载任务。
4. `files` 在搜索路由下也读 `searchResult.searchAll` 扁平列表（而不是只读 `file.search`）。

## Verification

2026-10-20 实测：

- `search --name MiniMax --limit 6`：total 40；分组 dir 2（`minimax H3-GGUF` / `15.MIniMAX-H3视频生成`）、doc 12、other 24、package 2；条目带 `saveas: true`。
- `search --name InfiniteTalk --type doc`：total 2（两个 json），`--type` 过滤正确。
- 搜索后 `download --fid 2498229d…`：`source: "search"`，`video_minimax_h3文生视频.json` 42,198 字节落盘、`wait` 完成。
- 路由在搜索后恢复为 `#/list/saveas`；`node --check` / `verify-notes` 通过。

## Alternatives considered

- **直接控制搜索输入框（DOM value / React onChange / CDP 输入）**：最强理由是完全复刻用户操作。否决原因：受控组件回滚，三次尝试都拿不到输入（value 始终为空），CDP 在页面无焦点时也无效。
- **直接 `file.loadSearchFiles`（旧 list 搜索）**：最强理由是最接近 `files` 现有实现。否决原因：它依赖 URL `?key=` 且只写 `file.search`；实测在页面状态不干净时静默失败/超时，且和搜索页的 `searchResult` 模型不一致。
- **页面内裸 fetch 调 `/1/clouddrive/file/search`**：最强理由是不依赖 UI 状态。否决原因：请求需要客户端签名头，裸 fetch 直接 403。
- **用 `cdp-nav find` 递归代替**：最强理由是零新代码、已验证。否决原因：只能覆盖当前子树、慢；用户要的是全盘关键词搜索。
- **不恢复路由**：最强理由是少一次跳转。否决原因：会把用户/后续 nav 命令留在搜索页；恢复后 `cdp-nav` 的状态文件仍有效。

## Consequences

- **收益**：一个命令全盘搜，按类型分组；结果可直接下载；不用逐层进文件夹。
- **代价**：每次搜索会真实切一次搜索页路由（约 1–3s）；首次搜索最多等 12s；结果只取第一页（各组 total 可能大于返回 list，分页未接）。
- **已知坑**：页面停在旧搜索/卡死状态（`searchResult.loading` 一直 true）时可能返回 0；重载页面后再搜即可。搜索是全局网盘范围，不是只搜「转存的内容」，用 `--saveas` 过滤来源。
