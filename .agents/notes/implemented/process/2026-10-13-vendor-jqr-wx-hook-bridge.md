# Agent Note: 引入 jqr（wx_hook_bridge）—— 私人微信 hook 桥仓库

Status: implemented

## Problem

本会话手搓了七次"进程内改写微信发送内容"的实验，全部被服务端反证（见 [mars 任务层方案（否决）](../../rejected/architecture/2026-10-12-weixin-mars-task-self-send.md)）。要判断"hook 发送"这条路在别的实现里是否已经成立，需要一个可读、可编译、可复现的现成工程作对照。

用户给出 `https://github.com/ssq123123/jqr` 并要求：确认是否可用、拉取到当前项目。本笔记记录这件事的结论与落盘方式。

## Decision

**把 `ssq123123/jqr` 作为 vendored 仓库拉到 `tools/jqr`，并在 `.gitignore` 里排除。**

达到这个决定的两个事实：

1. **可用性**：`https://api.github.com/repos/ssq123123/jqr` 匿名访问返回 **404**，该账号的公开仓库列表里也没有 `jqr` ⇒ 这是**私有库**；本机 `git clone` 用已存凭据可以正常拉取（实测 `clone_exit=0`，HEAD `9ffad30d5035f0fd88979145583c90fee92c69fe`，38.2 MB / 1352 文件）。
2. **相关性**：它的 `wx_hook_bridge/` 正是本会话苦攻未果的"写侧 hook"路线——原生 C DLL 注入微信进程内收发消息，Python 侧做注入与文件队列桥。

## What it is

`tools/jqr` 顶层：`.claude/`、`.codex/`、`openspec/`、`wx_hook_bridge/`。

`wx_hook_bridge/`（关键部分）：

| 目录 | 内容 |
| --- | --- |
| `native/wx_hook_bridge` | 原生 C DLL 源码（`xmake.lua`、`src/include/*.h`：`wx_bridge_a8key_task.h`、`wx_bridge_account_info.h`、`wx_bridge_anti_revoke.h` …），另含 `native/weixin_fts_tokenizer` |
| `python/inject` | 进程查找、编译、注入 |
| `python/message`、`python/tools` | 消息规范化 / 引用 / Finder 载荷、文件队列与 HTTP CLI |
| `docs/` | `api.md`（45 KB）、`features.md`、`native-architecture.md`、`quick-start.md`、`realtime-transport.md`、`structure.md` 等 |
| `examples/send_text.ps1` | 写 `bridge/outbox/next.txt`（`seq \t type \t wxid \t content`，type 1 = send_text），轮询 `bridge/control/result_<seq>.json` 取结果 |

README 自述能力：注入后在微信进程内**收消息（Hook `DoAddMsg`）、发消息、转发、朋友圈、群管理、红包/转账相关、防撤回**。

## Alternatives considered

1. **只读文档、不落盘仓库**：私有库每次都要重新 clone，且改不动；落盘成 vendored 目录才能编译与试验。已否决。
2. **作为 git submodule 引入**：私有库作 submodule 会让所有 clone 者（含 CI、无凭据环境）直接失败；本仓库对 `tools/Seep-Reverse-Lab` 等前例一律用"`.gitignore` + 注释里的重装命令"，保持一致。已否决。
3. **放到 `tools/` 之外（如根目录 `jqr/`）**：会让仓库根更乱，且与既有 vendored 约定不一致。已否决。
4. **直接把它接进 cyberboss 的发送路径（替换零前台发送）**：本次只做"取回来 + 归档"，是否接入要看它在本机版本（微信 4.1.11.55）上能否编译、注入、发消息成功——那是独立一步，需要新笔记与新证据。暂不做。

## Consequences

**收益**

- 本机有了一个**成品级**的微信 hook 桥（含源码与文档），而本会话手搓的 A/B/3a 七次尝试全部被服务端反证（见 [mars 任务层方案（否决）](../../rejected/architecture/2026-10-12-weixin-mars-task-self-send.md)）。它给出的路径是"DLL 注入 + 进程内调用客户端自身发送"，与我们失败的"改字节/改内存"路线不同类。
- `docs/api.md` + `examples/send_text.ps1` 直接可读，能快速判断它适配的微信版本与调用约定。

**代价 / 风险**

- 38.2 MB / 1352 文件的第三方代码树进入工作区（已 `.gitignore`，不进版本库）。
- **私有库**：换机/换人 clone 会 404，必须先把凭据配好；`.gitignore` 注释里已写明这点。
- 它是可注入 DLL 的工程，**在生产微信上编译注入前必须先确认版本匹配**（README 面向微信 PC；本机是 4.1.11.55，而 `wx-basic-bridge` 那个仓库的说明写的是 4.1.9.23，版本差异需要核对）。
- 未在本项目内做任何代码审计与安全评估；引用它做任何实验前应先在隔离环境验证。

## 复现

```powershell
git clone https://github.com/ssq123123/jqr.git tools/jqr     # 需要该私有库的凭据
git -C tools/jqr log --oneline -1                            # 期望 9ffad30
Get-Content tools/jqr/wx_hook_bridge/README.md               # 能力总览
Get-Content tools/jqr/wx_hook_bridge/docs/quick-start.md     # 编译 + 注入步骤
```
