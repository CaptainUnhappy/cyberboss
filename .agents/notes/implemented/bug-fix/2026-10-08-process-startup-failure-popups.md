# Agent Note: git.exe / node.exe 的 0xc0000142 弹窗来自 DSH Windows ACL 沙箱

Status: implemented

## Problem

**现象**：用户反复报"弹出错误提示窗口，git 和 node"。`System` 日志（Provider `Application Popup`，Id 26）给出原文：

```
Application popup: git.exe  - Application Error : 应用程序无法正常启动(0xc0000142)。请单击"确定"关闭应用程序。
Application popup: node.exe - Application Error : 应用程序无法正常启动(0xc0000142)。请单击"确定"关闭应用程序。
```

2026-10-08 当天共 **32 条**（按消息里的 `<name>.exe` 分组：`node.exe` 25、`git.exe` 6、`powershell.exe` 1；其中 5 条来源是本次排查自造的探针夹具，见下文"自我污染"）：`16:32:51` powershell.exe×1、`16:38:53/58` node.exe×4、`16:45:25/33/34` git.exe×4、`17:11:56` git.exe×2、`17:13:25–17:14:12` node.exe×6、`17:17:48/18:00` node.exe×2、`17:32:28 + 17:37:01/13/25/37` 探针×5、`17:43:44` node.exe×1、`17:48:56`×2、`17:51:16`、`17:52:15`、`17:52:28` node.exe×5。

**决定性相关性**：最后五条（`17:48:56`–`17:52:28`）全部落在**工具调用期间**；而 `17:53:59` 起的一个 20 秒空闲窗口与之后两次主动对照调用，弹窗计数均为 **0**。也就是说弹窗只在"agent 正在起子进程"时出现，空闲时绝不出现。更早的 `git.exe` 弹窗也与工作区里 `tmp/div-ahead.txt`、`tmp/div-behind.txt`、`tmp/branch-app.js`（`16:45:25–34` 生成）同秒。

**根因（本机安装可直接读到）**：DSH 在 Windows 上的 `workspace-write` 权限模式把每个工具子进程放进 **Windows ACL 沙箱**——复制调用者令牌为 `WRITE_RESTRICTED` 受限令牌，再用 `CreateProcessAsUserW` 起子进程。本机全局安装 `@deepseek-ai/dsh@0.1.5-rc.1`（工作区依赖同版本），其沙箱包 `@deepseek-ai/dsh-sandbox-windows-acl@0.1.5-rc.2` 在两个地方白纸黑字记录了这件事：

- `lib/types-DuU3lSVe.js:886` — `console isolation is unavailable — children share the host console (CREATE_NO_WINDOW / CREATE_NEW_CONSOLE children die with STATUS_DLL_INIT_FAILED under the restriction)`
- 同文件 `:680` — `early DLL init dies with 0xC0000142 and CNG (\Device\CNG write trustee — pwsh crashes 0xE0434352) fails without them`（"them" 指限制列表里必须保留的 logon SID + EVERYONE）

**`0xc0000142` = `STATUS_DLL_INIT_FAILED`**：进程已创建，但在初始化阶段失败。在受限令牌下，`node.exe` / `git.exe` 的早期 DLL 初始化会失败，于是加载器弹出这个模态框。DSH 的 Windows 兼容性文档也把 `children share the host console` 列为该后端**已知且刻意接受**的边界。

**为什么"反复"**：每一次经过沙箱的工具调用都会新起 `pwsh`/`git`/`node` 子进程，所以失败是**按调用次数**抽样的，不是按时间。危险在于这个框是**模态**的：它阻塞创建它的进程直到被点掉，无人值守时会把工具链本身卡死（本笔记的排查过程就实测到了这一点——一次无抑制的对照实验把驱动脚本整整卡死 3 分钟）。

**不做的后果**：用户桌面上持续出现必须人工点掉的框；一次 `[tool] pwsh` 调用失败会被当成"工具坏了"，而真因在权限模式的进程创建路径上，任何在 git/node 侧的修补都不会有效。

## Decision

**这是上游（DSH Windows ACL 沙箱）的缺陷，不是 cyberboss 的缺陷；本仓库不改 `node_modules`、不引入本地补丁。现场以切换权限模式规避，正式修复等上游发版。**

**已采纳的规避（2026-10-08 17:48–17:53 实测有效）**：会话权限模式从 `workspace-write` 切到 `danger-full-access`。判据在 DSH 自己的代码里：

- `@deepseek-ai/dsh-pwsh-sandbox/lib/index.js:154` → `if (mode === "danger-full-access") return { ... }`（exec 路径，不包装 runner）
- 同文件 `:187` → `if (mode === "danger-full-access") return super.start(spec)`（start 路径，不包装 runner）

即该模式下沙箱 runner 被整体绕开，`CreateProcessAsUserW` + 受限令牌这条进程创建路径不再参与工具调用。实测切换后工具调用中弹窗归零（见 Verification）。

**代价必须先说清**：`danger-full-access` 意味着工具子进程不再有写隔离——它可以写工作区之外的任何调用者可写位置。本机 `~/.dsh/profiles/desktop/cordis.yml:160` 把该预设定义为 `sandbox: danger-full-access` + `approval: never`，也就是**同时关掉了审批**。这是一次有意的安全边界降级，换取桌面不再被模态框打扰；上行条件是"无人值守时工具链不能被框卡死"。

**切换的生效条件（踩过的坑）**：`cordis.yml:134` 的 `mode` 与 `:148` 的 approval policy 都读 `process.env.DSH_PERMISSION_MODE ?? 'workspace-write'`。本机该环境变量在进程级、用户级、机器级**都不存在**，所以它只能靠**运行时会话策略**覆盖（用户本次就是这么切的）。若要用环境变量方式固化，必须在**启动 DSH 之前**设置：

```powershell
[Environment]::SetEnvironmentVariable('DSH_PERMISSION_MODE','danger-full-access','User')
```

然后**完全退出并重启** DSH 桌面应用（该变量在进程启动时被读取一次）。只改配置不重启不生效。

**观察到的过渡窗口（未解释，留作线索）**：切换前后的 `17:48:56 / 17:51:16 / 17:52:15 / 17:52:28` 仍有 4 条 `node.exe` 弹窗落在工具调用期间；之后 `17:53:59` 起的空闲窗口与两次主动对照调用均为 0。所以"模式切换"与"弹窗停止"的因果关系在时间上成立，但**过渡期那 4 条没能归因**——可能是切换生效前的残余调用，也可能是另一条独立路径。这是本笔记明确留下的未闭合点。

1. **修补点不在本仓库。** 上游缺的是 `CreateProcessAsUserW` 的 `STARTUPINFOW` 里 `STARTF_USESHOWWINDOW | SW_HIDE`（保留受限令牌需要的控制台分配，只要求初始隐藏）。落在全局 `node_modules` 上——升级即丢、且污染安装。
2. **本仓库唯一的 DSH 侧接口是配置。** `cordis.yml:134` 的模式选择由用户掌握；本次已切到 `danger-full-access`。
3. **cyberboss 自身起的进程不受此影响。** `src/**` 的 14 处 spawn 全部带 `windowsHide: true`，且由服务脚本直接拉起的 node 主桥没有走沙箱（`17:14:51` 那次重启的 node 起来并持续服务到 17:18+）。弹窗与 bridge 的健康状况无关。
4. **回访信号**：① DSH 发布包含上述 `STARTUPINFOW` 修复的版本后，可把模式切回 `workspace-write` 并复测《Verification》里的判据，以恢复写隔离；② 若过渡期那 4 条弹窗在 `danger-full-access` 下重新出现，说明还有第二条独立路径，本笔记的归属结论需要重开。

**排查中已被否掉的假设（连同否掉的方式，防止重走）**：

| 假设 | 否掉它的证据 |
|---|---|
| git/node 装坏了 | 同一会话 `node --version` → `v24.14.1`、`git --version` → `2.50.1.windows.1`，均退出 0 |
| IFEO / AppInit_DLLs 劫持 | `Image File Execution Options` 无 `node.exe`/`git.exe` 条目；`AppInit_DLLs` 空且 `LoadAppInit_DLLs=0` |
| 桌面堆配置被改小 | `SharedSection=1024,20480,768` 为正常默认值 |
| 系统虚拟内存耗尽 | 相关弹窗（`7/28`）是另一类事件；当天 24 条全是 `0xc0000142`，且可用内存 1.4–1.9 GB 并非零 |
| `SEM_FAILCRITICALERRORS`(0x0001) 能压掉框 | **实测否掉**，见下 |

**`SEM_FAILCRITICALERRORS` 的实测（负结果，最重要的一条）**：写了确定性失败夹具（`DllImport` 一个不存在的 DLL，必然 `STATUS_DLL_INIT_FAILED`），四种组合各跑一次，比较 `Application Popup` 计数：

| 组合 | 进程被阻塞 | 弹窗数 |
|---|---|---|
| 不抑制（对照） | 是 | 1 |
| 失败进程内自设抑制 | 是 | 1 |
| 父进程设抑制、子进程继承 | 是 | 1 |
| 不抑制（对照，验证源仍活跃） | 是 | 1 |

四例全部照弹，且四例全部**因模态框而无法退出**（10 秒超时后强杀）。所以：① 系统错误模式不是抑制手段，别照它改代码；② **超时+强杀**必须是任何此类实验的默认收尾，否则脚本会被框钉死。

**自我污染（必须记）**：该实验本身在这台机器上新增了 **5 条弹窗**（`17:32:28`、`17:37:01/13/25/37`，来源 `popup-probe-fixture.exe`），就是用户随后看到的"又出现新的弹窗"。夹具与驱动脚本已从 `tmp/` 删除、探针进程已强杀。**结论：排查 0xc0000142 时不要在用户正在使用的桌面上反复起会失败的进程**——每一步都在给用户加框。

## Alternatives considered

- **改全局 `node_modules` 里沙箱包的 `STARTUPINFOW` 编码（补 `STARTF_USESHOWWINDOW + SW_HIDE`）** —— 最强理由：这是真正修掉弹窗的那一处，且改动只有两个常量，社区已验证（`#1344`、`#1564`）。否决原因：全局安装是 `npm -g` 管理的共享产物，就地打补丁会在下次 `npm update` 时静默丢失，且没有任何机制提醒；本仓库无法把"全局 node_modules 被改过"表达成可校验的事实。正确的落点是上游发版。
- **把权限模式切到 `danger-full-access`** —— 最强理由：让工具子进程不再走受限令牌，弹窗消失，且不需要改任何文件。**此项实际被采纳**（见 Decision），所以它同时是"已选方案"；留在本节是为了记录它当时的代价讨论：这是用放弃写隔离换取桌面安静。
- **设 `HKLM\SOFTWARE\Microsoft\Windows\Windows Error Reporting\DontShowUI = 1`** —— 最强理由：一行注册表全局生效，连 `CreateProcessAsUserW` 的框一起压掉，不需要 DSH 发版。否决原因：机器级、跨项目，等于替主机上所有软件关掉崩溃提示；且需要管理员权限。方案本身有效，但应当由用户在"知情且愿意承担全局影响"时自行决定，而不是由仓库文档默许。
- **把 bridge 的启动方式改成不经过沙箱（例如从可见终端启动 DSH）** —— 最强理由：DSH 文档明确建议在正式修复前"从可见终端托管的 DSH 进程运行受影响的工作流"，成本极低。否决原因：不能作为本仓库的默认——本项目的使用形态就是桌面 GUI，要求用户每次都用终端启动会把常态化路径改成例外路径；记录下来作为可用的人工规避即可。
- **什么都不记** —— 最强理由：缺陷在上游，本仓库没有任何代码改动，按"纯机械改动不写笔记"的红线可以跳过。否决原因：这次排查走了 5 条死路（其中 4 条要读系统日志和注册表才能否掉），并且实测否掉了一个看起来最合理的修复方向；不记，下一个人会把这 5 条重跑一遍，还会再给用户加一批弹窗。

## Consequences

- **收益**：弹窗有了归属（DSH 工具调用的进程创建路径，受限令牌沙箱是主嫌）与可复现的判据，不再是"git/node 又坏了"；`SEM_FAILCRITICALERRORS` 这条死路被钉死，连带"模态框会阻塞创建者、实验必须带超时强杀"这条操作纪律。
- **收益**：切换权限模式后实测弹窗归零，桌面不再被模态框打扰；cyberboss 侧未被改动，省下一次注定无效的改动。
- **代价与已知上限**：代价是**放弃工具子进程的写隔离，并同时关掉审批**（`cordis.yml:160`）。这是安全边界的实质降级，不是免费的开关。
- **代价与已知上限**：过渡期那 4 条弹窗未能归因；本笔记的归属结论存在第二个未知路径的可能。若它们重新出现，须重开调查。
- **代价**：本笔记依赖"上游缺陷"这一外部事实，会随 DSH 版本漂移。回访信号已在 Decision 第 4 条写明。

## Verification

- **归属证据（本机可复读）**：`C:\Users\79388\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-sandbox-windows-acl\lib\types-DuU3lSVe.js` 第 680 与 886 行的两段注释，直接写明 `STATUS_DLL_INIT_FAILED` 与 "children share the host console"。
- **现象计数**：`Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Application Popup'; StartTime=(Get-Date).Date}`，按消息里的 `<name>.exe` 分组；2026-10-08 当天 32 条（`node.exe` 25 / `git.exe` 6 / `powershell.exe` 1），其中 5 条来源为已删除的探针夹具。
- **切换后归零（本次的验收判据）**：`danger-full-access` 生效后，一次 20 秒空闲窗口（`17:53:59.625 → 17:54:19.751`）内弹窗 **0** 条、新起 `node.exe` **0** 个；随后两次主动对照调用（`17:54:28`、`17:54:54`）各返回 `popups during this call: 0`。复现方式：在空闲窗口与工具调用窗口分别跑同一条 `Get-WinEvent ... StartTime=$t0` 计数。
- **沙箱绕开的代码判据**：`@deepseek-ai/dsh-pwsh-sandbox/lib/index.js:154` 与 `:187` 两处 `if (mode === "danger-full-access")` 分支，证明该模式下 runner 包装被跳过。
- **二进制健康**：`node --version` 与 `git --version` 退出码 0（同会话实测，见 Problem）。
- **抑制手段否证**：四组合实验全部 `popups=1` 且全部 `blocked=True`（见 Decision 表格）；夹具源码与驱动脚本为一次性产物，已删除，不留在仓库里。
- **回归基线**：本次改动**不含任何代码**（仅本笔记），因此不需要 JS 语法检查；`npm run verify-notes` 必须全绿。
