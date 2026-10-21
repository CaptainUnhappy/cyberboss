# Agent Note: 「又未回复」——规则只在开会话时注入一次 + 开场白先说了话

Status: implemented

## Problem

2026-10-19 20:05（本地）操作者报告「为什么又遇到未回复」。查「美女」窗口（`wxid_6r2qv9w2hgth22`）：

| 时间（UTC） | 聊天里 |
|---|---|
| 16:05:29 | 对方发来抖音链接（繁星Una《美国股市巨大的雷！AI泡沫论？》） |
| 16:05:31 | 机器人「处理中」 |
| 16:05:48 | 机器人「好的，我来看一下这个视频」 |
| — | **没有任何总结，聊天到此为止** |

会话记录（`~/.dsh/sessions/--D-Projects-cyberboss-user-cyberboss--/4fbdb18e-…/session.v3.jsonl.zstd`，925 条）里这一轮（turn 19）的推理原文是：

> `Standalone link, no task → silent. It's 00:05, also quiet hours anyway.` → `{"action":"silent"}`

两个独立的原因叠在一起：

**一、规则只在"开会话"那一轮注入，之后永不重读。** `buildOpeningTurnText()` 只在 `opening`（新会话第一轮）时拼进 prompt；此后每一轮只有用户正文 + 记忆注入。「美女」会话生于 **2026-10-11**（见 [美女会话并入通道](2026-10-11-meinv-session-rejoin.md)），而「美女窗口单独发来的链接一律当任务」这条例外是 **2026-10-14** 才写进 `weixin-instructions.md` 的 —— 那个线程从出生起就没见过它。全文检索该会话记录：`「美女」会话也例外` 出现 **0 次**。也就是说，**上一次的修复对运行中的线程从未生效**，它一直按九月的规则跑。

**二、新加的开场白先说了话。** [`turn-intent.js`](../../../src/core/turn-intent.js) + `scheduleOpeningProgress()` 会在入站后约 2 秒先发一句「好的，我来看一下这个视频」（目的：别让用户只看到「处理中」）。这句是**承诺**，而它发生在模型决定之前；模型随后选择 `silent`，聊天就停在承诺上。以前最多吊一条「处理中」，现在是明确的"我去看了 → 没下文"。

## Decision

1. **规则跟着文件走**：`shared-instructions.js` 新增 `instructionVersionKey()`（`mtime:size`）；`dsh-acp` 每个 session 记 `{version, turns}`，在 **文件变了** 或 **距上次注入已 20 轮** 时，用 `buildOpeningTurnText()` 把整份规则重新拼进这一轮的 prompt。为什么还要按轮数兜底：长会话里开头的指令块会被上下文压缩挤掉，规则会"漂移"回去。
2. **承诺必须收口**：`stream-delivery.js` 新增 `closePromisedSilentTurn()`。当最终动作是 `silent`、而本轮**已经发过进度/开场白**（`progressCount > 0`）时，补一句收尾：「这条我先收着，要总结或分析的话说一声。」并且走正常回复通道（`sendReplyDelivery`），义务账本按"已送达"记录。**没说过话的静默回合维持原语义**（只收件、不发言）。

## Verification

- 单测：`test/stream-delivery.test.js` 44/44 绿，新增两条——「说过话再沉默会被收口」（断言 progress + 一条 plain_reply，且带义务幂等键）、「没说过话的沉默保持只收件」。
- `npm run check` 绿。
- 真机：19:09:14 起新实例（PID 43272，`bin\cyberboss.js start --checkin` + dsh 子进程）。filehelper 自检一轮后日志出现
  `dsh-acp re-injecting instructions session=3e46ce89-… version=1792328096094:15578 reason=file_changed`，
  机器人照常回了一条、回完没有多出「处理中」。这同时证明：**文件一改，长会话下一次入站就会重新读到规则**。
- 「美女」线程（`4fbdb18e-…`）的下一次入站同样会命中 `reason=file_changed`（它的诞生时间早于文件 mtime `2026-10-18 06:54`）。

## 运维坑（这次又踩了一遍，两次不同）

- **10-14**：从 agent 会话里 `cyberboss-service.ps1 -Mode Restart`，54 分钟后那条命令收尾，整棵树被作业对象收割，机器人凭空消失。
- **10-19**：先 `-Mode Restart`，新实例卡在 `bootstrap ok` 之前（只打出 shared-start 的三行 + 一个 dsh 子进程，之后没有任何日志）；改用任务计划跑同一个启动器，**同样卡住**。可用的是第三种：任务计划 → `Start-Process node bin\cyberboss.js start --checkin`（**绕过 shared-start.js**）。落地配方：

```powershell
schtasks /create /tn "cyberboss-start-detached" /tr "D:\Projects\cyberboss\tmp\svc-start-detached.cmd" /sc once /st 23:58 /f
schtasks /run /tn "cyberboss-start-detached"
# 任务本身会立刻回到 Ready，Start-Process 的子进程在任务结束后仍存活（实测：任务 19:09:12 结束，机器人 19:09:14 起一直活到写完这篇）
schtasks /delete /tn "cyberboss-start-detached" /f   # 删除不影响已在跑的实例
```

- 判据仍是：`~/.cyberboss/cyberboss.pid` + `C:\Users\79388\.cyberboss\cyberboss.direct.out.log` 里的 `bootstrap ok` 与 `inbox enabled`；`cyberboss-service.ps1 -Mode Status` 报的 `Readyz: DOWN` 是 app-server 未部署的既有噪音。

## Alternatives considered

- **只再改一遍 `weixin-instructions.md` 的措辞**：10-14 已经这么做过一次，对**已经存在**的线程完全无效——这正是本次事故的根因。否决。
- **删掉「美女」线程的绑定，让它下次重新开一个会话**（新会话必然带上最新规则）：能彻底洗掉旧规则，但会丢掉 19 轮上下文（之前总结过的视频、风格），而且要在运行中做绑定手术 + 重启。相比之下"按版本重注入"既保住上下文又能自动追平，否决。
- **每次入站都注入整份规则**：最省心，但 15.5 KB ≈ 5k token × 每轮，代价与收益不成比例。用"文件变了 or 20 轮"折中。
- **彻底关掉开场白（`scheduleOpeningProgress`）**：能消灭"承诺"，但也退回了「只看到处理中」的旧抱怨。否决。
- **所有静默回合都补收尾语**：会让大号资料窗口每次丢链接都多一句机器人发言，违背"安静收下"。只对"已经开口"的回合收口。

## Consequences

- 收益：规则改动从此**能落到运行中的会话**（文件一变、下一轮即生效），同类「改了规则却没生效」的事故不会再沉默发生；"我去看了"之后不会没有下文。
- 代价：文件变更后的那一轮会多付一次指令前缀（约 5k token）；每 20 轮一次兜底重注入；`silent` 回合在"已开口"时会多一条收尾语。
- 未做：`src/adapters/runtime/dsh/index.js`（非 acp 的 dsh 适配器）没有接版本重注入——生产只跑 `dsh-acp`；`/reread` 命令仍是手动兜底。另外 10-19 那次"任务计划跑 shared-start.js 卡在 bootstrap 前"没有查到根因，只记了可用的替代路径。
