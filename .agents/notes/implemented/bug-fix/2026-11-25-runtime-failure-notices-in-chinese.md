# Agent Note: 失败提示改说中文，余额不足不再整夜刷屏

Status: implemented

## Problem

2026-11-25 凌晨，模型账户余额耗尽，每一次 turn handoff 都失败，用户醒来看到一串英文：

```
❌ Request failed
Internal error: turn failed: Insufficient Balance (request_id: c41b7338-…)
```

三个问题叠在一起：

1. **英文原文直出**：`dispatchPreparedTurn` 的 catch 把 `error.message` 原样拼成
   `❌ Request failed\n${messageText}` 发进微信；`Insufficient Balance` 这种上游词对用户毫无指引。
2. **同一原因反复通知**：`shouldNotifyRuntimeFailure` 的冷却对所有错误都是 10 分钟，而余额不足是
   "持续状态"——充值之前每一条消息都会失败，于是每 10 分钟一条同样的 ❌。
3. 其它几处用户可见失败文案也是英文（`❌ Execution failed`、`❌ This request has been cancelled.`、
   审批的 "approved/denied"），和中文对话混在一起。

## Decision

- 新增模块级 `formatRuntimeFailureReply(messageText)`（`src/core/app.js`，已导出）：
  - 固定中文前缀 `❌ 请求失败：`；
  - 先剥掉 `Internal error: turn failed:` 这层协议壳；
  - 已知原因映射成可操作的中文：`Insufficient Balance` → 「模型账户余额不足，充值后会自动恢复」、
    `prompt is already in flight` → 「上一条还在处理中，稍后会自动重试」、超时 → 「模型响应超时」、
    `ECONNREFUSED/fetch failed` → 「连不上模型服务」；
  - 未知原因保留原文细节，但仍用中文前缀；
  - `request_id` 提取成 `请求编号：…` 单独一行，保留给排查/报障。
- `shouldNotifyRuntimeFailure(bindingKey, workspaceRoot, { messageText })` 增加原因感知：
  余额不足走 `RUNTIME_BALANCE_NOTICE_COOLDOWN_MS = 60min`，其它错误仍是 10 分钟。
  这样一次余额事故在每个会话里最多一小时说一次，而不是整夜刷。
- 一并中文化同一批用户可见文案：`❌ 执行失败`（3 处：codex 适配层、thread 状态、两处兜底）、
  审批结果「✅ 已批准这次请求。」/「❌ 已拒绝这次请求。」/「❌ 已取消这次请求。」与自动批准提示。
- 还在 `sendFailureToThread` 前面加了一层 `formatFailureNotice(text)`：`runtime.turn.failed` 事件会把
  上游原文直接透传（事故里 10 条消息中有 3 条就是这个形态，只带 `Internal error: turn failed:` 而没有
  `❌ Request failed` 前缀），这层把同一张原因表套到透传文案上，且已中文化的文本不会被二次加前缀。

## Testing

- 新增 `test/runtime-failure-reply-zh.test.js`（5 条）：余额不足带请求编号、prompt 在处理中、
  超时/连接失败、未知错误保留细节、余额提醒一小时窗口（并验证普通错误仍是 10 分钟窗口）。
- `test/codex-approval.test.js` 的两处英文断言同步改成中文，12 条相关测试全绿。
- `npm run check` / `npm run verify-notes` 全绿。

## Alternatives considered

- **只在 dsh-acp 适配层翻译**：最强理由是错误文本产生在 runtime 边界，改一处就能覆盖所有调用方。
  否掉的原因：适配层只有 `error.message`，不知道最终是"发给用户"还是"后台探测"；而且余额这类
  文案要和"通知频率"一起决定，放在 app 的发送点才拿得到 bindingKey。
- **余额不足时干脆不发任何消息**：最强理由是彻底不打扰。否掉的原因：用户会以为服务挂了，
  正是这次要避免的"没人回也不说为什么"；一小时一次的显式原因更有用。
- **把 10 分钟冷却整体调大**：最强理由是一行改动。否掉的原因：普通抖动（超时、连接失败）需要
  及时重试提示，一刀切会让真正的偶发故障更难被发现。
- **自动充值/切换备用模型**：最强理由是治本。否掉的原因：涉及账号与支付，超出服务本身；
  本轮只做可观测与降噪。

## Consequences

- 收益：同样的余额事故，用户看到的是「模型账户余额不足，充值后会自动恢复」+ 请求编号，
  每个会话一小时最多一条，不再整夜刷屏。
- 收益：未知上游错误仍保留原文，排查信息没丢。
- 代价：新增一个导出函数与一条正则映射表；上游改文案（例如把 Insufficient Balance 换成别的词）
  时需要补映射，否则退化为"原文 + 中文前缀"。
- 未覆盖：余额本身需要人工充值，代码无法自愈；这次事故的服务侧状态仍是"进程健康、模型调用全失败"。
