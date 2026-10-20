# Agent Note: quark-cli 套用项目文档模板（AGENTS.md + docs/ + test/）

Status: implemented

## Problem

`tools/quark-cli` 是 2026-09-18 造出来的夸克客户端驱动工具，落地后根目录平铺了 29 个文件：运行本体（`quarkctl.py` + `cdp-*`）、固定入口（`cmd/`）、一次性探针（`probe-*.js`、`cdp-click-*` 等）、以及 14 KB 的 `README.md`。由此有三个具体问题：

1. **没有 agent 入口**：新会话只能整份读 README，或者靠猜哪些 `cdp-*` 是工具、哪些是实验；22 个一次性脚本与 6 个运行本体（`quarkctl.py` + 5 个 `cdp-*.js`）混在一层。
2. **规则 / 事实 / 状态 / 历史混在一起**：`README.md` 同时承载"怎么用""实测常量""已测边界""端到端成功记录"，任何一条状态变化都要改全篇；它也不指向仓库既有的 `.agents/notes/` 设计笔记。
3. **过期的运行前提没被标出来**：2026-10-01 RDP 隔离会话栈已退场（commit `4567902`，见 [退场记录](2026-10-01-retire-rdp-isolated-session-stack.md)），但 README 仍写"客户端只在 session 4"；没有状态页可以承接这种"环境变了"的事实。

仓库根同时有一份可移植模板 `project-docs-template/`（`PROMPT.md` + `HANDOFF.md` + `template/`），本轮按它的规范给这个子项目装文档与目录约定。

## Decision

**按模板装四层文档 + 把一次性脚本移出根目录，但保留 README 作为"完整实验记录"。**

1. **`AGENTS.md`（60 行）**：规则 + 地图。地图用"什么情况读 / 读哪个 / 读多少"三件套指向 `docs/` 四份、`README.md` 与 `.agents/notes/`；§3 写六条领域硬规则（客户区坐标、输入前置顶、分层边界、成功判据、会话约束、失败归因）。
2. **`docs/` 四份**：`spec.md`（路径 / 端口 / 窗口识别 / 坐标 / 数据库 / 会话复核）、`operations.md`（19 个子命令 + 5 个辅助脚本 + 端到端配方 + 9 条踩坑）、`status.md`（已完成 / 下一步 / 工具清单 / 环境台账 / 已知现象）、`history.md`（按 git 提交日期，8 行）。
3. **`test/`**：`test/scripts/` 收 8 个早期 Node CDP 驱动；`test/lab/` 收 14 个注入页面的 JS 探针（配合 `cdp-eval-file.js`）。用 `git mv` 保留历史。
4. **删除空 / 无主目录**：模板的 `tools/archive/`、`test/screenshots/`、`test/samples/`、`output/` 本工具都没有消费者，一律不建；`test/lab` 与 `test/scripts` 保留（各自有真实内容）。`__pycache__/` 按"临时垃圾见到就删"清掉。
5. **扩展根目录只保留 `cmd/`**（已有）：它是固定入口启动器，属于运行本体，放不进 `docs/` 或 `test/`；登记进 `AGENTS.md` 的树。
6. **README 保留**：它记录实验过程、分层边界与端到端成功基线，是判断依据而非操作入口；顶部加文档入口，重复的命令表加指针到 `docs/operations.md`，并把"客户端只在 session 4"标注为 2026-09-18 事实 + 2026-10-19 复核结果。删除它会断掉两篇既有笔记的引用（[quark CLI 设计笔记](../feature/2026-09-18-quark-client-cli-driver.md)、[微信文件发送笔记](../feature/2026-09-30-weixin-file-send-clipboard.md)），且其内容尚未全部迁走。
7. **会话前提重验**：写文档时实测 `cwinprobe` 已禁用、`cwin*` 任务全部 Disabled、`TermService\ServiceDll` 已还原为 `termsrv.dll`、客户端未运行、9222 未监听 —— 先在 `spec.md` / `status.md` / `AGENTS.md` 里标成"待重验"；当天 22:45 回填：从 agent 会话（Session 8）启动客户端 + CDP 可用（6 个 page target），窗口恢复在屏幕外。

## Verification

- `git status`：22 个 `R`（rename）+ 新增 `AGENTS.md` 与 `docs/` 四份；没有文件丢失（`git ls-files tools/quark-cli | wc -l` 提交后从 32 变为 37）。
- 移动后重新检查引用：`cmd/e2e-share-pdf.cmd` 依赖的 `cdp-search-share.js` 仍在根目录；唯一跨文件引用（`cdp-click-text2.js` 注释指向同目录的 `cdp-click-row.js`）随同目录移动，仍然有效。
- `npm run verify-notes` 三线全绿（本笔记 + 既有笔记的相对链接都能解析）。
- 文档里的每一条事实都标了来源（代码行 / 日期 / 既有笔记）；写文档时无法确认的两项（客户端当前会话归属、CDP 是否可用）先写"待重验"，2026-10-19 22:45 复跑 `status` + `list-targets` 后回填为已实测。

## Alternatives considered

- **保持平铺，只补 README**：最强理由是零移动、引用不断、一次提交就能交付。否决原因：新会话仍无法区分运行本体与实验脚本，根目录继续吸水；"顶部 60 行 + 四分离"完全没落地，问题 1、2 原样保留。
- **逐字照搬模板**（建 `tools/archive`、`test/screenshots`、`test/samples`、`output`、`docs/vendor`）：最强理由是 100% 一致，未来加东西不用再想。否决原因：这五类在本工具都没有消费者，空目录是"没被执行过的规则"（HANDOFF 明列的反模式）；将来真出现再加并登记即可。
- **删掉 README，让 AGENTS.md 成为唯一入口**：最强理由是它最符合"一份知识一个位置"，也最贴模板"根目录只放运行本体 + AGENTS.md"。否决原因：两篇既有笔记链接到 `tools/quark-cli/README.md`，且 README 的实验记录（三次复现、人工对照、分层边界）没有在 docs 里逐条保留；更稳妥的是保留为"人读记录"并在顶部声明 docs 才是操作入口。
- **把 quark-cli 的文档并进仓库根 `docs/`**：最强理由是全仓库一个文档索引。否决原因：工具会被整体归档 / 搬走（模板的 `tools/archive/` 约定），文档必须随工具走；根 `docs/` 也不适合承载单工具的 CLI 细节。
- **顺带删掉模板源目录 `project-docs-template/`（PROMPT 的收尾条款）**：最强理由是避免仓库里留第二份会漂的副本。否决原因：模板在目标项目之外，且可能复用于其它工具（`helper` / `jqr` 等），删掉不可恢复；PROMPT 的删除条款只针对拷进目标项目根的那份。

## Consequences

- **收益**：新 agent 有 60 行入口 + 四份分层文档；22 个一次性脚本移出根目录，运行本体一眼可辨；过期前提（session 4）被显式标成待重验；根目录条目数 29 → 8（含 `AGENTS.md`），移动部分保留 git 历史。
- **代价**：文档成了两层 —— `docs/` 是 agent 契约，`README.md` 是完整实验记录；同一事实只改一处会漂。缓解：README 顶部与"子命令"节已指向 `docs/`，且 `docs/spec.md` 的每条事实带日期 + 证据。若未来 README 只剩指针，就可以删掉它。
- **代价**：`cmd/` 是模板树外的既有目录；树里已登记用途，但"根目录只放运行本体 + AGENTS.md + README"仍被 `cmd/` 打破一次 —— 可接受，启动器是运行本体的一部分。
- **未覆盖**：`status` / `list-targets` 已实测通过；UI 常量、输入注入与动作栏按钮未重测（客户端窗口在屏幕外，本轮没做 GUI 操作）；文档里的常量仍来自代码与 README。
- **遗留**：`test/lab` / `test/scripts` 的探针没有"怎么复跑"的说明，等真要用第二次再补（空规则不算数）。
- **2026-10-19 后续调整**：工具已删除 Python 原生层（`quarkctl.py` / `cmd/quarkctl.cmd`），变为 Node-only；`docs/spec.md` 去掉原生窗口/ctypes 事实，`docs/operations.md` 去掉 19 个子命令表，根目录运行本体改为 `cdp-*.js`。见 [simplification note](../simplification/2026-10-19-quark-cli-drop-python-native-layer.md)。
- **2026-10-20 后续调整**：6 个运行脚本（`cdp-*.js`）已整体移入 `src/`，根目录只保留 `AGENTS.md` / `README.md` 与目录；命令路径改为 `node src/cdp-bridge.js ...`。见 [layout note](../simplification/2026-10-20-quark-cli-src-layout.md)。
