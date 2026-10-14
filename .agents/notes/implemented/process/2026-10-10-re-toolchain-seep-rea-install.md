# Agent Note: 逆向工具链落地：Seep-Reverse-Lab + REA（含 DSH MCP 接线）

Status: implemented

## Problem

要往 [微信 4.1.11.55 的写侧 hook 路线](../../rejected/architecture/2026-10-10-weixin-dll-hook-write-path.md) 上走，第一件事是**在本机拿到一套能用的逆向工作台**，并且要能被 agent 直接调用。此前这台机器上：

- 没有任何反汇编/反编译器：无 IDA、无 Ghidra、无 Hopper、无 Frida；`python`（miniconda）与 `node` 有，`gh` 有。
- agent 侧（DSH）没有任何逆向类 MCP：会话里能用的只有文件、终端、浏览器那几个面。
- 结果：**"hook Weixin.dll" 这句话在本机不可执行**——连"这个 DLL 里 `newsendmsg` 在哪"都答不出来。

## Decision

装两套互补的工作台，并把它们接进 DSH 的 desktop profile。

### 1. Seep-Reverse-Lab → `tools/Seep-Reverse-Lab`

- 来源 `angusdevgo/Seep-Reverse-Lab`（GPL-3.0，v1.4.0，仓库 ≈300 MB），`git clone --depth 1` 到 `tools/Seep-Reverse-Lab`；**该目录进 `.gitignore`**（自带 `.git`，且体积不适合进仓库；重装命令写在 ignore 注释里）。
- 安装：`cd tools/Seep-Reverse-Lab/setup && powershell -File .\install.ps1 -NonInteractive`。它做四件事：解压离线依赖（`js-reverse-mcp` / `playwright-mcp` 的 `node_modules.zip`）、装 Python `mcp` 协议库、生成各 agent 配置、跑官方基准自检。
- 自检结果：**48 项通过**，2 项建议关注（无 IDA Pro → 自动用内置 Radare2 承接；一处脱敏提示）。内置工具箱：`radare2` / `jadx 1.5.6` / `apktool 3.0.3` / `hook-mcp`（Frida 模板）+ 289 篇战术知识库。
- **技能挂载**：`softseep` / `apkseep` / `ida-reverse` / `client-license-validation-bypass` / `safe-skills` 以**目录 junction** 挂进 `C:\Users\79388\.agents\skills\`（指向 `tools/Seep-Reverse-Lab/Tool/skill/<name>`）。用 junction 而不是拷贝：Seep 用 `update.ps1` 升级时技能内容跟着走，删除 junction 即回滚。
- 会话内已可见：本会话的 skill 目录里出现了 `softseep` 等 5 项。

### 2. REA（`morluto/rea`，npm 全局 `rea-agents@6.3.0`）

- 由操作者预先 `npm i -g rea-agents` 装好；本次做的是**验证 + 接线**：
  - `rea doctor` 初始 `healthy:false`：无分析引擎（`GHIDRA_INSTALL_DIR` 未设、无 IDA MCP、Hopper 是 macOS-only）、skill 身份与 7 个客户端注册缺失。
  - `rea setup --yes --all-detected` → 写入 7 个客户端注册（claude_code / claude_desktop / codex / gemini_cli / copilot_cli / vscode / grok_build）+ 安装 `reverse-engineer-anything` skill；执行前把原文件备份到 `tmp/rea-setup-backup/`。
  - `rea mcp doctor` → **healthy: true**，139 个工具 + 6 个 prompt。
- **能力边界（必须记住，否则会误判"装好了"）**：不带引擎时只有 artifact / managed（PE-CLI 元数据）/ JS-Electron 这几类操作可用；`rea analyze`、`decompile`、`function` 这些**仍然不可用**。要跑它们得装 JDK 21+ 与 Ghidra 12.1.x 并设 `GHIDRA_INSTALL_DIR`，或接 IDA 的 MCP。另一条硬限制来自 rea 自己的诊断：**Windows 上的 Ghidra provider 只接受 PE 应用程序，不接受 DLL**——而本项目的目标恰恰是 `Weixin.dll`。

### 3. DSH 接线（本项目的实际生效面）

- 目标 profile：`C:\Users\79388\.dsh\profiles\desktop\cordis.patch.yml`（本会话跑的就是 desktop）。追加一个 `- insert:` 块：
  - `seep-mcp` → `D:\Tools\miniconda3\python.exe tools/Seep-Reverse-Lab/Tool/mcp/seep_mcp_server.py`（`PYTHONIOENCODING=utf-8`）；
  - `rea-mcp` → `C:\Program Files\nodejs\node.exe ...\rea-agents\scripts\rea.mjs --mcp`。
  - **2026-10-13 补（本次修正）**：`rea-mcp` 原先没有 `env:` 块，靠继承 DSH 进程环境；而 DSH 应用本体自 2026-10-10 01:59 起没重启过（REA server PID 21912 由它于 10-10 05:34 拉起），子进程读不到后来才写入的用户级 `GHIDRA_INSTALL_DIR`，REA 因此一直报 `not_configured`。改为在 `rea-mcp.config.env` 里显式写死 `GHIDRA_INSTALL_DIR` + `JAVA_HOME`（改前备份 `tmp/cordis.patch.yml.bak-20261013`），不再依赖环境继承。预验证：带该环境跑 `rea doctor`，Ghidra 链 9 项全 `ok`（12.1.4 / analyzeHeadless / win_x86_64 decompile.exe / JDK 21）。
  - 两条都用绝对路径而不是 `python` / `rea` 这类 shim：MCP 客户端 spawn 不经 shell，`.cmd` shim 解析不了。
- 改前备份：`tmp/cordis.patch.yml.bak-20261010`。
- **生效证据**：本会话的工具表里出现了 `mcp__seep__*` 与 `mcp__rea__*` 两组工具（`seep_status`、`seep_r2_strings`、`mcp__rea__binary_overview` 等），说明 desktop profile 已经加载这两个 MCP。
- 注意：`dsh --profile desktop --dump-config` 会被拒（`profile "desktop" is managed exclusively by the Electron application`），所以这次没有走"离线 dump 校验"，生效判据就是上面那条运行时证据。

## Alternatives considered

- **只装 rea，不装 Seep**——最强论据是 rea 的证据链（Evidence bundle / 对比 / unknown 追踪）比 Seep 规范。否掉的原因是**它现在没有引擎**：没有 Ghidra/IDA 时 `analyze`/`decompile` 全部落在 `provider_unavailable`，而 Windows 上 Ghidra 通道又明确不收 DLL；Seep 自带的 radare2 立刻就能对 PE/DLL 跑字符串与函数与反编译。
- **只装 Seep，不接 rea**——最强论据是 Seep 自带 23 个 MCP 工具 + 知识库，覆盖面已经够用。否掉的原因是两套能力面确实互补：Seep 偏"r2/APK/知识库/模板"，rea 偏"结构化证据、版本对比、JS/Electron、managed"，而本项目后续要做的是**跨版本重定位**（4.1.11.55 vs 后续版本），对比与证据留存正是刚需。
- **把技能拷进仓库的 `.agents/skills/`**——最强论据是"项目自带"、换机即得。否掉的原因是它把 5 个技能（含 apkseep 的 45 篇 references + 56 个脚本）写进 git 树，且 Seep 升级后副本会静默漂移；junction 到用户级技能目录既不污染仓库也不漂移。
- **把 Seep 的 `Tool/prompts/AGENTS.md` 覆盖到仓库根 `AGENTS.md`**——最强论据是 DSH 会自动读根 `AGENTS.md`，覆盖即可获得 Seep 的调度协议。否掉的原因是本仓库的 `AGENTS.md` 是决策笔记纪律的契约，覆盖等于把项目自己的规矩删掉。
- **不接线，只留命令行**——最强论据是少动用户配置（`~/.dsh`、`~/.claude.json` 等）。否掉的原因是与本项目形态不符：这个仓库本身就是"让 agent 干活"的，工具面不进 agent 等于白装。

## Consequences

收益：

- 本机第一次有了**可被 agent 直接调用**的逆向面（r2/apktool/jadx/Frida 模板 + rea 的证据与分析器），并且装的过程与回滚点都留了痕迹（`tmp/rea-setup-backup/`、`tmp/cordis.patch.yml.bak-20261010`）。
- `tools/Seep-Reverse-Lab` 进 `.gitignore` 之后，仓库体积不变；重装命令写在 ignore 注释与 `docs/research/2026-10-10-weixin-4.1.11.55-hook-survey.md` 里。
- 技能与 MCP 都走**引用**而不是复制：Seep 侧 `update.ps1` 升级、rea 侧 `rea uninstall` 卸载、技能侧删 junction——三条回滚路径都是一步。

代价与未闭合项：

- **写进了用户级配置**：`~/.dsh/profiles/desktop/cordis.patch.yml` + rea 的 7 处客户端注册（`~/.claude.json`、`~/.codex/config.toml` 等）。这些是"这台机器的 agent 环境"而不只是本仓库的状态，换机不会跟着走。
- **rea 仍不可用于真正反编译**：缺 JDK+Ghidra（或 IDA），且 Windows 的 Ghidra 通道不收 DLL；`Weixin.dll` 的深度分析目前只能靠 Seep 的 radare2 与列进 `docs/research/` 的公开 4.1.10.27 锚点做迁移定位。
- **没有离线校验 DSH profile**：desktop profile 由 Electron 应用独占，`--dump-config` 不可用，所以接线正确性是靠运行时工具表验证的，不是靠静态校验。
- 安装脚本顺带写过 `~/.pi/agent`（Pi Agent 的 skills/mcp.json），本机不用 Pi，属于无害残留。
