# Agent Note: quark-cli 去掉硬编码路径，支持整体移动

Status: implemented

## Problem

用户要把 `tools/quark-cli` 整体移动到别的位置/别的电脑直接使用。审计后发现三处硬编码 / 机器绑定：

1. `src/cdp-bridge.js` 的 `launch` 把客户端路径写死为 `D:\Tools\QuarkCloudDrive\quark_cloud_drive.exe`；
2. `cmd/quark-share-save.cmd` 里也有同样的绝对路径兜底；
3. 文档（spec / status / README）里出现 `D:\Tools\...`、`C:\Users\79388`、`D:\Projects\cyberboss` 等本机路径，照文档操作换机就会踩空。

## Decision

**代码与操作文档中不再出现任何绝对路径；客户端 exe 走自动发现，其余路径一律相对工具目录或环境变量。**

1. `findClientExe()` 发现链（按成本从低到高）：`QUARK_CLIENT_EXE` / `CYBERBOSS_QUARK_EXE` → 运行中的 `quark_cloud_drive.exe`（`Get-Process`）→ 注册表 App Paths（HKCU/HKLM）→ 开始菜单 `.lnk` 目标 → 固定盘根目录下一层的 `QuarkCloudDrive\quark_cloud_drive.exe` / `Programs\QuarkCloudDrive\quark_cloud_drive.exe` → 常见 env 派生目录（Program Files / LOCALAPPDATA / APPDATA）。仍可用 `--exe` / `QUARK_CLIENT_EXE` 显式指定。
2. `cmd/quark-share-save.cmd` 重写为 Node-only：用 `cdp-bridge.js launch --force --url`，不再自己拼 exe 路径。
3. `doctor` 输出 `clientExe: {exe, source}`，换机时可直接看到发现结果。
4. 文档里的机器路径改为 `<工具目录>` / `<解压目录>` / PATH / 自动发现；测试用的临时路径（`D:\tmp\dl`）从 code 注释与 README 移除。
5. job / 下载 / 启动脚本路径都从 `__dirname` 派生，工具移动后自然跟着走。

## Verification

- 全目录静态扫描绝对路径：`[A-Za-z]:\`、`C:\Users`、`D:\Projects`、`D:\Tools`、`C:\Program Files` → **0 命中**（排除 test/ 历史实验脚本）。
- 把工具拷到 `%TEMP%\quark-moved-test\quark-cli`（仓库外）后：`doctor` 返回 `clientExe={D:\Tools\..., running-process}`、`saveDir`/`jobDir` 都在拷贝目录下；不传 `--save-path` 下载 JPG → 1,048,183 B 落到 `<拷贝>/downloads`；`wait` 正常完成。
- 先 `taskkill` 停掉客户端，再跑 `doctor`：`clientExe.source=shortcut-or-drive-scan`（开始菜单/盘扫发现）；随后 `launch` 成功以 WMI 启动客户端（1.1 秒后 CDP 有页面）。
- `cmd\quark-share-save.cmd` 无参数时打印 usage，不再依赖任何安装路径。
- `node --check` / `npm run verify-notes` 通过。

## Alternatives considered

- **强制要求 `QUARK_CLIENT_EXE`**：最强理由是零探测逻辑、行为绝对确定。否决原因：工具要能"拷过去直接用"；每次换机都先设环境变量对 agent 不友好，且用户要求的是不硬编码，不是增加配置。
- **保留一个"常见安装路径"字面量兜底**：最强理由是简单一行。否决原因：这正是用户要删除的东西；写死 D:\Tools 只对这台机器有效，换机就错。
- **把客户端一起打包/内嵌**：最强理由是彻底自包含。否决原因：客户端是用户自己安装、需登录、会升级的第三方程序；打包既不现实也违反授权。
- **只查注册表**：最强理由是最权威。否决原因：实测这台机器客户端没有写 App Paths / Uninstall 项；只查注册表会失败。
- **全盘递归搜 `quark_cloud_drive.exe`**：最强理由是必找到。否决原因：大硬盘全扫太慢；限定"开始菜单快捷方式 + 固定盘根下一层 + env 常见目录"已覆盖常见安装位置，失败时还有显式 `--exe`。

## Consequences

- **收益**：目录可整体移动/分发；代码与文档 0 绝对路径；换机先 `doctor` 就能看到客户端发现来源；启动器不再需要维护机器路径。
- **代价**：冷启动（客户端未运行且非标准安装）时，发现链最后会做一次浅盘扫描，最多几十秒；只发生在 `launch` 且客户端未运行的时候。非标准深层安装目录仍可能找不到，需要 `--exe` / 环境变量。
- **遗留**：历史笔记（`.agents/notes/` 旧篇）与 `test/` 早期实验脚本里仍有当时的机器路径，那是历史记录，不影响当前工具；本工具的 docs 已清理。
