# Agent Note: quark-cli 删除 Python/ctypes 原生层，收敛为 Node-only

Status: implemented

## Problem

`tools/quark-cli` 原本是双运行时：Node 侧（`cdp-ops.js` / `cdp-bridge.js`，CDP 网页层）与 Python 侧（`quarkctl.py`，Win32/ctypes 原生层：窗口枚举、坐标点击、SendInput、PostMessage、GDI 截图），另有 `cmd/quarkctl.cmd` 解释器启动器。

2026-10-19 的无鼠标接管（见 [cdp-bridge 笔记](../feature/2026-10-19-quark-cdp-bridge-takeover.md)）证明日常闭环——启动客户端、读状态、下载、异步等待、抓 Quark 通知、分享转存——全部可以只走 CDP + Redux store + IPC 完成，不需要原生窗口或合成输入。此时 Python 层只剩两个代价：

1. **便携性被砍半**：用户要求整个目录能发给任意 agent / 另一台电脑直接使用；多一个 Python 运行时就要多一次安装与路径排障（本机历史上还有 Microsoft Store python 占位符问题）。
2. **文档与配置漂移**：README / AGENTS / docs 长期同时描述两套命令与两套坐标/焦点语义，主入口不突出；`QUARK_PYTHON` / ctypes 说明对纯 CLI 用户是噪声。

用户明确要求"去掉 ctypes 和 python，只依赖 Node"。

## Decision

**删除原生层，工具收敛为 Node-only，日常流程全部由 `cdp-bridge.js` + `cdp-ops.js` 承担。**

1. 删除 `tools/quark-cli/quarkctl.py` 与 `tools/quark-cli/cmd/quarkctl.cmd`（git 历史保留）。
2. `cmd/e2e-share-pdf.cmd` 改 Node-only：用 `cdp-bridge.js launch --force --url` 启动，后续 `cdp-ops.js` 完成分享读取 / 勾选 / 保存 / 核验；不再调用 Python。
3. 删除 docs/README/AGENTS 中的 Python、ctypes、`QUARK_PYTHON`、原生坐标 / 焦点 / 窗口 / 截图命令；`docs/spec.md` 去掉原生窗口事实表与 ctypes 表；`docs/operations.md` 去掉 19 个子命令表；`README.md` 重写为 Node-only 快速开始。
4. 原生层提供的能力按"丢弃"处理：窗口枚举 / 几何 / 前台判定、坐标点击与键鼠注入、`PostMessage` 关窗、`SetWindowPos`、GDI 截图 / 黑屏检测。需要截图时改用 CDP `Page.captureScreenshot`（未内置，按需加）。
5. 运行时依赖只剩 Node ≥ 22（零 npm 依赖）+ 同版本夸克客户端；配置只保留 `QUARK_CLIENT_EXE` / `QUARK_JOB_DIR` / `CDP_HOST` / `CDP_PORT`。

## Verification

- `tools/quark-cli` 下已无 `.py` 文件；`node --check` 全部 JS 通过；`npm run verify-notes` 三线全绿。
- 全目录复制到仓库外（`%TEMP%\quark-cli-portable\quark-cli`）后：`node cdp-bridge.js doctor` → `ok:true`、6 页面、登录态、通知开关、版本 6.6.7.727；`launch --force` 1 秒后 CDP 有页面、6 秒后登录态恢复；异步下载 JPG 1,048,183 B 完成且通知窗被抓到。
- 分享转存脚本 `cmd\e2e-share-pdf.cmd` 已无 Python 调用（静态检查 `findstr` 无 `python` / `quarkctl.py` 命中）。

## Alternatives considered

- **保留 Python 为可选原生层（不删只藏）**：最强理由是将来万一需要窗口截图 / 坐标点击还能用，删掉就不可逆。否决原因：用户明确要求只依赖 Node；保留意味着文档、路径配置、安装说明都得持续维护两套，而原生层在 2026-09-18 的实测里恰恰是最不可靠的一层（动作栏点击全部无效），继续留着只会误导下一个人。
- **把原生层用 Node 原生扩展（ffi-napi / node-gyp）重写**：最强理由是保持单运行时又能保留窗口/输入能力。否决原因：会引入 npm 原生依赖与编译工具链（违反"零依赖、整目录拷走"），维护成本高于收益；真正需要窗口操作时不如直接用 PowerShell / CDP。
- **改成 Python-only（删除 Node）**：最强理由是原生层本来就是 Python，能少一个运行时。否决原因：Python 标准库没有 WebSocket 客户端，要在 `urllib` 上手写 CDP 握手与帧解析，代码量和脆弱性都更大；Node ≥22 内置 fetch/WebSocket，Node-only 才是低成本单边方案。
- **保留 GDI 截图并用 Node 调 PowerShell 截图**：最强理由是补上"看不见窗口"的诊断能力。否决原因：CDP 已有 `Page.captureScreenshot`（视口截图），PowerShell 截图还得处理会话/黑屏分支；当前无此需求，真需要时按 CDP 方案加。

## Consequences

- **收益**：单运行时（Node ≥ 22），整目录可拷给任意 agent / 电脑；安装与排障面减半；文档只描述一套命令与语义；`e2e-share-pdf.cmd` 也变成纯 Node。
- **代价**：原生窗口枚举 / 几何 / 前台判定、坐标点击与键鼠注入、`PostMessage` 关窗、`SetWindowPos`、GDI 截图全部消失；如果将来 CDP 或 store 接口被客户端封掉，没有原生兜底层可退。原生层的历史行为只能从 git 历史与旧笔记里找。
- **未覆盖**：动作栏按钮的合成输入问题从未解决（只是被绕过）；原生层删除不影响该结论。截图 / 窗口诊断需求未实现 Node 替代。
- **与旧笔记的关系**：2026-09-18 的 [quark CLI 设计笔记](../feature/2026-09-18-quark-client-cli-driver.md) 记录了原生层决策，现已被本笔记部分取代（Node 侧 CDP 仍是当前实现）。
