# Agent Note: 抖音链路换成 catbus，DouYin_Spider 退役

Status: implemented

## Problem

上午刚把 kukutool 换成 DouYin_Spider（浏览器 Cookie + 本地 Python 入口）。随后发现
`cv-cat/catbus`（同一作者，670 stars，MIT，npm CLI）用一条命令覆盖小红书/抖音/TikTok/
B站/快手/微博/闲鱼/淘宝/京东/X，统一 JSON 输出，明确面向 AI Agent。操作者要求退役
DouYin_Spider，把抖音交给 catbus。

## Decision

- 在 `tools/catbus` 固定 `catbus-cli@0.3.0`（`package.json` + `catbus.cmd` + README），
  `node_modules/`、`runtime/` 由 .gitignore 排除；只提交几 KB 的配置与启动器。
- 退役 `tools/DouYin_Spider`：源码移到 `work/archive/douyin-spider-20261202`（不进版本库），
  `tools/DouYin_Spider/.env` 里的抖音 Cookie **直接删除**，连归档副本都不保留。
- 运行时说明的「抖音」一节改成 `catbus douyin auth login / item get / item download`。
- 旧笔记 `2026-12-02-douyin-spider-replaces-kukutool.md` 归档，由本篇取代。

## Testing

- `catbus --version`：`{"ok":true,"data":{"version":"0.3.0","node":"24.14.1"}}`，退出码 0。
- `catbus --help`、`catbus douyin --help`、`catbus douyin item download --help` 均正常输出。
- 引擎约束：包声明 `node ^22.22.2 || ^24.15.0 || >=26`，本机 24.14.1 **不满足**，
  npm 安装只警告、运行正常；README 里已写明万一将来缺 API 就在 `runtime/` 放 24.15+。
- **未做抖音端到端实测**：catbus 需要自己的登录态（扫码/sms/cookie），目前还没登录；
  首次使用要先 `catbus douyin auth login`。
- 仓库检查：`npm run verify-notes`、`npm run check` 均通过。

## Alternatives considered

- **保留 DouYin_Spider 作为抖音专用兜底**：最强理由是它已经用浏览器 Cookie 跑通过一条真实链接
  （video.mp4 13.6 MB）。否掉的原因：操作者明确要求退役；两套抖音登录态（浏览器 Cookie 与
  catbus 账号）并存的维护成本高于收益。
- **全局 `npm i -g catbus-cli`**：最强理由是任何目录都能直接敲 `catbus`。否掉的原因：
  engines 要求 Node ≥24.15，而系统是 24.14.1，全局安装会把版本约束带到整个 Node 环境。
- **给 catbus 自带一份 Node 24.15+ runtime**：最强理由是完全不受系统 Node 影响。
  否掉的原因：先验证了 0.3.0 在 24.14.1 上可运行；等真的碰到 API 缺失再补 runtime，
  避免现在就多背 30 MB 二进制。
- **把 catbus 源码 vendored 进 tools**：最强理由是版本完全可控。否掉的原因：它是 npm 包，
  源码树带构建产物与依赖，和「tools 只收源码、产物忽略」的规则冲突。

## Consequences

- 收益：抖音只剩一条链路；catbus 还能顺手覆盖 B站/小红书/微博等，后续可继续替换零散脚本。
- 收益：浏览器 Cookie 不再落盘到仓库目录（DouYin_Spider 的 .env 已删除）。
- 代价：catbus 的登录态独立于浏览器，需要扫码；Node 版本差 0.0.1，升级 catbus 时可能踩到引擎问题。
- 代价：`catbus douyin` 的字段命名与 DouYin_Spider 不同，提示词与脚本要按新 JSON 调整。
- 未覆盖：B站下载工具（`tools/bilibili-download`）暂未并入 catbus，等抖音链路验收后再评估。

[历史快照：抖音抓取换成 DouYin_Spider，kukutool 下线](../../archived/feature/2026-12-02-douyin-spider-replaces-kukutool.md)
