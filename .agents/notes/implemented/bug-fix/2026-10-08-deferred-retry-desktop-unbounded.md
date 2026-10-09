# Agent Note: 延迟补发按通道分层——小号无限重试，官方保留 8 次；陈旧通道的条目改道

Status: implemented

## Problem

操作者的原话（2026-10-08）：**「为什么还是存在未自动发送消息呢 小号消息渠道不会被限制主动发送消息的(只有官方ilinkbot渠道才有限制) 请你修复」**。

真值在日志与队列里，两条独立成因：

1. **一个上限管两种通道。** [失败的回复自动重试](2026-09-18-deferred-reply-auto-retry.md) 给整个队列定了"单条最多 8 次、30s/1m/2m/5m 封顶，超过标记 `exhausted` 交人处理"。这个上限的出处是**官方通道**：它只能在对方消息打开的回复窗口里发，重试到窗口过期就必然失败。个人号没有窗口、随时能发，却继承了同一个上限。2026-10-08 的 CUA 栈日志里，10 条 09-30/10-02 的积压被逐条重试 8 次后 `givenUp=10`：
   ```
   [cyberboss] deferred retry failed sender=o9cq…@im.wechat count=10 requeued=0 givenUp=10:
                WeFlow bridge request failed: WeChat main window was not found
   ```
   之后它们只能等对方开口，以"上轮有一条回复当时没能发出去，现在补上"的形态出现——正是操作者说的"没自动发送"。
2. **条目会活得比它出生时的通道久。** 那 10 条的 `provider` 是 `weflow-uia`；而当天跑的是 CUA + 微信 DB 读库的部署，WeFlow UIA 桥根本不在（`WeFlow UIA bridge skipped`）。条目本身没写错，**路由过期了**——重试永远打在一个不存在的桥上。

附带一处同类前提：`primeDeferredRepliesForSender`（"下一条入站时补发"那条快路径）要求入站带 `contextToken` 才肯补发——那是官方通道的前提；桌面通道的遗留内容因此只有在对方下次恰好带着 token 时才被带出去。

## Decision

1. **上限按条目分层**：`DeferredReplyRetryScheduler` 新增 `maxAttemptsFor(entry)`（缺省仍是原来的固定上限，行为不变）。`app.js` 的接线是：桌面 provider（`weflow-uia` / `wechat-cua` / `wechat-db`）→ `Infinity`，其余（官方 / 无 provider）→ 8。退避节奏不动（30s/1m/2m/5m 封顶）。
2. **不能放弃的通道仍要出声**：新增 `onStillFailing(entry, attempts)`，在"capped 通道本该退休它"的那一次（第 8 次）为每条**只打一行**：`deferred reply still failing after 8 attempts id=… provider=… error=…`。没有这一行，一个连续宕机一小时的桌面通道在日志里和普通重试噪声长得一样（`exhausted` 对桌面条目再也不会出现，看门狗也没有任何东西盯着它）。
3. **陈旧路由在发送时改道**：`deliverDeferredReplyBatch` 里，若条目的桌面 provider 在**本进程**里不是活通道，就改走活的那条；CUA 启用时 CUA 就是这条桌面的写侧（它与 UIA 桥驱动同一个窗口，两个一起跑只会互抢前台），否则仍是 WeFlow 桥。每个条目只打一次 `deferred reply re-routed`。
4. **快路径不再要求 contextToken**：`primeDeferredRepliesForSender` 只要求 accountId + senderId；桌面遗留内容不再看官方通道的脸色。
5. **形态保持一致**：桌面批次继续用 `formatDeferredRepliesForRetry`（只拼正文，不带官方通道的"没能发出去 / ===== 上轮对话遗留内容 =====" 包装，见 [小号通道取消发送限制](../feature/2026-09-30-weixin-xiaohao-no-send-limits.md)）。

## Verification

- **离线（新增）**：`test/deferred-reply-retry-policy.test.js` 8 例全绿——小号条目连失 16 次仍每次回队、`exhausted` 不出现、`onGiveUp` 不被调用、`onStillFailing` 恰好一次；官方条目仍在第 8 次退休并留在队列里；**同一批里两种条目各按自己的上限处理**；`weflow-uia` 条目在 CUA 部署下改道 `wechat-cua`（且保留 talker 路由字段）；CUA 未启用时桥仍是桌面写侧；不带 token 的遗留内容会被 prime 出来；桌面批次不带官方包装。
- **反证**：把 `maxAttemptsFor` 换回固定上限，第一条测试立刻红（桌面条目在 8 次后 `givenUp`）。
- **既有回归**：`test/stream-delivery.test.js`（含"deterministic 失败才延迟、不确定绝不延迟"的正反例）、`test/deferred-reply-format.test.js`、`test/pending-inbound-store.test.js`、调度器自带自测（`node src/core/deferred-reply-retry-scheduler.js`）全绿；`npm run check` 与 `npm run verify-notes` 通过。
- **成因的原始证据**：`~/.cyberboss/cyberboss.service.20261008-092523.err.log`（CUA 栈）里的 `givenUp=10` 那一段；队列快照 `deferred-system-replies.json.bak-loop-2026-10-08T08-46-36-037Z`。

### 真机验收（2026-10-09）与它抓出的第三个缺陷

操作者要求端到端验收，于是预埋一条**出生通道已退役**（`provider: weflow-uia`）的条目再重启，让它走完整链路。live 输出（`cyberboss.service.20261009-140612.*`）：

```
[cyberboss] deferred retry re-armed senders=1
[cyberboss] deferred reply re-routed id=e2e-deferred:… from=weflow-uia to=wechat-cua
[cyberboss] deferred retry delivered sender=文件传输助手 count=1
```

改道与重试的接线因此是真的。但同一轮验收暴露了**第三个、更致命的一环**：

```
[cyberboss] cua send unconfirmed (treated as uncertain) chat=文件传输助手: the message box
             already holds unsent text (…); refusing to type over it
[cyberboss] deferred retry delivered sender=文件传输助手 count=1        ← 这句是假的
```

调度器把"有没有抛错"当作投递判据，而**只有官方通道会抛错**（HTTP 失败）；桌面 provider 返回的是驱动词汇（`dispatched` / `verified` / `uncertain`），于是 `dispatched: false` 的一次发送**安静地 resolve** → 调度器记 `delivered`、条目出队，而文字还躺在微信输入框里当草稿。**我加的"小号无限重试"因此根本没机会生效**——不是上限的问题，是"什么算成功"绑错了。

同批修法（`deliverDeferredReplyBatch`）：

- `dispatched !== true`（能证明没发出去）→ **抛错**，条目按原 `id` 回队并重新武装重试（`deliveryUncertain` 随结果保留，供上层区分）；
- `dispatched === true && verified !== true`（发出去了但没核实）→ 不重试（重试可能重复发送），但**不再静默**：打一行 `deferred retry dispatched but could not be verified`。

离线回归：`test/deferred-reply-retry-policy.test.js` 从 8 例扩到 11 例（新增"没发出去必须变成失败"、"发出了但未核实不进队但要出声"、"已核实仍是成功"）。

**曾经开着的一条（2026-10-09 已修）**：草稿为什么会留在输入框。当时的直接原因是**进程在这次发送与下一次尝试之间被重启**，而"这段文字是我打的"只在**发送判定之后**才落盘（`cua-unsent-text.json` 当时是空的），重启后它变成"未知文本"，守卫按设计拒绝覆盖 → 这个会话从此发不出东西，只能人工清理（`scripts/cua-rescue-draft.js <聊天> --clear`）。修法：把落盘提前到**文字落进输入框的那一刻**，并在输入框放行文字（`ok` 或 `boxEmpty`）时立刻删掉记录；详见 [CUA 驱动微信写侧闭环](../feature/2026-10-01-cua-wechat-write-loop.md) §8c 第 1 条的 2026-10-09 补充（含真机 34 次采样证据与回归测试）。

### 同日第二处：流层的送达判据（`dispatched` 优先于"预览确认"）

真机复验真实对端会话时又发现：**同一批明明已经落到聊天里的回复，义务账本仍记 `failed / delivery_uncertain`**（14:46、14:49 两条），而直接从微信库读出的聊天记录里清清楚楚有它们（`[me] 处理中` / `[me] 【进度】…` / `[me] 找到了，而且是真的…`）。原因是流层的送达判据要求 `verified === true`，而 `verified` 只来自**预览行**——长回复的预览常常确认不到，于是"已送达"被写成"不确定失败"：账本骗人（操作者读成"机器人没发"），而且它永远不会被重试（其实也不需要）。

改法（`src/core/stream-delivery.js`）：**`dispatched === true` 即算送达**——桌面通道的 `dispatched` 就是"输入框放行了文字"，CUA 下等于消息已经在聊天里（本轮用微信库的行做了独立核对）；`verified` 降级为质量信号，缺失时打一行 `reply dispatched but the preview row did not confirm it; recorded as delivered`。`dispatched:false` 仍然走失败/延迟那条路（有测试从两侧锁死，防止把"没发出去"洗成"已送达"）。

离线：`test/stream-delivery.test.js` +2 例（42 例全绿），受影响三套 67 例全绿。

### 验收结论（2026-10-09 收尾）

四项端到端验收全部通过，都在当前活着的那个栈上重跑过：

| 验收项 | 结果 | 现场证据（节选） |
|---|---|---|
| CUA 写侧闭环 | PASS | `VERDICT: closed loop OK (read -> decide -> send -> verify)`；`verify=preview row: "CUA-LOOP-…"`；自己的回声被抑制 |
| 前台动作后归还焦点 | PASS | `25856 → 13888 → 25856`，激活 250ms / 188ms，两次都在 1000ms 预算内：`VERDICT: focus returned` |
| 延迟补发：重臂→改道→重试送达 | PASS | `re-armed senders=1` → `re-routed … from=weflow-uia to=wechat-cua` → `cua send slow chat=文件传输助手 totalMs=9251` → `delivered count=1`；队列 0、输入框 0 字 |
| 真实对端回合 | PASS | `delivered talker=wxid_ubo0cy5xh4px22 localId=174 direction=incoming` → ack → `resumed session … for window weflow:柳毓琳` → `cua send slow chat=柳毓琳 totalMs=4126`；义务账本两条 `verified / certain`（同一形状在修复前是 `failed / delivery_uncertain`） |

离线闸门同批复跑：`npm run check` 0、`verify-notes` 61 篇全绿、五套测试 114 例全绿。

两条当时记下的**残留**：① 草稿落盘时机 —— 2026-10-09 已修（见上）；② CUA 的 local id 是字符串、被各层的"正整数"过滤掉，所以 CUA 回复入账时 `localId` 为空 —— **2026-10-09 已修**，见 [送达 localId 不再假设"一定是数字"](2026-10-09-cua-local-id-and-opaque-delivery-ids.md)。

## Alternatives considered

- **只修改道、保留统一 8 次上限**：最强理由是改动面最小、重试噪声有界，而且"陈旧路由"才是那 10 条的**直接**死因。否决原因是操作者要的是"这条通道不该压着不发"，而统一上限意味着桌面通道在对方沉默、桌面被占用、驱动半死这些**都可恢复**的情形下仍会把回复退休掉；上限的来源本来就不属于它。
- **两条通道都无限重试**：最强理由是一条规则、调度器完全不需要知道通道是什么。否决原因是官方通道的失败是**确定性**的（回复窗口随对方消息生灭，token 过期就 `ret=-2`），无限重试只会每 5 分钟制造一次没有胜算的噪声。
- **无限重试但退避固定 30 秒（更快自愈）**：最强理由是通道恢复后最多等 30 秒就补发。否决原因是单条目一天 2880 次尝试，而它失败的原因（桥没起、桌面被占、驱动半死）不会因为被问得更勤而更快好；5 分钟封顶是原设计已经量过的折中。
- **在启动/加载时改写队列，把陈旧 provider 直接改掉**：最强理由是队列随后就反映现实，不需要每次发送都判一次。否决原因是那会**丢掉"这条是替哪条通道写的"这个事实**，而且方向不可逆：部署切回桥时已被改写的条目就再也回不去了。发送时判定是可逆的。
- **直接丢掉出生通道已消失的条目**：最强理由是队列因此不会留垃圾、也不会重复尝试注定失败的发送。否决原因正是操作者抱怨的那件事——静默丢一条已经写好的回复。
- **让看门狗盯 `exhausted` 而不是加 `onStillFailing`**：最强理由是"可见性归可见性"，失败交给既有的心跳巡检，调度器保持哑。否决原因是桌面条目此后永远不会 `exhausted`，看门狗要盯的话得先在心跳里理解"每通道上限"这条新语义；一行只在跨过第 8 次时打印的日志更便宜、也更容易被 grep。

## Consequences

- 收益：小号通道上"写好了却没发出去"不再以 8 次为终点；陈旧路由不再把回复打在退役的桥上；遗留内容不再取决于对方下一条消息是否带 token。
- 收益：不看日志也知道它还在试——第 8 次那行 `still failing` 是"这已经不是小毛病"的信号，且每条只出现一次。
- 代价：桌面通道长期不可用时会**每 5 分钟一条**失败日志（这是明确选定的代价；操作者要的是"不要停"，不是"安静"）。
- 代价：桌面条目的 `attemptCount` 无上界增长，队列也不会自清理——一条真的发不出去的回复会一直躺在 `deferred-system-replies.json` 里等人处理；`exhausted` 不再标记它。
- 代价：调度器多了一个按条目的策略回调与一个 `Set`（记录已出声的 id），`maxAttemptsFor` 的语义与 `maxAttempts` 并存，接线处必须给对（缺省仍是固定上限，所以漏接线只会退回旧行为，不会静默无限重试）。
- 边界：改道只在**本进程**的活通道之间发生；两个桌面写侧同时启用时以 CUA 为准（它们驱动同一个窗口）。将来的第三条桌面通道必须同时加进 `isDesktopProvider` 与 `isDesktopSendChannelLive`，否则会退回"打在已退役通道上"的老毛病。
