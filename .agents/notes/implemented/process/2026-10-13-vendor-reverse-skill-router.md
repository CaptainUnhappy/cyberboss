# Agent Note: 把 reverse-skill 安全技能路由包 vendored 进项目

Status: implemented

## Problem

本仓库做逆向 / 渗透 / 安全分析类任务时，工具链选择全靠当场回忆：APK 走 jadx 还是 Frida、二进制走 IDA 还是 radare2、前端加密参数怎么起 hook，每次都要重新摸索一遍，方法不成体系，也没法复用上次的经验。机器上已有一份同类包（`C:\Users\79388\AppData\Local\zzy-codex5.6破甲\skill-pack`，2026-07-23 部署），但那是 codex 客户端的全局副本，本项目里既没有它、也没有任何指向它的项目级约定。

## Decision

`.agents/skills/reverse-skill/` 存放本项目的安全任务路由包：`zhaoxuya520/reverse-skill` v1.0.1（HEAD `cab634b`，2026-09-22；MIT，其中 `CTF-Sandbox-Orchestrator/` 为 GPLv3）。

包以完整仓库形态 vendored，**不拆散内部结构**：`skills/` 与 `CTF-Sandbox-Orchestrator/` 必须同级，否则 `skills/routing.md` 里的 `../CTF-Sandbox-Orchestrator/...` 相对路径断链。保留 `.git` 以便 `git pull --ff-only` 跟随上游。

三个落点约定：

1. `.gitignore` 忽略 `.agents/skills/reverse-skill/`（599 文件 / 8 MB），与 `tools/Seep-Reverse-Lab/` 同惯例，注释里写明更新与重装命令。
2. `AGENTS.md` 增一节常驻规则，登记路由入口（`master-route.ps1 -Hint`）、授权门（`case-init.ps1` → `work/<case>/scope.md`）与工具真相源（`skills/tool-index.md`）。
3. 安装时已跑 `skills/scripts/refresh-tool-index.ps1`，产出 `skills/tool-index.md` + `tool-index.json`（本机 42 个工具）。这两个文件被上游 gitignore、fresh clone 里不存在，换机或装新工具后必须重跑。

包内 `AGENTS.md` / `CLAUDE.md` / `RULES.md` 只作用于该目录，不进入项目根契约。

## Verification

装机后跑包自带的三条闸门，全绿：

- `skills/scripts/test-routing.ps1` → `TOTAL=178 PASS=178 FAIL=0`
- `skills/scripts/verify-routing-coherence.ps1` → `ALL ROUTING COHERENCE CHECKS PASSED`
- `skills/scripts/master-route.ps1 -Hint "offline apk reverse"` → `PRIMARY -> skills/apk-reverse/SKILL.md`，confidence high

## 与既有逆向面（Seep / REA）的关系

这台机器的逆向能力是在 [2026-10-10 那篇笔记](../../implemented/process/2026-10-10-re-toolchain-seep-rea-install.md) 里落地的：`tools/Seep-Reverse-Lab`（radare2 / jadx 1.5.6 / apktool 3.0.3 / Frida 模板 + 289 篇战术库）与 REA（证据链 + managed / JS 分析），两套 MCP 接进 DSH desktop profile 的 `mcp__seep__*` / `mcp__rea__*` 工具面。

本次装的是**另一层**：那篇解决"手上有没有能调的工具"，这篇解决"遇到任务先走哪条方法论"。两者互补而不冲突——路由包决定 PRIMARY skill（例如 `apk-reverse`），PRIMARY 里要用的 jadx / Frida / radare2 正好由 Seep 那套装出的可执行文件承接；`refresh-tool-index.ps1` 扫到的就是同一批二进制。

需要留意的是覆盖重叠：`~/.agents/skills/` 里的 `softseep` / `apkseep` / `ida-reverse` 是 Seep 侧用 junction 挂的用户级技能，与本包的 `skills/apk-reverse`、`skills/ida-reverse` 面向同一批场景，两种入口并存。本包的判据是机器可回归的 `routing.json`（178 用例随时可验），Seep 侧是 prose 编排；两者路由打架时以本包为准，理由是可验证。

## Alternatives considered

**沿用 [2026-10-10 那篇](../../implemented/process/2026-10-10-re-toolchain-seep-rea-install.md) 的处置：把包内容拷成一份无 `.git` 的静态副本。** 最强理由是那条路已经验证过、不引入新的 git 依赖，且那篇笔记恰好否决过反向操作（"把技能拷进仓库的 `.agents/skills/`"）。放弃是因为当时否决它的两条理由本次都被消掉了：那条否决针对的是"把 5 个技能写进 git 树"且"Seep 升级后副本静默漂移"，而本次既不进 git 树（gitignore），也不是死拷贝（保留 `.git`，`git pull --ff-only` 是显式更新）。这不是重走老路，而是把上次的顾虑当成设计约束。

**装到全局 `~/.agents/skills/`，与机器上已有的 seep 系技能并列。** 最强理由是跨项目复用：一次安装，所有项目都能路由。放弃是因为需求本身就是项目级——全局安装会让每个项目都背上这套 43 模块的重型路由，而 `~/.agents/skills/` 现在那批（softseep / apkseep / ida-reverse 等）已经是按需挑选的轻量集，再塞进一个路由包会互相争夺入口。

**把 `skills/*` 平铺进 `.agents/skills/`，让技能扫描器逐个识别出 43 个独立 skill。** 最强理由是发现性：agent 一眼就能在 catalog 里看到 `apk-reverse`、`js-reverse` 等条目，不必先读路由文档。放弃是因为这会打断包内契约——`routing.json`、`scripts/*.ps1`、CTF 编排器的引用都以 `skills/` 为根做相对寻址，平铺后全部失效；而且 43 个条目会淹没项目技能目录，比一个入口更难导航。

**直接复用机器上已有的 `zzy-codex5.6破甲\skill-pack`。** 最强理由是零成本：那份副本已经在机器上，不占新空间、不用重新下载。放弃有两个理由：它是 codex 客户端的全局部署，不属于本项目，改动它会波及那个客户端的其它会话；而且它落后于上游（2026-07-23 的版本，缺 `plugins/`、`AGENTS.md`、`examples/`、`CHANGELOG.md`）。

**把包提交进 git，而不是 gitignore。** 最强理由是自包含：新克隆的项目立刻可用，不会出现"目录不在、agent 找不到"的缺口。放弃是因为上游更新频繁（最近一次 push 2026-09-22），599 个文件的包每次同步都会在项目 diff 里爆开；项目已有的 vendored 大包惯例（`tools/Seep-Reverse-Lab/` + `.gitignore` 注释重装命令）正是为这类依赖立的。

## Consequences

收益：

- 安全任务从"凭记忆猜工具链"变成"读路由 → 建 case → 执行 PRIMARY SKILL"，方法可复用、可回归（178 用例随时可验）。
- `tool-index.md` 是本机真实扫描结果，agent 不再假设 jadx / Frida / IDA 存在；缺工具走 `bootstrap-reverse.ps1` 的清单能力，而不是猜路径。
- 项目里第一次有了安全任务的成文流程（授权门 + Evidence→Finding→Path 证据链），此前只存在于对话里。

代价：

- 目录被 gitignore，新克隆的项目默认没有这个包，需要按 `.gitignore` 注释里的两条命令恢复——这是与 `tools/Seep-Reverse-Lab/` 一样的既有代价。
- 项目里出现了第二套并行纪律：包内的 `RULES.md` / `scope.md` 授权门与本仓库 `AGENTS.md` 的契约各管一段，agent 需要分清边界（包内契约只在该目录生效）。
- 包体积与更新频率都不低（599 文件 / 8 MB），跟随上游有维护成本；不更新则会慢慢落后于它的 178 用例基准。
