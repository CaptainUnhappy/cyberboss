# Agent Note: 卡住的待处理入站每次启动被重放（2026-10-08 消息循环）

Status: implemented

## Problem

**现象**：2026-10-08 16:36 服务重启后，用户的微信里出现"消息循环"：同一条 `[test] 服务已重启完成，这是一条验证消息 …`、`处理中`、`REPAIR_OK_… 收到，服务正常` 被反复重发，用户手动关掉微信止损。

**真值**：`~/.cyberboss/pending-inbound.json` 里躺着 **6 条 2026-10-05/10-06 的条目** —— 两轮维修验证（`[test]` 触发 + `处理中` + `REPAIR_OK` 回复），全部 acknowledged 但从未 dispatch 成功，于是永远停在 pending；**每次启动都会重放它们**，把旧回执与旧回复重新发一遍。

**为什么从未 dispatch 成功**：UIA 桥在桌面前台被占用时拒绝打字（`desktop input is active or unavailable: idle=0s, required=300s`），而操作者就坐在机器前 —— 这是常见状态，不是故障。`recordDispatchFailure` 用 15s 基数、上限 15min 的指数退避重试，但**没有任何放弃条件**，条目因此无限期留在队列里。

**放大因素**：`[test]` 回合会自动回三条时间戳（见 [首条入站立即回执](../feature/2026-09-29-inbound-ack-first-message-only.md) 与 [回执收集窗](2026-09-29-inbound-ack-collection-window.md)），一次验证就产生 6 行进出；这些行又是"同号人工输入"（`direction=outgoing`、`origin: self_manual`），外观上正是"自己跟自己说话"。

**结论**：这不是传输层重复投递，而是**队列没有"过期"这个概念**。

## Decision

`PendingInboundStore` 新增启动清扫 `pruneStaleMessages()`：把 `receivedAt` 早于 `maxPendingAgeMs` 的待处理条目**退役进 `completed`**，而不是继续留在队列里。默认 `DEFAULT_MAX_PENDING_AGE_MS` = 6 小时；传 0 关闭清扫。

- **为什么退役进 `completed` 而不是删掉**：`completed` 是"这条源消息已被处理"的唯一权威 —— `isCompletedPendingInbound` 在回执与派发之前都查它（`src/core/app.js:1564`、`:2310`），所以退役同时给出**永久去重**：同一条源消息不会被 ack 或 dispatch 第二次，队列无论怎么从游标重建都回不来。
- **为什么是显式方法而不是塞进 `load()`**：读文件不该有静默丢行的副作用（69 处"重启后仍在"的测试用刻意很旧的 fixture，语义会被整体改写），而且清扫是关于"放弃哪些活"的策略，不是解析文件的一部分。调用点在 `CyberbossApp` 构造时、取内存快照之前（`src/core/app.js:176-190`），命中时打印 `pending inbound: retired N stale message(s) older than 360m ids=…`。
- **配置**：`CYBERBOSS_PENDING_INBOUND_MAX_AGE_MS`（默认值从 store 导入，避免两处漂移），见 `src/core/config.js:44`。
- **边界**：`receivedAt` 解析不出来的条目一律保留 —— 年龄未知时，静默丢掉不可分类的活是更坏的错误。
- **TTL 取值**：6h 是 dispatch 重试上限（15min）的 24 倍，正常在飞、只是被前台占用挡住的活不会被清扫；而跨天重放的旧条目会被清掉。

## Verification

- **真机清理（事发当天）**：`node tmp/drop-stale-pending-inbound.js --apply` 用同一套 store API 退役了那 6 条，`pending` 6 → 0，备份 `~/.cyberboss/pending-inbound.json.bak-stale-loop-2026-10-08T08-41-02-093Z`。
- **同一事故的第二处积压**：`deferred-system-replies.json` 里还压着 **8 条 16:38–16:39 生成的回复**（循环期间产出，含一条重新生成的 `REPAIR_OK_20261005T…`）；它们会在下次启动时一次性发进用户会话。已备份并清空（`.bak-loop-2026-10-08T08-46-36-037Z`）。清理它们是止损的一部分，但它们**不是**队列重放的产物，而是重放触发的模型输出 —— 队列修复本身不会阻止"启动时补发一批陈旧回复"。
- **现场处置**：停掉机器人进程，并禁用 `Cyberboss Heartbeat Watchdog`（否则它会在修好之前把进程再拉起来重放旧队列）。恢复服务前必须把这两件事复原。
- **测试**：`node --test test/pending-inbound-store.test.js` 主检出 43/43、`cua-portable-v2` 工作树 40/40 全绿；新增 2 例覆盖"老化条目被退役 + 退役后不可复活 + 年龄未知的保留"与"`maxPendingAgeMs: 0` 关闭清扫"。
- **端到端回归**：`npm run e2e:stale-replay`（= `test/pending-inbound-stale-replay-e2e.test.js`，两处检出同一份，4 例全绿）不走 store 单测，而是走真实链路：真实 `readConfig()` → 真实 `new CyberbossApp(config)`（启动清扫就在构造里）→ 真实 `handlePreparedMessage` 去重闸门。断言四件事：① 用真机复原的 6 条事故条目（含 `[test]` 触发 / `处理中` / `REPAIR_OK` 标记回复）重启后队列为空、6 个 id 全部进 `completed`；② 把这 6 条**同源消息**再喂进真实入站入口，派发次数为 0（这就是"不再重放"的端到端判据）；③ 同期一条未见过的新消息仍能到达派发（清扫没把闸门焊死）；④ 第二次重启 `lastPrunedStale.count === 0`，且 `CYBERBOSS_PENDING_INBOUND_MAX_AGE_MS=0` 时旧行为保留、默认值等于 6h。启动日志在测试里直接可见：`pending inbound: retired 6 stale message(s) older than 360m ids=…`。
- **全量套件基线**：`node --test "test/**/*.test.js"` 主检出 870 例 / 13 失败；这 13 例在**未改动的 HEAD 快照**（`git worktree add --detach` 出的干净树）上逐一同名复现，全部落在 sticker/claudecode/timeline/adhd-style/watchdog 这些与本次改动无关的文件里。判"改动是否引入回归"时先拿这个基线比，别把这 13 例算到本次修复头上。
- **为什么两处都改**：这两个检出各自跑过服务（09:25 的启动来自 `cua-portable-v2` 的 wechat-db 栈，16:36 的启动来自本检出的 weflow 栈），谁的 `bin/cyberboss.js` 起来取决于启动方式；修复只落一处等于留下一半的复发面。两处改动内容一致（工作树那份没有 `!` 优先级功能，故少了 `refreshQuietWindowSkip` 一行）。

## 同一个循环的第二个头：游标积压的自发行（同日二次修复）

**第二个头（2026-10-08 17:12 现场复现）**：重启后 db 入站游标落后约 35 分钟，把**我们自己的 8 行发出行**（136–143，全是「处理中」/回复）当新入站投递（日志 `delivered talker=… lagMs=2100000`）。这些行已超过账本 `DEFAULT_UNCERTAIN_MATCH_WINDOW_MS`（15 分钟）的归因窗，于是**不再被认领为回声** → `origin: self_manual` → 机器人把它们当"操作员在账号里手打的字"，回了自己，又刷出 3 条「处理中」（144–146）。

**Decision**：db 入站新增**陈旧自发行闸门**。未认领（`!echo`）的**发出行**，若其自身时间戳比 `selfManualMaxAgeMs`（默认 = 账本归因窗 15 分钟，`CYBERBOSS_SELF_MANUAL_MAX_AGE_MS` 可覆盖，0 关闭）更旧，则**不入站**：标记 seen、计入 `stats.skippedStaleSelfManual`、打一行 `dropped stale self-sent row`。

- 为什么用年龄而不是更聪明的判据：能区分"我们的模型输出"和"用户此刻手打"的唯一可用信号就是时间——两者的形状完全一样，账本又恰好在 15 分钟后不再作证。真正的手打输入在几秒内就被轮询看到，所以年龄判据不会伤到它。
- 为什么只对**发出行**生效：对方的消息无论多旧都是要答的（有专门用例守着）。
- 代价：机器人停机超过 15 分钟期间，用户在同一账号里手打的话不会被追答（当作陈旧残留丢掉）。这是有意的取舍，且在 17:14 的第二轮启动里被实测为"零新行"。

**现场处置（第二次）**：停进程 → 退役队列里 7 条残留（进 `completed`）→ 游标已无未消费的自发行（`tmp/skip-db-inbox-backlog.js` 干跑 `wouldSkip: 0`）→ 再次启动，75 秒后队列 0 / deferred 0 / 三个会话最新 localId 不变。

**测试**：`test/wechat-db-inbox.test.js` 新增 4 例（35 分钟前未认领的自发行被丢 + 计入 stats + 标记 seen 不再重试；10 秒前的手打输入照常入站；6 小时前的**对方**消息照常入站；`selfManualMaxAgeMs: 0` 保留旧行为），并把原有 `self_manual` 用例改成"新鲜时间戳"——那条用例本来用 2026-09 的固定时间戳，正是本次要消灭的形状。28/28 全绿。

**已知缺口**：只改了**正在跑的** wechat-db 栈。旧 WeFlow/UIA 栈的自发行归因在 `src/core/app.js:1402`（`origin: "self_manual"`），同一缺陷在那儿仍然存在；那套栈当前没在跑，改它要连带改它 4500 行的入站测试，留作后续（需要时按同一判据加闸门）。

## 验证/通知的目标：机器人账号自己的同号会话（2026-10-09 落地）

用户两次要求把重启验证/通知发到**机器人账号自己的会话**，而不是他的大号对话（第一次 2026-10-08，第二次 2026-10-09 —— 那次是因为我把传输从退役的 8776 桥搬到 CUA 时**只改了"怎么发"、没改"发给谁"**，`repair-verify.js` 仍硬读 `CYBERBOSS_WEFLOW_INBOX_CHAT`，于是又往大号刷了一遍）。

**Decision**：目标改为独立配置，并把本机的默认意图写清：

```sh
CYBERBOSS_REPAIR_VERIFY_CHAT=wxid_ty69l7hjiqt012   # 当前登录账号（Ally）自己的会话
CYBERBOSS_REPAIR_VERIFY_DISPLAY_NAME=Ally
CYBERBOSS_REPAIR_VERIFY_CUA_LABEL=Ally             # CUA 按标签开会话
```

`scripts/repair-verify.js` 读这两个键，缺省回落到 `CYBERBOSS_WEFLOW_INBOX_CHAT/_DISPLAY_NAME`（没设这两键的部署行为不变）；`scripts/repair-dispatch.js` 里给维修工的契约文字同步改成"发到机器人账号自己的同号会话，不要再发到大号"。

**真机验证（2026-10-09 18:01）**：`node scripts/repair-verify.js --force` → `exit=0`，报告 `{ok:true, transport:"wechat-cua", talker:"wxid_ty69l7hjiqt012", contact:"Ally"}`；自聊里依次出现 `localId 2` 触发、`3` 处理中、`4` 回复（`服务重启验证收到，一切正常。REPAIR_OK_…`）；**大号会话最新两行仍是 181/182（本次未触碰）**。

**为什么当初标注的风险这次可以接受**：自聊里 `senderId == talker == 账号自己`，账本归因确实比普通会话弱；但 ① 触发本身**不写账本**（`shared-account-send` 保持"账本不认领的发出行"语义），机器人仍按同号人工输入回答；② 机器人的回复由通道适配器写账本（talker 保持 wxid），并且有 15 分钟的同文本归因兜底；③ 真正防重放的是这次事故修的两道闸门（6h 老化清扫 + `isStaleSelfManual`），而不是目标会话的选择。**代价**：`CYBERBOSS_WECHAT_DB_INBOX_CHATS` 必须包含自聊（`wxid_ty69l7hjiqt012`），也就是说用户在这个会话里手打的字会被机器人当作指令回答 —— 这正是"同号"自检想要的，但要知道它现在是这个语义。

**未做**：看门狗重启通知的目标键（`CYBERBOSS_WATCHDOG_NOTIFY_CHAT/_DISPLAY_NAME`）已改指自聊，但那条通道的"已送达"判据仍绑数字行号，CUA 下会留 `uncertain_pending`（见 [自检工具迁到 CUA 传输](../process/2026-10-09-self-check-tools-move-to-cua-transport.md)）。

## Alternatives considered

- **只在 `load()` 里顺手丢掉过期条目**：代码最少，但把"读"变成"写 + 丢数据"，所有重启存活测试会以"消息消失"的方式失败，调用方也再无法解释一条消息为什么不见了。否决。
- **给每条消息加重试上限（attempt cap）**：判据比年龄"精确"，但 `dispatchAttemptCount` 挂在 **scope** 上、不是每条消息上；要么改落盘格式（per-message 计数 + 迁移），要么用 scope 计数器误伤刚进来的新消息。改格式的代价大于收益，年龄判据只需要一个时间戳。
- **保留重放、只把重放变安静（重放时不再发回执）**：能止住"处理中"刷屏，但旧回复仍会重发，而且工作永远不会被放弃 —— 队列里永远躺着 10-05 的条目。治标。
- **不动队列，改桥的 idle 门槛（`required=300s` 调小）**：那会动到"不抢用户前台"这条核心保护（见 [UIA 发送串行化](2026-09-29-uia-send-serialization.md)），为一个队列缺陷去放松发送纪律，方向反了。
- **不修，靠"记得手动清"**：今天就是靠手动清的，而清理脚本本身还要先读完 store 才知道该清什么；把同一个判断写进代码是一次性的。

## Consequences

- 收益：卡住的入站不再无限期重放；因为退役进 `completed`，同一条源消息不会被"清掉又重放"。
- 收益：默认 TTL 远大于重试上限，正常在飞的活不会被清扫；发生清扫时有日志说明退役了哪些 id。
- 代价：一条确实想处理、但前台连续 6 小时没空闲的消息最终会被**静默放弃**（不会有回复），只能靠日志回溯 —— 这是有意的取舍（无限重放比放弃更糟），但它确实丢活。
- 代价：清扫是显式调用；将来若有新 caller 自己构造 store 而忘了调用它，就仍然带着今天的缺陷（默认参数已带 6h，但得有人调）。
- 代价：`completed` 因退役而增长，受 `maxCompleted` 与 24h 保留约束，不会无限增长。

## 相关

- [异常时唤醒固定维修工会话](../process/2026-09-18-watchdog-repair-session-handoff.md) —— 这套 `[test]` 验证的出处，也是这次被重放的 6 条消息的来源。
- [weflow.exe 路径挡住服务重启](2026-10-08-weflow-exe-path-blocks-service-restart.md) —— 事发前那次重启的修复，重启正是触发重放的时机。
