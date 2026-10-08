# Agent Note: WeFlow 装在非默认目录时，服务脚本认不出端口属主

Status: implemented

## Problem

2026-10-08 重启时 `Cyberboss-Full-Restart.bat` 连续三次失败，每次都是同一条：

```
local WeFlow API port 5031 has an unverifiable owner; local services were left running
```

现象与排查顺序（两次误判都记下来，避免重走）：

1. 先怀疑权限。非提权 PowerShell 5.1 下 `Get-NetTCPConnection` 直接抛"拒绝访问"，看起来完全吻合。提权后**仍然报同一句**，说明不是权限。
2. 用脚本自己的函数在提权上下文里逐步打印（`tmp/probe-weflow-owner-elevated.ps1`），第 7 步 `Test-WeFlowOwnsApiPort` 返回 `False`，而第 5 步给出真凶：

```
listener pid = 13172   path = 'D:\Tools\WeFlow\WeFlow.exe'
expected path          = 'C:\Users\79388\AppData\Local\Programs\WeFlow\WeFlow.exe'
```

3. 根因：`Get-WeFlowExecutablePath`（`scripts/cyberboss-service.ps1`）只读 `CYBERBOSS_WEFLOW_EXE`，读不到就回退到 `%LOCALAPPDATA%\Programs\WeFlow\WeFlow.exe`。这台机器上 WeFlow 被挪到了 `D:\Tools\WeFlow\`，而 `.env` 里从来**没有**配过这个键。于是"端口属主 == 期望路径"这条身份校验永远不可能成立。

提权后第 6 步的功能探测（`/api/v1/health` + 带 token 的 `/api/v1/messages`）其实是 `True`，但它只在**读不到 listener 的 ExecutablePath** 时才会被当作身份证明；这里路径读得到、只是不匹配，函数在第 659 行直接 `return $false`，根本走不到功能探测那条兜底。

## Decision

`.env` 增加一条：

```
CYBERBOSS_WEFLOW_EXE=D:\Tools\WeFlow\WeFlow.exe
```

`Get-WeFlowExecutablePath` 已是"配置优先、默认兜底"的形状，所以这是配置问题而不是代码缺陷——不改脚本。同时该变量不止影响这一处校验：`Get-WeFlowProcesses` 也用它枚举进程，错的值意味着重启时**既停不掉也起不来** WeFlow。

## Alternatives considered

- **改脚本，让路径不匹配时退回到功能探测**：最强理由是它更健壮，机器上 WeFlow 换目录不会再让重启整个卡死，而"端口应答本项目鉴权 API"本来就是比路径更强的身份证明。否决原因：绕过了路径这道校验就等于放弃了"这端口上跑的确实是 WeFlow 而不是别的程序"的确认——它是停止/启动 WeFlow 的前置条件；而且本次是**配置缺失**，不是脚本缺陷，修数据比放宽校验正确。
- **把 WeFlow 装回默认目录**：最强理由是与脚本默认值一致、零配置，别的工具（含 watchog、隔离会话脚本）若也硬编码过默认路径就一起恢复正常。否决原因：用户把它放在 D 盘是有意的（C 盘安装目录已不存在），为迁就一个默认值搬动一个正在运行的服务，风险与工作量都更大。
- **只在命令行临时传环境变量**：最强理由是零持久化、零文件改动。否决原因：服务与看门狗由计划任务拉起，不会继承我 shell 的环境变量，下次重启原样复现。

## Consequences

- 收益：`Cyberboss-Full-Restart.bat` 通过前置校验并完成重启（2026-10-08 16:36 实测，`Cyberboss started successfully`，Bridge `running PID 5872`、WeFlow API `OK`、WeFlow UIA `running PID 25080`）；WeFlow 的停止/启动路径同时被修好，之后的重启不会再卡在这一步。
- 代价：`.env` 多了一个**机器相关**的绝对路径（`D:\Tools\WeFlow\WeFlow.exe`）。换机器或再次挪动 WeFlow 时必须同步改这一行，否则重启会以同一句话失败。旧 `.env` 备份在 `.env.bak-weflow-exe-20261008-1635`。
- 未覆盖：其它硬编码 WeFlow 默认安装路径的地方（看门狗、隔离会话脚本）没有逐个核对；本次只证明了服务脚本这一条路径。若同类故障在别处复现，先查同一个键。

## Testing

- 提权探针（`tmp/probe-weflow-owner-elevated.ps1`，逐函数打印 + transcript 落盘）复现了 `False`，改 `.env` 后同一路径比对为 `True`。
- 真机：`Cyberboss-Full-Restart.bat` 全流程走通并输出启动摘要；`~/.cyberboss/pending-inbound.json` 被新进程改写为 `"version": 7` 且条目带 `priority` / `skipQuietWindow` 字段。
