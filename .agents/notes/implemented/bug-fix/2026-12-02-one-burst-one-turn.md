# Agent Note: 一条「总结 + 图」只准起一轮 turn

Status: implemented

## Problem

2026-12-02 13:50 柳毓琳发来「总结」+ 一张图，服务回了两次：

```
13:50:30 1664 文字「总结」
13:50:31 1665 图片
13:50:53 处理中 / 13:50:56 好的，我先看一下     ← 第一轮
13:51:20 还在处理 / 13:51:24 处理中              ← 第二轮又 ack 一次
13:51:32 总结正文
13:51:40 「这张和刚才那张是同一张，我已经按高清版本总结过了」
```

日志里同一张图被投递了两次：

```
delivered talker=…柳毓琳 localId=1665 lagMs=52753
delivered talker=…柳毓琳 localId=1665 lagMs=71658 early=preview
```

两个独立原因叠加：

1. **队列分离**：文字进 `pendingInboundByScope`（15 秒 quiet window），图片进
   `pendingSharedContentInboundByScope`（独立 timer + 30 秒原图 hold）。15 秒 < 30 秒，
   文字必然先 flush 成一轮，图片再成一轮。
2. **早期预览重复投递**：`early=preview` 那条只在 `imageHandedOver` 未标记时才会发，
   而正常投递路径没有写这个标记；seenIds 的检查也只覆盖主循环，不覆盖早期循环。
   于是同一行被两条路径各投一次，app 起两轮。

## Decision

- 早期预览循环增加 `seenIds` 检查；任何路径投递带 `imageQuality` 的消息时，
  同时写 `rememberSeen` 与 `rememberImageHandedOver`（`src/integrations/wechat-db/inbox.js`）。
- 新增开关 `CYBERBOSS_WECHAT_DB_EARLY_PREVIEW`：默认 `true`（兼容旧行为），
  本机 `.env` 设为 `false`——按操作者要求"优先等原图再交给 dsh"，
  不再为了秒回「处理中」先投预览。
- 文字批次 flush 前检查同 `bindingKey + workspaceRoot` 是否还有 shared content 草稿：
  有就 2 秒后重试，等 shared promotion 把图片和文字合并成一条 prepared 消息
  （`src/core/app.js` `flushPendingInboundMessages`）。
- 两处改动都不改变 shared promotion 自己的 30 秒 hold，后者负责"等更好的副本"。

## Testing

- `node --check` 三个改动文件通过；服务重启后 `turnGateCount=0`、`pendingInboundCount=0`，
  err 日志无新异常（只有既有的 image upgrade 提示）。
- **现场回归待做**：需要再发一次「总结 + 图」，预期日志只有一条 `delivered`、
  一条 `shared content promoted`，回复只有一轮 ack + 一条总结。

## Alternatives considered

- **只做去重，不动队列**：最强理由是改动最小、ack 仍快。否掉的原因：文字 15 秒 vs 图片 30 秒
  的节拍差仍然存在，仍会拆成两轮，只是不再重复投同一张图。
- **只做合并，不动 early preview**：最强理由是不牺牲 ack。否掉的原因：early preview 会先把预览
  投给 app，合并后的 turn 仍可能拿到缩略图版本；操作者明确要求"优先等原图"。
- **把两个队列彻底合并成一个**：最强理由是从根上消灭双队列。否掉的原因：shared content 的
  卡片/文件语义与文字批次不同，一次性合并风险大，先用"等待 + 合并"过渡。
- **只关 early preview、不做跨队列等待**：最强理由是立即消除重复投递。否掉的原因：
  文字仍会单独成轮，用户看到的还是两次回复。

## Consequences

- 收益：同一 burst 只起一轮 turn；图片只投一次；回复不再出现"这张和刚才那张是同一张"。
- 代价：`early preview` 关闭后，「处理中」要等图片的升级等待（约 2.5 秒）才发出，
  比之前略慢；如果将来重新打开该开关，需要连带恢复"ack 优先"的取舍说明。
- 边界：合并只对同一 `bindingKey + workspaceRoot` 生效；跨窗口的并发消息仍各自成轮。
- 未覆盖：文字先到、图片晚于 30 秒才到时，文字最多等 30 秒后被单独 flush（hold 到期），
  这属于预期行为，不再算重复。
