# AGENTS.md — quark-cli（quarkctl）

> 先读完本文件再动文件。规则优先于个人习惯。细节不在这里，按地图去读。
> **接手第一件事**：读 `docs/status.md`（做到哪了）和 `docs/operations.md`（怎么操作）各一遍。

## 0. 地图：要干什么 → 读哪个

| 要做什么 | 读这个 | 读多少 |
|---|---|---|
| 了解项目、目录规则、领域硬规则 | 本文件 | 全文 |
| 查事实：路径 / 端口 / 窗口识别 / 坐标 / 数据库 / 渲染层接口 | `docs/spec.md` | 全文 |
| 查操作：CDP 命令 / quarkctl 子命令 / 端到端配方 | `docs/operations.md` | 对应那节 |
| 开工前看进度、环境台账、已知现象 | `docs/status.md` | 全文 |
| 查某天改了什么、产物在哪 | `docs/history.md` | 前 10 行 |
| 看完整实验记录、分层边界、成功基线 | `README.md` | 只读对应节 |
| 查设计依据与取舍（跨工具笔记，仅 monorepo 内） | `../../.agents/notes/` | 相关那篇 |

**改完东西要做两件事**：更新 `docs/status.md`，并在 `docs/history.md` 顶部加一行。没有别的记账处。

## 1. 项目是什么

- 驱动**夸克网盘桌面客户端**的 CLI：客户端没有 CLI / 本地 HTTP API / 可用的 URL 协议，只能驱动窗口；本工具分两层——`quarkctl.py`（Win32 原生层）与 `cdp-ops.js`（Chromium 网页层，CDP），每步打印机器可读状态行。
- 运行本体：`cdp-bridge.js` / `cdp-ops.js` 等（Node ≥ 22，零依赖，**只用 Node 即可启动 / 状态 / 下载 / 等待 / 通知**）；`quarkctl.py`（Python 3，纯 ctypes）只做原生窗口 / 鼠标兜底，可完全不装。启动器在 `cmd/`。
- 不可替代、不能覆盖：客户端路径 / 解释器 / 任务目录 / CDP 端点都是 per-machine 配置（`QUARK_CLIENT_EXE` / `QUARK_PYTHON` / `QUARK_JOB_DIR` / `CDP_HOST` / `CDP_PORT`；旧名 `CYBERBOSS_*` 兼容）；客户端当前可在 agent 会话启动 + CDP 可用（2026-10-19 重验）；**换机器 / 升级客户端后用 `doctor` 先验**。工具零 npm/pip 依赖，整个目录可单独拷走给任何 agent 用。

## 2. 目录约定（硬规则）

```
quark-cli/
├─ quarkctl.py / cdp-*.js          运行本体，根目录只放能跑的东西 + 文档
├─ AGENTS.md                       规则 + 地图
├─ README.md                       人读的完整记录（背景 / 实验 / 结论）
├─ cmd/                            固定入口启动器（.cmd），按环境变量找解释器
├─ docs/                           spec / operations / status / history
└─ test/
   ├─ scripts/                     一次性 CDP 驱动脚本（早期实验）
   └─ lab/                         注入页面的 JS 探针（配合 cdp-eval-file.js）
```

1. **根目录只放运行本体 + AGENTS.md + README.md。** 规则进本文件，事实进 `docs/`，一次性脚本进 `test/`。
2. `cmd/` 只放固定入口启动器；新入口先想能不能并入现有子命令，不能才加 `.cmd`。
3. 一次性实验进 `test/scripts/`（Node 脚本）或 `test/lab/`（页面内 JS 片段）；确认长期有用再提升到根目录。
4. 临时垃圾：`__pycache__/`、`shot.png`、调试截图——见到就删，不建目录收容（`__pycache__/` 已被 gitignore）。
5. 这棵树是最小骨架，不是上限。新建根目录必须：写清为什么放不进现成目录 → 登记进上面的树（带一句用途）→ 同类只许一个。`misc/` `temp/` `tmp/` `backup/` 不建。

## 3. 领域硬规则（最重要）

1. **坐标**：`click` / `clickwin` 的 `--x/--y` 是**目标窗口客户区坐标**，不是屏幕坐标；`client_origin ≠ (0,0)` 时先算偏移。
2. **输入前置顶**：任何会输入的动作（搜索 / 勾选 / 快捷键）前，先 `quarkctl.py focus` + `cdp-ops.js bring-front`；否则微信等抢前台，`hasFocus=false`，输入被吞。
3. **控制通路优先级**：① `cdp-bridge.js` 直调渲染层内部（Redux store / IPC / React handler）——**下载已实测无需鼠标、无需焦点**；② CDP 输入事件（`cdp-ops.js`）用于确实需要指针的页面操作；③ 原生点击 / 焦点类命令（`quarkctl.py click` / `picker`）只作兜底。动作栏按钮本身仍点不动，但不要再为下载去求人点。
4. **成功判据**：保存成功 = `转存的内容` 刷新后出现条目（分享窗不一定关闭）；下载成功 = `download.db` 出现任务行 + 下载目录落地文件。
5. **会话约束**：隔离栈已退场；2026-10-19 重验客户端在 agent 会话（Windows Session 8）可驱动、CDP 9222 可用。输入前仍需 `focus` + `bring-front`（窗口可能在屏幕外）；禁止 spawn `tasklist` / `schtasks` 等控制台子进程（会弹终端），进程外用 `taskkill`、进程内用窗口枚举。
6. **失败要归因**：新增 / 修改子命令必须打印状态行；**长任务用 `download --async` + 后台 `wait`**（完成时后台任务退出即提醒），不要让 agent 前台阻塞轮询。

## 4. 交付口径

- 一次性产物（截图、临时 JSON）放 `test/` 或系统临时目录，**不入库**；截图类文件用后即删。
- 需要长期留存的成功基线写进 `README.md` 对应节，并在 `docs/history.md` 留一行，不新开副本。
- 客户端 UI 常量都是**实测值**；改它们时同步 `docs/spec.md` 并注明日期与证据。便携底线：不新增 npm/pip 依赖，机器相关配置只走环境变量，文档不依赖 monorepo 私有路径（跨仓库笔记只作参考）。
