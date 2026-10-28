# Agent Note: 「美女」窗口的孤儿「处理中」——回声账本记了原文、整轮预算砍在 30 分钟

Status: implemented

## Problem

2026-10-14 操作者报告：「请检查历史对话，美女 中 多次未完成回复」。用读库器复核聊天（`python scripts/wechat-db-inbox-read.py --chat 美女 --limit 40`），"起了头没有下文"的位置共 5 处，分三类：

**一、机器人把自己的回复当成"同号人工输入"（2 处，且每次多行回复都会命中）**

| 时间（UTC） | 先发出 | 0-1 秒后 |
|---|---|---|
| 10:19:09 / 10:19:10 | 1225 字的多行总结 | 一条「处理中」 |
| 10:20:59 / 10:21:00 | 407 字的多行总结 | 一条「处理中」 |

根因是**[发送后端切桥](../feature/2026-10-13-wechat-bridge-send-backend.md) 时留下的记账口径不一致**：`sendWeChatBridgeText` 把调用方给的**原文**记进回声账本（`ledger.record(chat, content)`），而真正上线的是 `client.js` 里 `sanitizeField()` 折叠过换行/制表符的正文（协议是 `seq \t 1 \t wxid \t 正文`，正文里不能有换行）。读库器判定回声用的是 `ledger.matches(peer, 行文本)`，而 `SentLedger.matches` 是**逐字相等或前缀**（`src/integrations/wechat-cua/loop.js:53-62`）——折叠过的行和带换行的原文既不相等也互不为前缀，于是永远匹配不上。

后果链条与「处理中」这条纪律叠在一起：自己的回复被当成新入站 → 按纪律立刻回「处理中」→ 该轮内容是一条裸链接/裸资料，模型按收件语义输出 `{"action":"silent"}` → **回复没有，只留一条「处理中」**。10-13 那晚修的是"记进哪个账本、记哪几个键"，没修"记的是哪串字"。

**二、静默策略本身造成的孤儿（2 处）**

10:35:53 与 10:50:07，对方单独发来抖音分享链接（没有跟"总结"两个字），模型按 `~/.cyberboss/weixin-instructions.md` §2「单独发送的链接卡片、文件、语音 → 仅收件 → `{"action":"silent"}`」执行；但「处理中」是按到达即回执的纪律**先**发出去的（[到达即 ack](../feature/2026-10-03-late-original-image-upgrade.md)）。该会话的惯例一直是"链接 + 总结"，漏打两个字不代表没任务，于是两条链接都停在了「处理中」。

**三、整轮被超时砍断（1 处）**

05:07:13 聊天里出现 `❌ Request failed dsh request timed out: session/prompt`。该轮 04:31 起跑（抖音长视频：下载 ~120 MB + ffmpeg 抽音 + CPU faster-whisper 转写），36 分钟后撞上 ACP 的 30 分钟 `session/prompt` 预算（`DEFAULT_PROMPT_TIMEOUT_MS`），轮次被中断、答案丢失，直到对方重发才补上。

## Decision

1. **账本记"上线的那串字"**：`client.js` 把折叠函数导出为 `toWireText(value, label)`（`sanitizeField` 成为它的别名，行为不变），`sendWeChatBridgeText` 用它记账；键逻辑（会话标签 + 原始收件人）与原文入参都不动——`sendText` 内部折叠，两边仍走同一个函数。
2. **「美女」窗口不再对链接静默**：`weixin-instructions.md` §2 增加例外段（该窗口对方单独发来的链接一律当"总结这一条"），并修正 §2 结尾判断示例里的「只发一个链接：静默」。
3. **整轮预算 30 分钟 → 60 分钟**，并把它变成可调项：`CYBERBOSS_DSH_PROMPT_TIMEOUT_MS`（`config.dshPromptTimeoutMs` → `AcpRpcClient.promptTimeoutMs`，缺省仍走适配器默认）。
4. **现场补齐**：`tmp/send-meinv-backfill.js` 走桥（`sendWeChatBridgeText`，因此同样记账本）把两条缺的总结发进「美女」：秋栩不羁《建立识别风口的系统》（7 分 16 秒）与粥吴正旺《跟尚雯婕学习三个月攻克英语的方法》（51 秒）。

## Verification

- 新增单测 `test/wechat-bridge-client.test.js` → 「the echo ledger holds the WIRE text…」：用真 `SentLedger`，断言 outbox 里的正文是折叠后的串、折叠串 `matches` 为 `true`、原文 `matches` 为 `false`。该文件 9/9 绿。
- `npm run check` 绿。
- 现场补发：桥返回 `{"dispatched":true,"verified":true,"chat":"美女","message":"send_text ok"}`（seq 1791992138306 / 1791992138429）；读库复核 15:35:48 两条总结都在聊天里。
- 重启后**在线探针**（`scripts/cyberboss-service.ps1 -Mode Restart`，本地 09:50:30 起新进程 PID 8160）：15:57:10 往 filehelper 发一条 86 字、跨 3 行的自检，机器人 15:57:34 回了一条 115 字、**在线上被折叠成单行**的多行回复；读库复核聊天尾巴是 `[探针] → [处理中] → [回复]`，**回复之后再没有「处理中」**，同刻日志 `suppressed 2 → 4`（自己那行回复被回声账本认领，不再当作新入站）。修复前同形状必然在回复后 1 秒内多一条「处理中」（10:19:09 → 10:19:10 就是同一形状）。
- **进程外发送的已知限制**：补发脚本是**另一个 node 进程**发的，而回声账本是机器人进程内的内存对象（`SentLedger`，TTL 10 分钟），跨进程写不到 —— 所以那两条补发被旧进程当成"同号人工输入"回了一条「处理中」（美女 15:35:49，修复后仍会如此）。要彻底避免，只能让机器人自己在进程内发（或等过 `isStaleSelfManual` 的 15 分钟窗口）；本次没有为"进程外补发"造新通路。

## 复现

```sh
# 多行探针：修复后不应再出现回声「处理中」
node tmp/echo-fix-probe.js                 # 往 filehelper 发一条 3 行自检（进程外，会先被 ack 一次）
python scripts/wechat-db-inbox-read.py --chat filehelper --limit 4   # 期望：[探针] → [处理中] → [回复]，之后没有第二条 处理中

# 现场补发（美女窗口的两条总结）
node tmp/send-meinv-backfill.js --dry      # 只打印，不发送

# 单测
node --test test/wechat-bridge-client.test.js
```

## 运维坑（本次踩到，比修复本身更值得记）

**从 agent 会话里重启栈 = 把机器人挂在那次命令的作业对象里。** 本轮用 `cyberboss-service.ps1 -Mode Restart` 在 agent 会话里重启，机器人（PID 8160）跑得好好的 54 分钟；等那条后台命令自己收尾（exit=0，10:44:41）时，整棵进程树被一起收割 —— 机器人直接消失，日志停在 `polls=3810`，pid 文件留下 8160 这个死号。`shared-launch.js` 里的 `detached: true` + `unref()` **挡不住**作业对象级的收割（这正是旧笔记里"机器人栈必须由计划任务启动，不能从 agent 会话里 Start-Process"那条规则，本轮又验证了一次）。

恢复方式（以后照做）：

```powershell
# 一次性任务：动作跑在任务计划服务里，不属于任何 agent 会话
schtasks /create /tn "cyberboss-start-once" /tr "D:\Projects\cyberboss\tmp\svc-start-once.cmd" /sc once /st 23:59 /f
schtasks /run /tn "cyberboss-start-once"      # → Bridge PID 30700，10:46:23 起，入站正常轮询
schtasks /delete /tn "cyberboss-start-once" /f
```

2026-10-27 起，日常恢复改用常驻的 `Cyberboss-Console.bat`（计划任务 + 独立可见窗口 + 实时落盘日志），它满足同一条「动作必须跑在任务计划里、不属于任何 agent 会话」的约束，且不需要每次手工建/删一次性任务；见[服务控制台那篇](../process/2026-10-27-service-console-window-owned-by-task-scheduler.md)。上面的 `schtasks` 配方仍适用于无人值守场景，保留作为历史记录。

代价与判据：停机约 100 秒（10:44:41 → 10:46:23）；任务自身 `LastTaskResult=1` 属正常 —— 那是 `Assert-ServiceStartOutcome` 在 app-server/readyz 上判 DOWN（本项目 `dsh-acp` 不部署 app-server），**不代表机器人没起来**，判据要看 pid 文件 + 新 `cyberboss.service.*.out.log` 里的 `inbox enabled` 与 `inbox stats`。

## Alternatives considered

- **让 `SentLedger.matches` 先做空白归一（`\s+ → 空格`）再比。** 最强理由是它同时能救 CUA 路径上的同类漂移（CUA 比的是预览行，本来就截断）。否决原因：它改的是**判据**，会对"只是空格/换行不同"的任意行放行，等于把"操作员手打了几乎一样的话"也吞掉；而桥这一侧有一个权威答案（真正上线的那串字），记它更小也更准。
- **记账时改用 `client.sendText` 的返回值。** 否决原因：文件协议不回传正文（`localId` 都只敢留空），返回值里没有可记账的文本。
- **给静默轮补一条收尾语（例如「收到，先收着」）。** 最强理由是机械、覆盖所有窗口，不依赖模型。否决原因：大号资料窗口本来就设计成"安静收下"，凭空多一句机器人发言是新的噪音；而且它没解决语义问题（谁该回、回什么），只是把"没有下文"换成"一句没用的下文"。先修语义。
- **把整轮预算直接调到很长或去掉。** 否决原因：ACP 一个会话同时只允许一个 prompt，长任务本来就会占住会话；去掉预算会让失败从"36 分钟报错"变成"几小时没有任何响应"，对方更没法判断。

## Consequences

- 收益：多行回复不再自问自答，「处理中」不再成串孤儿；「美女」窗口的链接会直接出总结；长视频总结不会再被 30 分钟砍断；整轮预算从此可调（装到 `.env` 注释里）。
- 代价：回声账本现在与**上网文本**绑定；任何绕过 `sendWeChatBridgeText`、自己往 outbox 写行的调用方，必须自己保证记账串与折叠后的正文一致（已在 `toWireText` 的注释里写明）。
- 未做：大号资料窗口里"回执后静默"仍是设计行为，没加收尾语；`reply-obligations.json` 里累计的 `attentionRequired`（含历史 `delivery_uncertain`）没有清理，属于另一条线。
