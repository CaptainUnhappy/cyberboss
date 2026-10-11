# Agent Note: 「美女」会话未进新通道 —— 通道迁移遗漏的入站/出站名单补全

Status: implemented

## Problem

2026-10-11 11:42，用户在「美女」（`wxid_6r2qv9w2hgth22`，通讯录备注"美女"、昵称 `.`）会话发来两条消息（抖音分享 + "总结"），bot 完全无反应。这不是"处理慢"：消息从未进入管线，日志里连一行读取记录都没有。

根因是 10-08～10-10 两轮通道迁移（出站 WeFlow 桥 → Cua；入站 → 微信 DB 直读）时，**白名单没有完整搬迁**：

| 名单 | 内容 |
|---|---|
| `CYBERBOSS_WEFLOW_ALLOWED_TALKERS`（旧，已退役） | 5 项：柳毓琳、**美女**、Azzy、Ally、filehelper |
| `CYBERBOSS_WECHAT_DB_INBOX_CHATS`（现入站） | 4 项，**漏了 `wxid_6r2qv9w2hgth22`** |
| `CYBERBOSS_WECHAT_CUA_ALLOW_PEERS`（现出站白名单） | 4 项，**漏了"美女"** |
| `CYBERBOSS_CUA_CHAT_BY_TALKER`（现出站标签映射） | 4 项，**漏了"美女=美女"** |

DB 直读的订阅范围 = `wechatDbInboxChats`（`src/integrations/wechat-db/inbox.js` 每轮只 snapshots 这些会话，见 [DB 直读入站](../feature/2026-10-03-wechat-db-inbound.md)），名单外会话的消息**既不交付也不计 suppressed** —— 从系统视角看它不存在，"为什么没回复"在日志里没有任何痕迹（这是最花时间的部分：必须先证明"没读"而不是"读了没回"）。

## Decision

`.env` 三处补齐（备份 `.env.bak-meinv-rejoin-20261011-120050`），三者语义独立、必须同时满足：

1. `CYBERBOSS_WECHAT_DB_INBOX_CHATS += wxid_6r2qv9w2hgth22` —— 入站读取范围；
2. `CYBERBOSS_WECHAT_CUA_ALLOW_PEERS += 美女` —— 出站回应白名单（与 `CHAT_BY_TALKER` 由 doctor 的 `probeWeChatCua` 做一致性检查：每个 peer 都要有一条映射，缺就报 `missing-chat-mapping`）；
3. `CYBERBOSS_CUA_CHAT_BY_TALKER += 美女=美女` —— CUA 按**会话标签**打开会话，缺映射硬失败（见 [CUA 写侧闭环](../feature/2026-10-01-cua-wechat-write-loop.md)）。

12:01 经 `cyberboss-service.ps1 -Mode Restart` 重启生效（`.env` 只在进程启动时读取）。

**标签取"美女"（备注名），不取"."（昵称）。** 2026-09-28 曾实测该 talker 在 WeFlow 通讯录里 displayName/nickname 是 `.`、写"美女"会被桥的 `exact_contact` 校验拒绝（见 [同名 canary 坑](2026-09-28-duplicate-env-keys-killed-heartbeat-repair.md)）——那是 WeFlow 桥时代的约束。DB 直读 + CUA 时代：会话列表显示名 = 备注（"美女"），CUA 按"美女"搜索/打开/发送已验证可用（同日 12:03 的"处理中"即按此 label 送达）。

## Verification

- 重启日志：`wechat-db inbox enabled chats=[…5 项…]`（含 `wxid_6r2qv9w2hgth22`）。
- 迟到交付（lag ≈ 20 分钟）：`delivered talker=wxid_6r2qv9w2hgth22 localId=2/3`；10-07 的旧 outgoing 行被 `isStaleSelfManual` 正确丢弃（`dropped stale self-sent row … localId=1`），没有重放。
- 12:03:09「处理中」落到「美女」窗口（读 DB 复核）+ `inbound acknowledged`；err 日志 `cua send slow chat=美女`（label 生效的直接证据）。
- 处理链继续：bot 自行下载抖音视频（60MB mp4 → 8 分钟音频）并以 faster-whisper large-v3-turbo 在 CPU 上转写，随后生成总结回复。

## 排查坑（防重犯）

- **用 `pwsh ... | Select-Object -Last N` 跑 `cyberboss-service.ps1` 会"假死"**：控制器脚本本身早已完成，但 bot 进程继承了外层管道的 stdout 句柄，`Select-Object` 等不到 EOF、命令永不返回。不要据此判失败或重复重启——启动结果看 `.cyberboss\cyberboss.service.<stamp>.out.log`，或把输出落盘文件。
- "没回复"第一刀先切开三态：**没读到（名单外）/ 读到了没交付（suppressed / deferred）/ 交付了没发送（CUA / 账本）**。DB 入站的 suppressed/deferred 计数不会为名单外会话增加，别拿计数为零当"没有消息"。

## Alternatives considered

- **只诊断、不改配置**：用户发"总结"本就是在等结果；修复是 3 行配置 + 一次常规重启，风险与收益不对称。否决"等用户自己改"。
- **用 CUA 截图读侧（`ENABLE_WECHAT_CUA_INBOX=true`）接待"美女"**：与现行"DB 直读比截图更细"的架构分叉（同一会话被两条读侧读），且每轮变化都要一次前台点击。否决。
- **只往 `WEFLOW_ALLOWED_TALKERS` 里核对、不改现役名单**：那是退役通道的名单，没有任何读侧/写侧消费它。否决。
- **只加 `DB_INBOX_CHATS`，不加 CUA 两项**：消息会进管线，但回复在 `resolveChatLabel` 处因缺映射硬失败（doctor 也会报 `missing-chat-mapping`）——"能收不能答"比不收更糟。否决。

## Consequences

- 收益：第 5 个会话恢复服务；三个现役名单与旧 allowed-talkers 全集对齐，`ALLOW_PEERS` 上方"两个用户账号 + 自聊"的注释语义（柳毓琳、美女 是两个用户账号）真正成立。
- 代价：DB 轮询每轮多一个会话的 snapshot（实测 poll 45-117ms，无感）；「美女」的历史行按"迟到 incoming 一律交付"的规则会被处理一次（本例只有 11:42 两条，旧 outgoing 被 stale 闸门拦下）。
- 未做：三个名单之间还 **没有机械的完整性校验**（迁移后同类遗漏仍只能靠现象排查）。可考虑按 `WEFLOW_ALLOWED_TALKERS` 增加一个 doctor 检查项——本轮没做。
