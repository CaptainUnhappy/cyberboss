# Agent Note: quark-cli 运行脚本收入 src/，根目录只留文档与目录

Status: implemented

## Problem

2026-10-19 的无鼠标接管和 Node-only 精简之后，`tools/quark-cli` 根目录仍平铺着 6 个运行脚本（`cdp-bridge.js` / `cdp-ops.js` / `cdp-drive.js` / `cdp-ax-click.js` / `cdp-eval-file.js` / `cdp-search-share.js`），与 `AGENTS.md` / `README.md` / `cmd/` / `docs/` / `test/` 混在一起。用户直接问"为什么散落多个 js 文件在根目录，不能放到统一文件夹下吗"。

后果：根目录第一眼分不清"运行本体"和"文档/配置"；复制工具时要逐个确认哪些 js 要带走；讨论"根目录只放文档"的约定也做不到。

## Decision

**新增 `src/`，把 6 个运行脚本整体移入；根目录只保留 `AGENTS.md` / `README.md` 与目录。**

1. `git mv` 6 个 js 到 `src/`（历史保留），根目录变为：`AGENTS.md`、`README.md`、`src/`、`cmd/`、`docs/`、`test/`（运行时 `tmp/` gitignored）。
2. 调用路径统一为 `node src/cdp-bridge.js ...` / `node src/cdp-ops.js ...`；`src/cdp-bridge.js` 默认 job 目录仍为 `<工具>/tmp/quark-jobs`（`__dirname/..`），已存在的 job 文件不受影响。
3. `cmd/quark-share-save.cmd` 的 `OPS` 改指 `%~dp0..\src\cdp-ops.js`；`cmd/e2e-share-pdf.cmd` 全部命令改 `node src\...`。
4. README / AGENTS / docs 的命令与文件引用统一加 `src/` 前缀；AGENTS 目录树登记 `src/` 用途，根目录规则改为"只放文档 + 目录，运行本体进 src/"。

## Verification

- `src/` 下 6 个 JS 全部 `node --check` 通过。
- `node src/cdp-bridge.js doctor`（ok:true、6 页面、登录态、通知开关、版本 6.6.7.727）、`state`、`jobs`、`node src/cdp-ops.js list-targets` 均正常。
- `cmd\quark-share-save.cmd` 无参数时能打印 usage；`cmd\e2e-share-pdf.cmd` 静态检查只剩 `node src\...` 路径。
- `npm run verify-notes` 三线全绿；工具文档链接检查 0 断裂。

## Alternatives considered

- **保持根目录平铺**：最强理由是命令最短（`node cdp-bridge.js`），且现有文档/脚本零改动。否决原因：用户明确要求统一目录；根目录混放运行文件与文档，与"只放文档 + 目录"的目标冲突。
- **拆成 `bin/`（入口）+ `lib/`（库）**：最强理由是语义最清晰，入口与实现分离。否决原因：6 个脚本都是互相独立的小入口（`cdp-bridge` / `cdp-ops` / 辅助脚本），没有可抽出的共享库；多一层目录对当前规模只增加路径复杂度。
- **打包成单个 JS 文件**：最强理由彻底解决分散，一个文件带走即可。否决原因：`cdp-bridge.js` 已 35 KB+、`cdp-ops.js` 25 KB，单文件会让维护与 review 变差；且脚本之间没有共享代码，合并只是拼贴。
- **把 `cmd/` 也合进 `src/`**：最强理由是全部代码一处。否决原因：`.cmd` 是 Windows 启动器而不是运行代码，放回根目录的 `cmd/` 更符合双击/命令行习惯，也符合模板的"固定入口"语义。

## Consequences

- **收益**：根目录一眼可读（文档 + 目录）；复制时整目录带走 `src/` 即可；调用路径与文档一致；后续加脚本有明确落点。
- **代价**：所有命令变长（多个 `src/` 前缀）；任何旧文档/旧习惯里的 `node cdp-bridge.js` 都会失效（本仓库内已全量更新）；外部脚本若硬编码了旧路径需要同步（无已知外部消费者）。
- **未覆盖**：`test/scripts` 里的历史脚本没有迁移（一次性实验，按约定留在 test/）；第三方如果引用过旧根路径，需自行加 `src/`。
