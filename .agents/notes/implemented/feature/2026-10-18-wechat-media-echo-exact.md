# Agent Note: 图片回声改成「预期 + 行时间 + localId」

Status: implemented

## Problem

桥发文件/图片落地当天（2026-10-18），图片的回声归属用的是一次性令牌：`recordMedia(peer, kind)` 记一枚，读侧遇到第一条 outgoing 图片行消费掉。它在两个地方不够用：

- **按数量而不是身份**：令牌活 120 秒，匹配时完全不看行的时间。同号会话（Ally 也登录在手机上）里，机器人发图后两分钟内操作者自己发的图会被当成回声吞掉——不回、不 ack。
- **不留下任何 id**：命中后不记录行号，同一行如果因为图片升级或重启重放再次进入判定，只能靠剩下的令牌去猜；连着发多张时，前一张的重复判定会吃掉后一张的令牌。

而图片又没法用文件名或正文归属：读侧对图片行把正文置空、把文件按微信自己加密后的载荷命名（实测源 `2f3397a3…`、库里 `59649bf2…`），发送方预测不到。

## Decision

### 账本：从「令牌」改成「预期」

`src/integrations/wechat-cua/loop.js` 的 `SentLedger`：

- `expectMedia(peer, { kind, sentAtMs, sizeHint })` 在**发起 HTTP 之前**登记。发送时刻成为行时间的下界：客户端与服务同机，行不可能写在交路径之前。
- `revokeMedia(peer, { kind })`：发送抛错或被拒时撤销，避免一次失败的发送吞掉操作者下一条图。
- `consumeMedia(peer, { kind, atMs, sizeHint, quality })` 三道闸门：kind 相等；行的 `create_time` 落在 `[sentAt − 2s, sentAt + 15s]`；行是 `quality=original` 且两边都有尺寸时，尺寸必须相等（预览行是微信缩略图，天然不同，因此豁免尺寸闸门）。命中返回被消费的预期。
- `recordLocalId` / `matchesLocalId`：命中后把行号写进账本（10 分钟 TTL），同一行再次出现走精确匹配，不再消耗任何预期。
- `exportMediaExpectations` / `importMediaExpectations`：给落盘用，过期项在导入时丢弃。

### 发送侧：先登记，再发

`src/integrations/wechat-bridge/outbound.js` 的 `sendWeChatBridgeImage`：

- 在 `sendImageViaHttp` 之前对两个账本键（chat 标签、recipient wxid）各登记一条预期，`sizeHint` 来自 `image-size.js` 的头解析（PNG/GIF/JPEG/WebP，读不到就留空 = 不设尺寸闸门）。
- HTTP 抛错或 `code <= 0`：两个键都 `revokeMedia`，然后照原样抛错。
- 成功后（当 `ledger === sharedLedger`）把预期写盘。

### 读侧：精确 id 优先，预期只在投递循环里花

`src/integrations/wechat-db/inbox.js`：

- `isOwnEchoRow(peer, message)`：先看 `matchesLocalId`（精确），再退回文本/文件名（`echoTextFor`）。批次构建只做这两步，全是纯判断。
- `consumeMediaEcho(peer, message)` 仍在**投递循环**里、只对未见过的 outgoing image/video 行调用，把 `kind`、`atMs = timestamp*1000`、`imageSize`（`0x0` 视为未知）和 `imageQuality` 交给账本；命中后立刻 `recordLocalId`。

### 落盘：重启窗口兜底

`src/integrations/wechat-bridge/media-expect-store.js` 负责 `~/.cyberboss/wechat-bridge/media-expect.json`（可用 `CYBERBOSS_WECHAT_MEDIA_EXPECT_FILE` 覆盖）：发送时原子写，`bridge/outbound.js` 模块加载时读回共享账本，过期项丢弃。任何 IO 失败都静默降级为内存态，不允许影响发送。默认配置下重启首轮是 baseline 不会投递，这层是为 `CYBERBOSS_WECHAT_DB_REPLAY_ON_START=true` 兜底。

### 验证

- `test/wechat-bridge-send-file.test.js`（7 例）：发图请求体；两个键各一条预期、各只能消费一次；kind 不串；早于/晚于窗口的行不命中；尺寸不同不命中、预览豁免、尺寸相同命中。
- `test/wechat-db-inbox.test.js`（32 例，新增 2 例）：连续 outgoing 图逐张对齐且重复轮询不重复消费；对端 incoming 图完全不碰预期；写在我们发送之前的图被当作操作者输入；同秒不同尺寸的图只有尺寸相符那张被判为回声，且命中行写入 localId。
- 桥/账本/CUA/投递相关 74 例全绿，`npm run check` 通过。

### 端到端实测（2026-10-19）

用真实桥发了一张 96x96 PNG 到「文件传输助手」（`sendWeChatBridgeImage`，真实 ledger），再从解密的
消息库里读回客户端写的行，喂给真实的 `WechatDbInboxSource`：

- 行：`localId=780`、`create_time=1792390357`、XML `96x96`；
- 发送登记：`sentAtMs=1792390342510`、`sizeHint=96x96`；
- **行时间比发送时刻晚 14.49 秒**——客户端的 `create_time` 由服务端打，比本机时钟快约 14 秒；
- 带预期：`suppressed=1, processed=0, delivered=[]`，并写下 `localId=780`；
- 不带预期（对照）：`processed=1`，行被当成操作者输入投递——这正是修复前的行为。

**因此把窗口从 15 秒改成 120 秒（= TTL），前向容差 2 秒改成 5 秒**：原来的 15 秒距离「匹配不上自己
刚发的图」只差半秒。现在挡住陌生行的是尺寸闸门 + 消费一次，不是时钟；时间只用来拒绝明显早于发送的
行。回归用例 `atMs + 14_500` 钉住这条偏移。

## Alternatives considered

- **保持 120 秒裸令牌**：最强理由是已经能用、测试全绿、零新增代码。否决原因是它按数量而不是身份归属，同号会话必然吞图，且没有东西阻止同一行反复消耗。
- **只把窗口从 120 秒改成 15 秒**：最强理由是一行改动、风险最低。否决原因是挡不住「同一秒里操作者也发了一张」，而且没有 localId 写回，同一行的再次判定仍靠剩余数量。
- **发送后回读数据库拿 localId（同步确认）**：最强理由是精确、不碰 native。否决原因是把一次 50 ms 的发送变成「发送 + 轮询 1–2 秒」，还要在 outbound 里持有 reader worker；读侧本来每 800 ms 就在读同一批数据，同一份匹配放在读侧是零额外成本。
- **先改桥（native）让它回消息 id，跳过预期窗口**：最强理由是一步到位、不留启发式。否决原因是改 C + 重建 DLL + 重新注入的失败面远大于收益（注入期间所有发送不可用），而预期模型已经把误判压到「15 秒内 + 尺寸相同」。这条留作后续。
- **用图片 md5 归属**：最强理由是精确且零误吞。否决原因是实测不可行：源与库两边 md5 不等。

## Consequences

收益：

- 误吞从「120 秒内任意一张」收窄到「15 秒内且尺寸完全相同的一张」；对端会话完全不涉及。
- 同一行有了稳定身份（localId），图片升级、重放、重复轮询都不再消耗预期。
- 发送失败会撤销预期，不会留下一个吞掉下一条图的幽灵。
- 过期、失败、重启三种边界都有明确行为：过期丢弃、失败撤销、重启读盘恢复。

代价与边界：

- 预期仍是启发式：真机若发现微信写行延迟超过 15 秒（例如大图上传慢），需要调 `MEDIA_WINDOW_MS`；常量在 `loop.js` 顶部。
- 尺寸闸门只对 `quality=original` 生效，预览行按时间归属；若一张图只以缩略图到达且操作者同一秒也发了图，仍可能误判（概率极低，且缩略图之后会被原图替换，localId 一致）。
- 落盘多一个状态文件；损坏时静默退化为内存态（设计如此，不阻塞发送）。
- 文件仍按文件名归属，未纳入本模型；文件名冲突窗口仍是 2 分钟。
- 根因（桥不回消息 id）仍未消除，native 侧改造留作后续一轮。