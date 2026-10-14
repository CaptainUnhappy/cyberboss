# Agent Note: 项目内安装 archify（图表生成技能）

Status: implemented

## Problem

需要把"一段想法 / 一个代码库 → 可交互的图"这个能力装进本仓库。此前项目里没有图表工具：要么手写 Mermaid（不可交互、不能分享），要么把结构口述给人。候选是 [tt-a1i/archify](https://github.com/tt-a1i/archify)（MIT，v3.1.0）——它把架构 / 流程 / 时序 / 数据流 / 状态机等 10 种图渲染成自包含的交互 HTML。

上游只给了两条安装路径：全局安装（`npx skills add tt-a1i/archify -g`，落到用户级技能目录），或按客户端装（Claude Code 用 `.claude/skills/`、Codex 用 `.agents/skills/`）。本仓库要的是后者：项目内、可审计、不污染用户级环境——这与 [cli-anything 那篇](2026-09-18-cli-anything-project-local-install.md) 确立的"项目内安装"含义一致。

## Decision

落点 `.agents/skills/archify/`，被 DSH 以 `project-agents` 源自动发现：

1. **用官方安装器的项目级形态**：`npx -y skills add tt-a1i/archify --skill archify --agent codex --copy --yes`。`--agent codex` 对应 `.agents/skills/`（DSH 读的就是这个目录），`--copy` 取完整技能目录而不是软链。装完本轮会话的技能目录立即出现 `archify`，**无需重启**——与 [cli-anything](2026-09-18-cli-anything-project-local-install.md) 观察到的热加载行为一致。
2. **版本 v3.1.0**（2026-10-14 发布）。落盘 157 个文件 / 16.3 MB，构成：`examples/` 12.17 MB（8 个渲染好的 demo HTML，各约 800 KB）、`renderers/` 2.24 MB、`assets/` 0.75 MB、`bin/` 0.46 MB，其余不足 1 MB。
3. **整块进 `.gitignore`**，注释里写重装命令。判据是体积而非品类：cli-anything 是 187 KB 所以进版本库，这个 16 MB 不适合跟着仓库走（与 [reverse-skill 的路由包](2026-10-13-vendor-reverse-skill-router.md) 同处置）。
4. **不登记进 `AGENTS.md`**：archify 是按需触发（用户说要图才用），skill catalog 里的 description 已经覆盖触发面；`AGENTS.md` 只放"每次都必须先走"的常驻规则。

## Verification

- `node .agents/skills/archify/bin/archify.mjs doctor` → 全部 `[ok]`：Node v24.14.1（要求 ≥18）、核心模板、示例 renderer、live preview 运行时、visual-check、finalize、输出路径安全、原子写入安全、物理路径语义、sidecar 命名、可移植路径契约、场景 recipe 指南、渐进式 authoring 参考、Architecture compare 运行时与证明夹具、独立 schema 校验器，以及 architecture / workflow / sequence 三套 renderer+schema+example。
- 技能可发现：安装后本轮会话的可用技能列表里出现 `archify`（热加载）。
- `SKILL.md` frontmatter 正常（`name: archify` + description + `license: MIT`）。

## Alternatives considered

**全局安装（`npx skills add tt-a1i/archify -g`，上游默认写法）。** 最强理由是省事：一条命令所有项目都能用，不用每个仓库重复装。否决：本仓库的约定是"不为一个工具顺手改全局环境"（同一理由在 cli-anything 那篇否决过全局 Hub）；而且 16 MB 落到用户级技能目录后，其它项目也会看到这个技能，属于隐式跨项目影响。

**整仓 clone 到 `tools/`（`git pull` 跟随上游）。** 最强理由是可离线复现、升级路径清晰，与 `tools/Seep-Reverse-Lab/` 的做法一致。否决：仓库体积 710 MB（README / docs 里有大量图片与视频），而技能本体只有 16 MB——为 16 MB 拉 700 MB 不划算；官方安装器已经能一条命令拿到同样的目录。

**只 vendor 运行时、丢掉 `examples/`（省 12 MB，让整个技能能进 git）。** 最强理由是回到 4 MB 量级后可以跟仓库一起分发。否决：`examples/` 是 doctor 校验的对象（示例 renderer 要读它们）、也是 agent 参考的输入；人为裁剪会制造"本地版 ≠ 上游版"的漂移，而这正是 cli-anything 那篇记下的维护代价。宁可整块 gitignore，保持与上游逐字一致。

**登记进 `AGENTS.md` 常驻规则节（与 [reverse-skill](2026-10-13-vendor-reverse-skill-router.md) 对齐）。** 最强理由是一眼可见、不会漏触发。否决：两者触发模型不同——路由包要的是"任何安全任务先路由再动手"，属于每次都必须执行的常驻纪律；archify 只在明确要图时触发，写进常驻规则只会稀释那一节的分量。

## Consequences

收益：

- 项目里第一次有了"把结构 / 流程 / 关系变成可交互 HTML"的能力，产物是自包含单文件（可直接发给人看，不依赖安装）。
- 安装走官方安装器，升级就是重跑同一条命令；不会出现"本地改过、上游覆盖"的冲突面。
- doctor 全绿说明运行时（renderer + schema + preview/deliver）在本机自洽。

代价：

- 目录被 gitignore，新克隆的项目没有它，需按 `.gitignore` 注释重装——与 reverse-skill 同一种代价。
- 16 MB 落在项目树里但不进版本库，容易被误认成"仓库内容"；唯一提示是 `.gitignore` 里那段注释。
- 上游更新不会自动进来（所有 vendored 技能的通病），需要人记得重跑安装命令。

未覆盖：

- **没有真正 `deliver` 过一张图**。doctor 只证明运行时齐备，不证明端到端产出可用；第一次真要出图时才知道渲染管线在本机是否完整。
