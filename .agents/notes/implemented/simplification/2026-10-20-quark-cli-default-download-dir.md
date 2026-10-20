# Agent Note: quark-cli 下载落点收敛到工具 tmp/downloads

Status: implemented

## Problem

`cdp-bridge.js download` 早期强制要求 `--save-path`。agent 在验证/使用时每次自己挑目录（`tmp/quark-bridge-dl*`、`D:\tmp\dl` 等），结果：

1. 下载文件散落在仓库 `tmp/`、系统临时目录、甚至用户目录，需要人工清理；
2. 同一次测试会产生 `quark-bridge-dl2..dl13` 这种多份目录，事后分不清哪个是验证产物；
3. 用户明确要求"默认下载路径改到当前工具文件夹下 tmp 文件夹内，防止 agent 乱放"。

## Decision

**`download` 的 `--save-path` 改为可选，默认落在 `<工具>/tmp/downloads`；仍可用 `--save-path` 单次覆盖，或用 `QUARK_DOWNLOAD_DIR` 改默认。**

实现：

1. `src/cdp-bridge.js` 增加 `DEFAULT_SAVE_DIR = QUARK_DOWNLOAD_DIR || <工具>/tmp/downloads`；`download` 缺省时用它并 `mkdir -p`。
2. job / 日志目录仍在 `<工具>/tmp/quark-jobs`；两者都在工具 `tmp/` 下（根 .gitignore 的 `tmp/` 规则覆盖）。
3. 文档（README / AGENTS / operations / spec）同步：默认落点、覆盖方式、agent 不要往仓库根或用户目录写。
4. 清理本轮测试产生的下载（`tmp/quark-bridge-dl*`）、job（`tmp/quark-jobs`）、REA 分析临时文件、仓库外便携测试副本与探针脚本，避免把测试垃圾留在机器上。

## Verification

- 不传 `--save-path` 跑 `node src/cdp-bridge.js download --name "夸克网盘使用指南.jpg" --wait 60`：落盘 `D:\Projects\cyberboss\tools\quark-cli\tmp\downloads\夸克网盘使用指南.jpg`（1,048,183 字节），job / 日志目录未被误用。
- 验证后删除该测试文件与 `tmp/`，仓库 `tmp/` 中不再有 quark 测试产物；`node --check`、`npm run verify-notes` 通过。

## Alternatives considered

- **保持强制 `--save-path`**：最强理由是调用方显式决定落点，工具不替 agent 做主。否决原因：用户明确要求默认收敛；强制参数正是散落的根源。
- **默认放到仓库根 `tmp/`（而不是工具 `tmp/`）**：最强理由是仓库已 gitignore `tmp/`。否决原因：工具要能整目录拷给另一台电脑；落点应在工具内部，跟着工具走。
- **默认下载后自动删除**：最强理由是彻底不留垃圾。否决原因：下载的文件就是产物，agent / 用户可能马上要用；只能约定用后清理，不能代替用户决定。
- **只允许 `tmp/` 下的路径**：最强理由是彻底防乱放。否决原因：用户/agent 有时确实需要把文件下载到指定业务目录；保留 `--save-path` 覆盖，但默认安全。

## Consequences

- **收益**：agent 不带参数也不会写脏仓库根 / 用户目录；测试与验证产物集中在工具 `tmp/`，清理边界清晰；工具可整目录拷走。
- **代价**：多一个配置项 `QUARK_DOWNLOAD_DIR`；调用方若依赖旧的"必须传 save-path"行为（没有）会受影响。
- **遗留**：`tmp/` 仍会随使用增长，需要按 AGENTS 的"用后删"约定定期清理；没有自动保留策略。
