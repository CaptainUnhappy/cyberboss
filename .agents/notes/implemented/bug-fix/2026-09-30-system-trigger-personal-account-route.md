# Agent Note: 系统触发带上个人号聊天路由（check-in 不再被回复窗口挡住）

Status: implemented

## Problem

2026-09-30 [恢复 check-in](../feature/2026-09-30-restore-checkin-and-start-timeline.md) 后实测到两个叠加的缺口，它们一起让"主动唤醒"变成"会醒、会想说、说不出去"，而且想说的内容不具体。

**缺口 1：系统触发的投递只走官方通道，而官方通道需要回复窗口。** `SystemMessageDispatcher.buildPreparedMessage` 把 `provider` 固定为 `"system"`、`chatId` 取 `senderId`（本例 = 官方 bot openid `o9cq803f…@im.wechat`）。`src/adapters/channel/weixin/index.js:97` 只认 `provider === "weflow-uia"` 才走个人号桥，否则一律 `sendText({contextToken})` 走官方通道。而 `context_token` 只能由入站消息产生（[iLink 实测契约](../architecture/2026-09-30-ilink-bot-api-observed-contract.md)：`ret=-2 prepare failed` = 缺有效 token），入站产生的窗口又被那条回复本身用掉。实测：check-in 在用户最后一条入站 42 分钟后触发，用落盘的旧 token 发送 → `ret=-2` → 进 `deferred-system-replies.json` 等"下一次入站补发"。

**缺口 2：系统触发自成会话，拿不到用户的聊天上下文。** `resolveConversationKeyForSource`（`src/core/app.js:4237`）返回 `chatId`，而系统触发的 `chatId = senderId` ⇒ 新建独立会话（实测 `52ee56a6-…`），与用户的窗口会话（`weflow:wxid_ubo0cy5xh4px22` → `d6a60ead-…`）不是同一个。于是 agent 只能靠 memory/timeline 猜，产出的是"今天过得咋样"这种最泛的问候 —— 而 memory 里 pinned 的偏好恰好写着"主动消息要短、自然、具体"。

## Decision

1. **队列条目可以携带自己的投递路由**：`SystemMessageQueueStore.normalizeSystemMessage` 白名单增加可选 `chatId` / `provider`。两者都为空时**不写这两个键**，所以旧队列文件与旧写入方的行为逐字节不变。
2. **dispatcher 透传而不是自行决定**：`SystemMessageDispatcher.buildPreparedMessage` 用条目上的 `chatId` / `provider`，缺省回落 `senderId` / `"system"`。
3. **check-in 的路由来自配置且必须显式**：`resolveCheckinReplyRoute`（`src/app/system-checkin-poller.js`）读 `CYBERBOSS_CHECKIN_CHAT`，只接受 `weflow:<聊天名>` 并同时从后缀取出身份（`senderId = 聊天名`）；形状不对就**启动即报错**，不静默回落到发不出去的通道。`.env` 现配 `CYBERBOSS_CHECKIN_CHAT=weflow:柳毓琳` 与 `CYBERBOSS_CHECKIN_WORKSPACE=D:\Projects\cyberboss\user\cyberboss`。
4. **写侧跟随本进程真正在跑的那一个**：`CYBERBOSS_ENABLE_WECHAT_CUA=true` ⇒ `provider: "wechat-cua"`，否则 `weflow-uia`。写侧不能靠记忆：2026-10-08 实测十条第 `weflow-uia` 遗留回复在桥已退役的部署上各重试八次（`WeChat main window was not found`）后耗尽。
5. **身份 = 聊天名（display name），不是 wxid**：桌面读侧（wechat-cua / weflow-uia / wechat-db）的会话行只有显示名，`resolveLocalInboxIdentity`（`src/core/inbound-turn.js:620`）也把显示名当作 `senderId`。所以 trigger 的 `senderId` 取 `weflow:` 的后缀 ⇒ binding 与用户当前会话一致，会话键 `weflow:<聊天名>` 直接命中它。
6. **带路由的 trigger 不参与"无 token 就重映射到唯一在线用户"**：那个分支只改 `senderId`，会把 `柳毓琳` 改写成官方 openid，绑定与身份一起漂走（10-09 实测：不关的话 trigger 落到另一个 binding，开一个没有上下文的旁路会话）。无路由的 trigger 行为不变。

## Verification

- 单测：`node --test test/system-inbound.test.js` → 新增用例全绿（队列路由落盘 + 缺省不带键 / dispatcher 透传与回落 / 路由 trigger 与无路由 trigger 在 `dispatchSystemMessage` 里的分流 / `resolveCheckinReplyRoute` 的三条校验）。同文件两例既存失败（`quoted attachments retain their origin and reference through persistence`、`shared-content-only inbound turns enter the 15-second inactivity queue`）：前者在 `HEAD` 版本上同样失败，后者在把 `src/core/app.js` 暂存回 `HEAD` 后同样失败，都与本次改动无关。`npm run check` 绿。
- 真机第一轮（weflow-uia 时代，bot PID 6788，日志 `cyberboss.service.20260930-174615.out.log`）：
  - `checkin reply route weflow:wxid_ubo0cy5xh4px22 provider=weflow-uia`
  - `dsh-acp resumed session d6a60ead-… for window weflow:wxid_ubo0cy5xh4px22`；账本 `2026-09-30T09:48:33.039Z status=verified localId=422`；`deferred-system-replies.json` 全程空
- 真机第二轮（CUA 时代，2026-10-09 重新打开开关后，bot PID 4428，日志 `cyberboss.service.20261009-194940.out.log`）：
  - `checkin poller ready user=柳毓琳 workspace=D:\Projects\cyberboss\user\cyberboss`
  - `checkin reply route weflow:柳毓琳 provider=wechat-cua`；`checkin queued id=a6a59dd1-…`
  - `dsh-acp resumed session 4a932c84-33a8-4267-9c1c-ede8268ae781 for window weflow:柳毓琳` ⇒ 复用用户当前会话
  - `cua send slow chat=柳毓琳 totalMs=9726 open:0ms type:9600ms send:9726ms` + `deferred retry delivered sender=柳毓琳 count=1` + `wechat-db inbox delivered talker=wxid_ubo0cy5xh4px22 localId=185 direction=outgoing` ⇒ 真的落进用户窗口

## Alternatives considered

- **只把 check-in 的 `senderId` 写成 `weflow:<talker>`**：改动最小（一行 `.env`）。否决原因有两层：`resolvePreferredSenderId` / binding 都按 senderId 建键，换掉它会换 binding；而且 `dispatchSystemMessage` 会因为该 key 没有 context token 而把它重映射回唯一在线用户，`chatId` 随之复原 —— 只改配置拿不到路由。落地形态因此改成"路由独立于 senderId"。
- **给官方通道加"常驻 token 刷新"**：最强理由是官方通道才是"正牌 bot"，个人号桥依赖桌面 UIA、更脆。否决：`context_token` 由服务端按入站消息发放，没有刷新接口；主动推送在这个通道上不是"还没做"，而是协议上不成立。
- **让 agent 自己用工具把消息发出去（绕开系统回复路径）**：现有工具里只有 `cyberboss_channel_send_file_any`（任意文件、走个人号桥），没有"发一段文本"的工具。可行但等于让模型自己选题材去调发送 API，把"该不该发、发给谁"的判断从框架挪进提示词，更难审计。
- **保持现状，只在提示词里要求 agent"少发、发具体"**：不减一个失败点。上下文缺失是结构性的（独立会话），不是措辞问题。
- **顺带把提醒与 `cyberboss_system_send` 一起改**：它们走同一条系统触发路径，但目标语义可能不同（提醒或许刻意要发到官方通道），所以本次只给 check-in 一个显式配置入口，其余按同一机制逐步接入。

## Consequences

- **收益**：主动唤醒的两个堵点同时消失 —— 实测 `localId=422 verified` + `deferred-system-replies.json` 保持空 + 回合复用用户窗口会话。改动面小且向后兼容：不配置就是旧行为，旧队列文件不产生新键。
- **代价与已知上限**：check-in 与用户回复共用会话，主动回合会写进该会话历史（上下文变长、`/compact` 压力上升）；个人号桥依赖桌面 UIA（窗口前台、桌面空闲等约束），比 HTTP 通道脆，桥不可用时仍靠 deferred 兜底（只是现在兜底条目自带可用的路由）；配置写错（非 `weflow:`）会让 poller 启动即失败 —— 这是刻意的，`checkin poller stopped: …` 是可见的失败而不是静默降级。
- **未做的部分**：目标解析（`resolvePreferredSenderId` / `resolvePreferredWorkspaceRoot`）仍默认读 codex 时代的 `sessions.json`，check-in 靠 `CYBERBOSS_CHECKIN_WORKSPACE` 显式钉住工作区；要彻底消除漂移需让它改用当前运行时的会话存储（`runtimeAdapter.getSessionStore()`），涉及 tooling 的构造顺序，留给下一次。
