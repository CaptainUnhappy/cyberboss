# Agent Note: 心跳文件过期不代表注入桥死了——先问桥自己

Status: implemented

## Problem

2026-11-03 的故障单是又一次 `cyberboss` + `activity`（核心死亡，看门狗 06:30:23Z 已 Restart 恢复，pid 66720 直到我重启前都在跑）。上一轮（10-30）我把"出站不可用"记成了待人工项——`wechat-bridge unavailable: bridge worker heartbeat is stale`。这一轮查清了：**桥一直是活的，是判据错了。**

- `CYBERBOSS_WECHAT_BRIDGE_ROOT=tools\jqr\wx_hook_bridge` 的 `bridge/control/heartbeat.txt` 最后写入 **06:12:05Z**（阈值 15s）；
- 同一个注入 hook 的 HTTP JSON API 当场回答：
  ```
  POST http://127.0.0.1:19088/api/userInfo
  → {"code":1,"msg":"success","data":{"wxid":"wxid_ty69l7hjiqt012","account":"Alyl20020101",...}}
  ```
  正是 pin 的账号。`tools/jqr/.../bridge/control/` 里 `sends.jsonl`、`browser_events.jsonl`、`realtime_relay_status.json` 也都在更新。

`heartbeat.txt` 是**文件队列**（`outbox/next.txt` + `result_<seq>.json`）那套 worker 的簿记；写它的进程停了，但 hook 本体（同一份注入）仍然提供 HTTP API——看门狗的 hook guard 也正是拿 `19088` 的 `api/userInfo` 当判据，并且每 15 分钟报 `healthy wxid=wxid_ty69l7hjiqt012`。

于是 `sendWeChatBridgeText` 在 `probeBridge({root})` 过期时直接抛 `BRIDGE_UNAVAILABLE`，把一条**活的**桥判死：所有回复（包括 `repair-verify` 的触发）从 06:12Z 起全部被拒，而没有任何"送不出去"以外的症状——服务看起来是健康的。

## Decision

- `outbound.js` 的发送前检查改成两步：文件心跳不可用时，**先问桥自己**（`fetchBridgeIdentity({ url })`）。
  - 有回答 → `forceHttp = true`，并打一行
    `[cyberboss] bridge heartbeat is stale (<reason>); its HTTP API answers as <wxid>, sending over HTTP`；
  - 没回答 → 抛 `BRIDGE_UNAVAILABLE`，消息里**同时**带上两个原因（心跳 + HTTP）。
- `client.js` 的 `sendText` 增加 `forceHttp`：置位时走 `sendTextViaHttp`，且**失败不再折行回落到文件队列**（那个队列正是没人消费的那条；原来的"折行"回退在这里等于把消息丢进死信）。未置位时的行为完全不变（多行文本仍走 HTTP，失败仍折行并记录 note）。
- 账号 pin 保持不变：`forceHttp` 只是选了传输，`assertBridgeAccount` 仍然在任何写入之前执行。

## Verification

- `test/wechat-bridge-client.test.js`：
  - 新测 "a stale heartbeat with a live HTTP API sends over HTTP instead of refusing"：心跳 1 小时前、HTTP stub 回答 `api/userInfo` 为 pin 账号 → 发送成功、stub 收到 `/api/userInfo` 与 `/api/sendTextMsg`、**文件队列 `next.txt` 收不到任何东西**；
  - 新测 "a body forced over HTTP reports a refused API call instead of folding into the dead queue"：`forceHttp` 下 API 返回 `code=0` → 直接报错，不折行；
  - 原 "sendWeChatBridgeText refuses to run without an injected worker" 改成显式传一个死掉的 `httpUrl`（`http://127.0.0.1:9`），保持"确实没人应答"的语义（也避免测试打到本机真实的 19088 桥）。
  - 整文件 19/19 通过。**注意**：这个测试文件跑完进程不会退出（有句柄泄漏），但实测**只跑原有测试、排除我这两条时同样不会退出**——是既有问题，与本次改动无关；加 `--test-force-exit` 可正常收尾（`package.json` 里也没有 `test` 脚本，没有全量闸门依赖它）。
- `npm run check` 退出 0。
- 真机：`node scripts/repair-verify.js --force` → **exit 0**，日志第一行就是那条 fallback 提示，触发经 HTTP 送达，Ally 回执
  `服务重启验证已收到，我这边一切正常，标记原样带上：REPAIR_OK_20261103T065014-426c54`（`replyLocalId=105`，`transport=wechat-bridge`，读取侧 `readTransport=wechat-db`）。回执是**机器人**发的，也就是说它的出站也走了同一条 fallback（重启后加载的新代码）。

## Alternatives considered

- **把 `.env` 的 `CYBERBOSS_WECHAT_BRIDGE_ROOT`（或 `CYBERBOSS_WECHAT_BRIDGE_HTTP_URL`）改成新桥的位置**：最强理由是零代码、配置即真相，而且操作者已经在 `tools/helper` 里搭替代品。否掉的原因：那是操作者正在进行的迁移决策（新 helper 桥还在改），我改 `.env` 等于替他们选边；而且这个缺陷**与根路径无关**——只要文件队列的 worker 停写、hook 还在，判据就会再次误杀。
- **把心跳文件当权威，让 hook guard 顺手把文件队列 worker 重新拉起来**：最强理由是"谁写心跳谁负责"。否掉的原因：写心跳的是文件队列那一侧，而这条链路已经不是当前出站路径（HTTP API 才是），把死掉的写者拉起来属于给旧路径续命。
- **`probeBridge` 干脆不再看心跳、一律探 HTTP**：最强理由是最简单、判据唯一。否掉的原因：心跳是廉价且无网络依赖的快速判据（大多数发送都健康时不必每个消息多花一次 HTTP 往返），而且"hook 在但 HTTP 暂时不应答"的窗口里，文件队列仍然是能用的退路——保留两段式判断比单点更稳。
- **让失败消息进延迟队列而不是报错**：最强理由是不丢消息。否掉的原因：桥不可用时整个出站都不通，延迟队列只会把同样的失败往后推；`BRIDGE_UNAVAILABLE` 是明确、可重试的信号，调用方（等待回复的链路）本来就按失败处理。

## Consequences

- 收益：心跳文件过期不再让一条活着的桥"不可用"；本次实测把从 06:12Z 起被拒的所有回复恢复了（机器人当场回了验证消息）。
- 收益：判据与 hook guard 一致（都以 `19088` 的 `api/userInfo` 为准），两块观测不再互相矛盾。
- 代价：心跳过期期间每条消息多发一次 `api/userInfo`（identity 结果有 60s 缓存，但 fallback 里我用的是 `fetchBridgeIdentity` 不吃缓存——每个发送一次往返，可接受；若成为热点可改成走 `assertBridgeAccount` 的缓存）。
- 未覆盖：**写心跳的那个文件队列 worker 仍然没有恢复**。现在它只是不再挡住出站；文件协议（`outbox/next.txt` + `result_*.json`）依旧是死的，任何依赖它的东西（例如只看文件的工具）仍会看到"worker 不在"。真正的收敛是让操作者决定文件队列是否退役。
- 未覆盖：`test/wechat-bridge-client.test.js` 的句柄泄漏（跑完不退出）是既有问题，本轮只在报告里记录。
