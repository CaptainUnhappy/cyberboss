# AGENTS.md — quark-cli（quarkctl）

> 先读完本文件再动文件。规则优先于个人习惯。细节不在这里，按地图去读。
> **接手第一件事**：读 `docs/status.md`（做到哪了）和 `docs/operations.md`（怎么操作）各一遍。

## 0. 地图：要干什么 → 读哪个

| 要做什么 | 读这个 | 读多少 |
|---|---|---|
| 了解项目、目录规则、领域硬规则 | 本文件 | 全文 |
| 查事实：路径 / 端口 / 渲染层接口 / 通知 / 数据库 | `docs/spec.md` | 全文 |
| 查操作：启动 / 下载 / 异步等待 / 搜索 / 文件夹浏览 / 分享转存 | `docs/operations.md` | 对应那节 |
| 开工前看进度、环境台账、已知现象 | `docs/status.md` | 全文 |
| 查某天改了什么、产物在哪 | `docs/history.md` | 前 10 行 |
| 看完整背景与历史实验记录 | `README.md` | 只读对应节 |
| 查设计依据（跨工具笔记，仅 monorepo 内） | `../../.agents/notes/` | 相关那篇 |

**改完东西要做两件事**：更新 `docs/status.md`，并在 `docs/history.md` 顶部加一行。没有别的记账处。

## 1. 项目是什么

- 驱动**夸克网盘桌面客户端**的 CLI：客户端没有 CLI / 本地 HTTP API / 可用的 URL 协议；本工具用 **CDP** 读页面，并直调渲染层内部（Redux store / IPC / React handler）——**不模拟鼠标、不抢焦点**。
- 运行本体：`src/cdp-bridge.js`（主入口：启动 / 状态 / 下载 / 异步等待 / 通知 / 通用 dispatch+IPC）、`src/cdp-nav.js`（转存的内容 / 子文件夹浏览）、`search`（全盘搜索）与 `src/cdp-ops.js` 等页面脚本，Node ≥ 22，零 npm 依赖；启动器在 `cmd/`。
- **运行时只有 Node**：原生层 `quarkctl.py`（Python + ctypes）已于 2026-10-19 删除；别再引入 Python / ctypes。机器相关配置全走环境变量（`QUARK_CLIENT_EXE` / `QUARK_DOWNLOAD_DIR` / `QUARK_JOB_DIR` / `CDP_HOST` / `CDP_PORT`）；客户端 exe 默认自动发现；**代码里禁止写绝对路径**（工具会被整体移动）；换机先 `doctor`。

## 2. 目录约定（硬规则）

```
quark-cli/
├─ AGENTS.md                       规则 + 地图
├─ README.md                       人读的完整记录（背景 / 用法 / 历史）
├─ src/                            运行本体（cdp-bridge.js / cdp-ops.js / cdp-*.js）
├─ downloads/                      默认下载落点（运行时生成，gitignore）
├─ cmd/                            固定入口启动器（.cmd，只用 Node）
├─ docs/                           spec / operations / status / history
└─ test/
   ├─ scripts/                     一次性 CDP 驱动脚本（早期实验）
   └─ lab/                         注入页面的 JS 探针（配合 src/cdp-eval-file.js）
```
1. **根目录只放 AGENTS.md / README.md + 目录。** 运行本体进 `src/`，规则进本文件，事实进 `docs/`，一次性脚本进 `test/`。
2. `cmd/` 只放固定入口启动器；新入口先想能不能并入现有子命令，不能才加 `.cmd`。
3. 一次性实验进 `test/scripts/`（Node 脚本）或 `test/lab/`（页面内 JS 片段）；确认长期有用再提升到 `src/`。
4. 运行时垃圾：`tmp/quark-jobs/`（job/log）、调试截图——用后删，不建目录收容（`tmp/` 已被 gitignore）。
5. 这棵树是最小骨架，不是上限。新建根目录必须：写清为什么放不进现成目录 → 登记进上面的树（带一句用途）→ 同类只许一个。`misc/` `temp/` `tmp/` `backup/` 不建。

## 3. 领域硬规则（最重要）

1. **控制通路优先级**：① `src/cdp-bridge.js` 直调 store / IPC / React handler（下载已实测无需鼠标、无需焦点）；② CDP 输入事件（`src/cdp-ops.js`）用于确实需要指针的页面操作。原生点击 / 焦点兜底已随 Python 一起删除。
2. **CDP 输入前置顶**：搜索 / 勾选 / 快捷键前先 `node src/cdp-ops.js bring-front`；`hasFocus=false` 时输入会被吞。
3. **下载落点与判据**：默认落到 `<工具>/downloads`（不要写到仓库根 / 用户目录；要换显式 `--save-path`）；成功 = 任务 `status=FINISH` 且文件字节数匹配。保存成功 = `转存的内容` 刷新后出现条目。
4. **长任务走异步**：`download --async` + 后台 `wait`（进程退出即完成 / 提醒），不要让 agent 前台阻塞轮询。
5. **通知**：Quark 的完成通知默认关，先 `notify-enable`；`wait` 抓通知窗文本，抓不到仍按任务状态收尾。
6. **失败要归因**：新增 / 修改子命令必须打印状态行；job 文件保留 `state` / `file` / `notification` 证据，不要静默失败。

## 4. 交付口径

- 一次性产物放 `test/` 或系统临时目录、**不入库**；成功基线写 `README.md` + `docs/history.md` 一行，不新开副本。
- 便携底线：不新增 npm/pip 依赖；路径只用 `__dirname` 派生 / 环境变量 / 自动发现，**禁止绝对路径**；文档不依赖 monorepo 私有路径。

