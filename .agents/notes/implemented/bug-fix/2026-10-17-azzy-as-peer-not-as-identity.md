# Agent Note: Azzy 可以当聊天对端，但不能当操作身份

Status: implemented

## Problem

2026-10-17 凌晨用户报「为什么没有回复消息？我是从 AZZY 发送给 AllY」。现场检查：

- 机器人进程活着、心跳正常、桥在 Ally 的客户端里（`inject_bridge.py --list` 只认出一个可读账号 = `wxid_ty69l7hjiqt012`）；
- 但 DB 读者的计数是 `delivered=0 errors=8`，自 2026-10-16 07:46 启动以来**一条入站都没交付过**；
- 用户那两条消息**确实在库里**：缓存的 `message_0.db` 里 `Msg_85838ffdbe333f4b38b42d6ce6fe73e7`（= md5(`wxid_s3178hwvzsl922`)，即 Azzy 会话）的 `local_id 313/314`，`real_sender_id=2`（对方发的），`create_time` 00:08:01 / 00:08:16。

根因是配置，不是故障：[2026-10-16 的名单决定](2026-10-16-cua-disabled-and-azzy-off-limits.md) 把 Azzy 做成了**服务级「不可操作对象」**，而那张名单在四个入口过滤——其中就包括 DB 收件范围。启动日志写得很清楚：

```
wechat-db inbox enabled chats=["wxid_ubo0cy5xh4px22","wxid_6r2qv9w2hgth22","filehelper","wxid_ty69l7hjiqt012"]
```

四个 chat、没有 Azzy。于是「从 Azzy 发给 Ally」的消息永远不会被读，自然也永远不会有回复。

那篇笔记要防的事故是「CUA 按**窗口**操作，多开下认不出账号，回执被打进 Azzy 的实例」。**它要防的不是「和 Azzy 说话」，而是「以 Azzy 的身份操作」**——两件事被同一张名单一起实现了，代价是用户不能再用那个号找机器人。

## Decision

把两件事拆开，用各自的结构性手段保证：

| 要防的事 | 现在的保证 |
| --- | --- |
| 以 Azzy 的身份发消息 / 把 hook 注进 Azzy 的客户端 | 注入桥 pin `CYBERBOSS_WECHAT_BRIDGE_SELF_WXID=wxid_ty69l7hjiqt012` + 发送侧逐次核对 `/api/userInfo`（`strict`）+ CUA 写侧硬关闭（`CUA_DISABLED`）+ 挑窗多实例拒绝（`CUA_WINDOW_AMBIGUOUS`） |
| 和 Azzy 这个**对端**通信 | 不再禁止：Azzy 回到 `CYBERBOSS_WECHAT_DB_INBOX_CHATS`，两处名单清空 |

具体改动（`.env`，备份 `.env.bak-azzy-as-peer-20261017-0015`）：

- `CYBERBOSS_WECHAT_DB_INBOX_CHATS=…,filehelper,wxid_s3178hwvzsl922,wxid_ty69l7hjiqt012`（5 个 chat）
- `CYBERBOSS_WECHAT_DENY_TARGETS=`（空）——机制保留：要拉黑谁就把 wxid/显示名写回这一行，命中仍是 `WECHAT_TARGET_DENIED` 硬失败
- `CYBERBOSS_WECHAT_BRIDGE_DENY_WXIDS=`（空）——**必须一起清**，因为 `config.js` 把它并进服务级名单（"两半不会漂移"），只删 `DENY_TARGETS` 不会生效

`must / never`：hook 只准进 pin 的那一个账号（`must`）；把 Azzy 写进名单时 `never` 期待它还能收发（名单会连读一起关掉）。

## Testing

- `node tmp/probe-config.js`（改完、重启前）：`wechatDbInboxChats` 5 项含 `wxid_s3178hwvzsl922`、`wechatDenyTargets=[]`、`wechatDenyDropped` 三项全空、`wechatCuaEnabled=false`、`weflowCanaryChat=filehelper`、`bridgeSelfWxid=wxid_ty69l7hjiqt012`、`bridgeAccountMode=strict`。
- 重启后 `~/.cyberboss/azzy-peer-verify.log` 由 `tmp/restart-and-verify.ps1` 写入：新 service 日志的 `inbox enabled chats=` 是否含 Azzy、是否出现 `delivered talker=wxid_s3178hwvzsl922`、`sends.jsonl` 是否出现发往该 wxid 的回执。
- 读者侧的独立证据（改前）：`message_0.db` 里有 313/314 两行但 `delivered=0`——「库里有、管线没读」，是这类问题的固定指纹。

## 追加：回复路由不再问已退役的 WeFlow（2026-10-17 01:00）

只把 Azzy 放回收件范围还不够。重启后入站**仍然**不交付，err 日志每轮刷：

```
[cyberboss] WeFlow message waiting for a single reply route: fetch failed
```

链路是 `handleWeFlowInboxMessage` → `resolveWeFlowReplySource()`：CUA 开着时它直接返回 `"azzy"`（不问任何人），CUA 关掉后它落到 `resolveWeFlowSendSource(config)`——**向已退役的 WeFlow 桥要 send-source**，于是抛错、`return false`、这一轮入站被判 deferred，下一轮再来一遍（`delivered=0`）。10-16 关 CUA 时把这条依赖留下了。

两处改动（都在"写侧是谁"这个缝上，不新增 provider 名）：

| 位置 | 改动 |
| --- | --- |
| `src/core/app.js` `resolveWeFlowReplySource()` | 新增 `usesBridgeSendBackend()`（读 `CYBERBOSS_WECHAT_SEND_BACKEND=bridge`，与适配器同一判据）：桥是写侧时直接返回 `"bridge"`，**不问 WeFlow** |
| `src/core/app.js` `localProvider` | `sendSource === "bridge"` → `"weflow-uia"`（桌面**类别**值；适配器的 backend switch 会把它变成 `wechat-bridge`），注释写明不是那个已退役的 UIA 桥 |
| `src/adapters/channel/weixin/index.js` `desktopProvider` | 把 `"weflow-uia"` 加进"桌面 provider 由后端开关接管"的集合：CUA 关掉后 `inbound-turn.resolveReplyProvider()` 对本地消息一律返回 `weflow-uia`，不改这里就等于把回复发给一个死端点 |

- 测试：`npm run check` 过；`wechat-bridge-account-pin` / `wechat-bridge-client` / `target-denylist` / `inbound-ack-db-channel` / `weixin-chunks` / `stream-delivery` / `deferred-reply-retry-policy` / `local-inbox-identity` 全绿。
- **真机证据（2026-10-17 03:10:53 重启，`cyberboss.service.20261017-031053.out.log`）**：

  ```
  wechat-db inbox enabled chats=["wxid_ubo0cy5xh4px22","wxid_6r2qv9w2hgth22","filehelper","wxid_s3178hwvzsl922","wxid_ty69l7hjiqt012"]
  delivered talker=wxid_s3178hwvzsl922 localId=313 direction=incoming lagMs=11049701
  delivered talker=wxid_s3178hwvzsl922 localId=314 direction=incoming lagMs=11049907
  inbound acknowledged ... sendMs=323
  stats polls=1 delivered=2 suppressed=0 deferred=0 errors=0
  ```

  两条积压消息各自生成了回执义务，`reply-obligations.json` 里都是 `status=verified` / `deliveryCertainty=certain`（`09:12:26Z` / `09:12:41Z`）；`sends.jsonl` 对 `wxid_s3178hwvzsl922` 的发送是 `ok:true`（ack + 两条回复）；`pending-inbound.json` 的 `scopes` 为空。lagMs ≈ 11050s 说明它们正是 00:08 那两条（用户 03:09 问「没看到」时，第二次延迟重启还没发生，03:10 手动重启才加载到修复）。
- 顺手记一个教训：`Start-Process powershell -File <script>` 起出来的延迟重启脚本会**静默死掉**（第一轮 00:20 用同一脚本成功，第二轮 01:04 那次什么都没写），而 `cyberboss-service.ps1` 被外层 `pwsh` 调用时会因为子进程继承管道句柄而**永不返回**（本次观察：>7 分钟后仍在运行）。重启这件事不要绕：直接前台跑 `scripts\cyberboss-service.ps1 -Mode Restart`。
- 已知无关失败：`test/system-inbound.test.js` 在 `app.js:2306` 报 `this.acknowledgeSharedContentOnArrival is not a function`——那是测试里的 stub app 没带这个方法（该方法在 HEAD 里，不在本次 diff 里），与本次改动无关。

## Alternatives considered

- **保持名单，让用户换一个号发**。最强理由：完全不动安全边界，10-16 的决定原样有效。否掉的原因：用户的实际用法就是从 Azzy 发；把「谁能找机器人」写成「换个号」等于把配置问题推给人。
- **只删 `CYBERBOSS_WECHAT_DENY_TARGETS`，保留 `BRIDGE_DENY_WXIDS`**。最强理由：hook 侧仍然禁止 Azzy 的客户端，看似更稳。否掉的原因：`config.js:21-24` 明确把两者取并集，"hook 不许注入"与"bot 不许操作"是一张表——单删无效，改完必须验证解析结果，不能靠读代码想象。
- **改 `config.js` 把两张名单拆开**（`…_DENY_TARGETS` 管通信、`…_BRIDGE_DENY_WXIDS` 只管注入）。最强理由：语义最准确，两个方向各管各的。否掉的原因：这是跨文件改动 + 测试 + 笔记，而当前真正的危险路径（CUA 挑窗落到 Azzy）已经被 10-16 的开关与 `CUA_WINDOW_AMBIGUOUS` 结构性掐掉；先用配置表达，等真的需要"只拦一个方向"时再拆。
- **只把 Azzy 加回收件范围、不动名单**。最强理由：改动最小，只碰一行。否掉的原因：四个入口都会过滤（启动日志会打印 `denied targets removed from scope`），加了也会被立刻丢掉——症状不变，问题更难查。
- **把 canary 目标也挪回 Azzy**。最强理由：一处改动让它重新"有人在看着"。否掉的原因：canary 现在指着 `filehelper` 是为了让探针可被 DB 读者观察（10-16 的三条约束），与"能不能和 Azzy 聊天"无关。

## Consequences

- 收益：Azzy → Ally 的消息重新被读、被回；用户不用为了找机器人换号。两条积压消息会在重启后的第一轮 poll 交付（它们是 incoming、未 `seen`，`firstSnapshot=false` 不会把它们当基线丢掉）。
- 收益：「不许以 Azzy 身份操作」不再依赖一张容易忘的名单，而是依赖 pin + 身份闸门 + CUA 关闭三条独立机制——名单空着也不会退回到 10-15 那个错账号发送的状态。
- 代价：名单空着意味着**将来若要临时拉黑某个对象，必须记得填回**（`CYBERBOSS_WECHAT_DENY_TARGETS`，wxid 或显示名都认）。填了它，那个对象会从读取到发送一起消失，这是设计而不是缺陷。
- 代价：若将来重开 CUA（`CYBERBOSS_ENABLE_WECHAT_CUA=true`），当前"名单空着"的状态会让 10-16 的事故链少一层缓冲——重开前必须先 pin `CYBERBOSS_CUA_WINDOW_PID`，否则 `CUA_WINDOW_AMBIGUOUS` 会挡住它（失败方向是安全的，但功能不可用）。
- 未覆盖：`wechat-db` 读者那次 `reader did not answer within 20000ms` 的重启风暴（`errors=8`）没有单独修；本轮它最终自愈（后续 `lastPollMs` 50-300ms），但同类"读者被 SIGTERM 后替换"的路径仍可能丢一轮轮询。
- 未覆盖：canary / WeFlow 栈的健康问题与本次无关（`CYBERBOSS_ENABLE_WEFLOW_CANARY=false`，WeFlow 数据组件 `-101` 仍未解）。
