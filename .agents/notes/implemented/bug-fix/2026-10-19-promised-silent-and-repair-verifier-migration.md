# Agent Note: 「承诺后沉默」变成可观测的故障 + 修好维修工唯一的那把尺

Status: implemented

## Problem

2026-10-19 两件事同时成立，加起来让「维修工」对"该回没回"完全失明：

1. **静默没有种类。** 一个回合里机器人先发了开场白（"好的，我来看一下这个视频"），随后模型输出 `{"action":"silent"}`。义务账本把它记成 `explicit_silent` —— 那是"资料收件、不欠用户任何东西"的语义，和"答应了却没下文"混在同一个终态里。摘要里它也落进 `suppressedCount`，`attentionRequiredCount` 不动。看门狗就算看义务账本也看不见它。
2. **唯一的尺子是坏的。** `scripts/repair-verify.js` 的**发送腿**走 `sendAccountText`（本部署 CUA 关闭 → 回落到退役的 WeFlow/UIA 桥 8776，没人监听），**读腿**走 WeFlow `/api/v1/messages`（该组件自 2026-10-16 起对所有 talker 返回 `HTTP 500 {error: -101}`）。连续两轮 `ok:false`，维修工自己把这条写进 `requiredHumanAction`。

## Decision

**A. 给"承诺后沉默"一个自己的终态**

- `reply-obligation-store.js`：新增终态 `promised_silent`（入 `TERMINAL_OUTCOMES`；`statusForTerminalOutcome` 映射成 `suppressed`，不新增状态词，避免下游解析面变化）；新增 `markPromisedSilent(id, {closingDelivered})`。
- 摘要：新增 `promisedSilentCount`，并把 `promised_silent` 计入 **`attentionRequiredCount`**；`suppressedCount` 仍只数 `explicit_silent`（两种语义不混）。
- `stream-delivery.js`：`closePromisedSilentTurn()` 改用 `sendSystemReply()` 发收尾语（不做义务投递记账），随后回调新增的 `onReplyPromisedSilent`；`app.js` 把它接到 `markPromisedSilent`。**不再**把收尾语当成"已投递的正式回复"——用户要的内容并没有到。

**B. 把维修工的尺子接到本部署的真实通道上**

- **发送腿**：`CYBERBOSS_WECHAT_SEND_BACKEND=bridge` 时改走 `sendWeChatBridgeText()`（注入桥，进程内直发）；其它部署仍走 `sendAccountText`。
- **读腿**：不再问 WeFlow，改为 `WechatDbWorker.snapshots({chats})` 直读微信库（和机器人同一个读侧），按 `direction === "outgoing"` + 标记文本 + `localId` 递增判定回执；跑完 `worker.stop()`。
- 报告里新增 `readTransport: "wechat-db"`，`weflowBaseUrl` 只留作出处记录。

## Verification

- 单测：`test/stream-delivery.test.js` 44/44、`test/reply-obligation-store.test.js` 17/17（新增一条 `promised_silent`：`status=suppressed`、`deliveryCertainty=certain`、`suppressedCount=0`、`promisedSilentCount=1`、`attentionRequiredCount=1`）。`npm run check` 绿。
- **真机一轮**（`node scripts/repair-verify.js --force --timeout-seconds 180`）：
  `ok:true`，`transport:"wechat-bridge"`，`readTransport:"wechat-db"`，机器人回复 `服务重启验证收到，一切正常。REPAIR_OK_20261020T031254-9b1e95`（localId 97）。
  这是连续两轮 `ok:false` 之后第一次绿——维修工现在能自证修好了。

## Alternatives considered

- **沿用 `explicit_silent`，只加日志**：不动账本最省事，但看门狗/摘要读不到，等于"记了没人看"。否决。
- **新增状态词 `attention_required`**：表达更直白，但 `status` 是下游（看门狗、doctor、状态汇总）按字符串判定的，新增词会让老的比较逻辑全部落进 else 分支。用新**终态** + 老**状态**折中。
- **收尾语继续走 `sendReplyDelivery`（记成 verified）**：投递链路的重试/上下文刷新都能白拿，但账本会写"已投递正式回复"，把"内容没给"洗成成功。否决，改成 `sendSystemReply` + 独立终态。
- **读腿继续用 WeFlow，只改发送腿**：发送能过，读侧仍然 -101，等于还是盲的。否决。
- **改成一次性 `python wechat-db-inbox-read.py --chat` 轮询**：不用常驻进程，但每轮 2-5 秒重解密；用 `WechatDbWorker` 一次解密、之后毫秒级，还复用了机器人同一条读侧。否决前者。

## Consequences

- 收益：① "答应了没下文"从此在账本里可数（`promisedSilentCount`、`attentionRequiredCount`），看门狗/doctor 有东西可读；② 维修工的验证第一次能变绿，repair 结论不再永远 `ok:false`。
- 代价：① 义务账本多一个终态，读账本的外部脚本若用白名单校验终态需要更新（本仓库内已核对：只有 `TERMINAL_OUTCOMES` 与摘要两处）；② 验证脚本多起一个 reader 子进程（约 1.3s 冷启动），跑完即停。
- 未做：看门狗侧的**判定**仍被 `CYBERBOSS_WATCHDOG_LEGACY_STACK=false` 挡着（`replyObligations.reason=legacy_stack_not_deployed`）——本次只保证信号**存在**且可读，没有打开那条自动重启路径（按操作者要求"只读告警，不改重启策略"）。
