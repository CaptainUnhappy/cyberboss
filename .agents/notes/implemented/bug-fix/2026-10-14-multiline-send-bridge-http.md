# Agent Note: 多行回复真的换行了 —— 桥的 JSON API 承担带断行的正文（2026-10-14）

Status: implemented

## Problem

操作者 21:50 发来「还是没有多次换行」——当天上午已经"修好"过一次（`## 相关` 里的多行探针 + 剪贴板路径）。用读库器把实际落库的正文拉出来，问题不再是"渲染"而是**字节**：

| 时间(本地) | localId | len | `\n` | 空行 |
| --- | --- | --- | --- | --- |
| 21:41:17 | 424 | 617 | **0** | 0 |
| 22:22:04（机器人对这投诉的回复） | 427 | 583 | **0** | 0 |

即：机器人自己在回复里写「这条就是新格式：一条消息、段间有空行」，而正文里**一个换行都没有**。

根因不是渲染也不是模型，是**发送后端**：`.env` 里 `CYBERBOSS_WECHAT_SEND_BACKEND=bridge`，而出站这条路的文件协议是"一条命令一行、`\t` 分隔"（`seq \t type \t wxid \t content`，`docs/api.md`/`client.js` 头部都写了），所以 `toWireText()` 必须把 `\t\r\n` 全折成空格（`client.js:95`）。当天上午那次修复把"多行走剪贴板"实现在 **CUA 客户端**（`wechat-cua/client.js:writeInto`）——但**CUA 不是活跃的发送后端**，那段代码一次都没被执行过。

## Decision

同一个注入桥除了文件队列还开着一个本地 JSON API（`127.0.0.1:19088`，`docs/api.md` §3 `POST /api/sendTextMsg {wxid, msg}`）。JSON 天然带得起断行，而且**发送依然发生在客户端进程内**（那个 HTTP 监听就长在 Weixin 进程里，PID 44964），不碰窗口、不抢前台 —— 保住当初选 bridge 的全部理由。

1. **按正文形状选通路**：`needsHttpTransport(text)` = `/[\t\r\n]/`。带断行/制表符的正文一律走 HTTP；单行正文照旧走文件队列（那条路已被生产验证过，不动它）。
2. **`wireTextFor()` 成为"这条正文最可能上线的那串字"的出处**：单行 = 折叠（`toWireText`），带断行 = 原样（trim 外表空白）。`outbound.js` 用它记账本——这是对 [10-14 那篇未落地笔记](2026-10-14-meinv-orphan-ack-echo-ledger.md) Decision 1 的**细化**：那条不变量（"账本必须记读者会读回来的那串字"）不变，只是多行正文不再等同于折叠结果。**（当晚追加修正：`wireTextFor` 只是"按形状预判"，权威答案是发送端返回值里的 `wireText`——降级到文件队列时它会折叠，预判必然记错。见 [发送和弦、记账串与 [test] 同号送达](2026-10-14-send-chord-newlines-and-selfchat-drill.md) Decision 1。）**
3. **HTTP 不可达时降级但不沉默**：传输层失败（连不上/超时/非 JSON）→ 退回文件队列并把正文折叠，结果里带 `; multi-line text folded (bridge http unavailable: …)`，`sends.jsonl` 记 `transport:"file"`。一条少了两行空行的回复好过没有回复，但"形状被改过"必须能从结果里看出来。桥明确拒绝（`code == 0`）时**不**再用文件重试一遍。
4. **响应语义是反的**：`code != 0` 才是成功（`docs/api.md` §3 原话"返回状态,不为0成功"），`sendTextViaHttp()` 按它判 `ok`；`seq` 留空（HTTP 没有 result 文件），调用方据 `transport`/`seq` 判断走的是哪条。

## Alternatives considered

1. **改文件协议：正文里转义换行（`\n` → `\\n`，由接收端还原）。** 最强理由：改动最小、不引入新的网络依赖，且文件队列的其余行为完全不变。否决：解析方是**注入进微信进程的原生 DLL**（vendored，`tools/jqr/wx_hook_bridge`），要它按新约定还原就得改一个不属于本仓库的原生解析路径，一旦不匹配就是"发出的正文里多出 `\n` 字面量"这种更难查的故障；HTTP 端已经是现成的、由同一个 DLL 提供的通路。
2. **多行正文改走 CUA + 剪贴板（即上午那版实现的位置）。** 最强理由：代码已经写好（`writeInto`），而且它是唯一"UI 层"能保证空行被微信接受的办法。否决：CUA 每次发送要打开会话、抢前台（操作者今天特意把发送切成 bridge 就是为了不抢），失败面（窗口状态、草稿、前台归还）比 HTTP 大得多；它更适合作为 bridge 不可用时的**另一个驱动**，而不是默认的排版通路。
3. **把一条多行回复拆成 N 条单行消息发。** 最强理由：用现有单行通路，零新代码。否决：收件人看到的消息条数变了（机器人条数暴涨），空行（两个换行）根本无法表示 —— 而操作者要的恰恰是空行。
4. **什么都不改，回复"微信本身就这样显示"。** 最强理由：省事。否决：证据在库里，不是渲染问题（前后 nl=0 / 修复后 nl=5）；把自家的折叠说成对方的显示，是错判。

## Consequences

- **收益**：多行正文端到端保真（本地探针与机器人自己的回复都已验证）；单行走的是老通路，零回归；`sends.jsonl` 每条记录带 `transport`，"这次为什么没换行"以后一眼可查（HTTP 成功 = `seq:""`、`message:"success"`）。
- **代价**：发送路径多依赖一个本地监听（默认 `http://127.0.0.1:19088`，可用 `CYBERBOSS_WECHAT_BRIDGE_HTTP_URL` 覆盖；桥若换端口，多行发送会先折一次再发出，结果里会写明）。账本的记账串必须继续跟着 `wireTextFor` 走 —— 任何绕过 `sendWeChatBridgeText` 自己写 outbox 的调用方，得自己保证两者一致（已在函数注释里写明）。
- **未做**：`verify` 语义对 HTTP 路径是"桥自报成功"，与文件路径同级；没有新增对"HTTP 发出去的正文与本地文本逐字相同"的运行时校验（单测覆盖了，生产靠 `sends.jsonl` + 库回读）。

## Verification

- 单测：`node --test test/wechat-bridge-client.test.js test/wechat-bridge-recipient.test.js` → **16/16**，其中新增/改写 5 例：单行仍走文件、带断行或制表符走 HTTP 且不写 outbox、桥明确拒绝不重试文件、HTTP 不可达时折叠且结果里说明、`wireTextFor` 的语义。多行那例同时断言**账本记的就是到达会话的那串字**。
- 活体（真实桥，非模拟）：`POST /api/sendTextMsg` 原始探针 → 库回读 `nl=5 blank=2`；经客户端 `sendWeChatBridgeText` 的自检探针 → `localId=767 nl=3`；带空行的探针 → `localId=770 nl=5 blank=2`。
- **端到端（机器人自己的回复）**：探针 `localId=768`（处理中，2s 内）→ `localId=769` 是机器人按探针要求写的三行回复，`nl=2`。即"读得到 → 回得出 → 断行还在"整条链在同一分钟里跑通。

## 相关

- [2026-10-14 reader 换代记账 bug](2026-10-14-reader-respawn-storm-frozen-snapshot.md)：同一次事故的读侧那一半（本次"消息未回复"的正因）。
- [2026-10-14 meinv 孤儿 ack 与回声账本](2026-10-14-meinv-orphan-ack-echo-ledger.md)：账本记"上线的那串字"这条不变量的出处；本篇把"上线的那串字"的定义从"折叠后"改成"按通路而定"。
- [2026-10-13 桥发送后端](../feature/2026-10-13-wechat-bridge-send-backend.md)：bridge 作为发送后端的接入前提（不碰输入框、不抢前台）。
