# Agent Note: 个人号桥发文件与图片（sendFileMsg / sendImagesMsg）与自发媒体的回声归属

Status: implemented

> **2026-10-18 同日修订**：图片回声已从「一次性令牌」改为「预期 + 行时间 + localId」，见
> [2026-10-18-wechat-media-echo-exact.md](2026-10-18-wechat-media-echo-exact.md)。本文里关于令牌的
> 描述是该日首版的记录；现行行为以那篇为准（令牌按数量而非身份归属，同号会话会吞图）。

## Problem

服务能发文本，发不了文件，也发不了图片。三条出站驱动里只有 iLink 的 `media-send.js` 会上传媒体到官方 CDN；个人号那条（`CYBERBOSS_WECHAT_SEND_BACKEND=bridge`，注入桥 `tools/jqr/wx_hook_bridge`）只封装了 `/api/sendTextMsg`，桥本身支持的 `/api/sendFileMsg`（docs/api.md §7）和 `/api/sendImagesMsg`（§21）在 JS 侧没有任何调用点。结果是「把文件/图片发到当前聊天」只有走 iLink 一条路，而 iLink 只认 `…@im.wechat` 那种官方 bot 会话，个人号的会话（`wxid_…`）根本到不了。

2026-10-18 实测（大号 `wxid_ubo0cy5xh4px22`）：

- 文件：手动 `POST /api/sendFileMsg {wxid, filePath}` → `{"code":1,"msg":"success"}`，52 ms 返回；落库 `local_id=480`：appmsg `<type>6</type>`、`<title>BV1HWJa61E9M_….mp4</title>`、`<totallen>55387068</totallen>`，`server_id` 非 0、`status=2`、`upload_status=2`。
- 图片：手动 `POST /api/sendImagesMsg {wxid, imagePath}` → `{"code":1}`；落库 `local_id=488`，base type 3，64x64，读侧日志 `image quality=original source=59649bf2337c51a98ce916c631cd3c97.dat`。**源文件 md5 是 `2f3397a3…`，两边不等**——微信按自己存的载荷命名，发送方预测不到。
- 两次都是**自发**媒体被读侧当成新内容：`delivered talker=… direction=outgoing` → 起假回合，往大号打「处理中」并追两句自述。

根因不是发媒体带来的新 bug，而是回声账本只认文本：`SentLedger.matches(peer, preview)` 比消息正文，而读侧对 `kind=file` 把正文置空、文件名放 `title`（`text = "" if title else "[文件]"`），对图片更是正文为空、名字是哈希。空串永远匹配不上，于是桥自己发出去的媒体在下一次轮询里变成「用户自己发的消息」。

## Decision

发文件、发图片都是桥通道的正式能力，回声按各自能拿到的身份归属。

- **客户端**（`src/integrations/wechat-bridge/client.js`）：新增 `sendFileViaHttp`（POST `/api/sendFileMsg`，`{wxid, filePath}`）与 `sendImageViaHttp`（POST `/api/sendImagesMsg`，`{wxid, imagePath}`）。两个都先在本地 `stat`：不存在、目录直接抛错，绝不把坏路径交给客户端。code 约定按各自文档：文件「非 0 即受理」，图片「大于 0 成功」。两者都往 `bridge/control/sends.jsonl` 留一行（`transport:"http-file"` / `"http-image"`，带文件名与字节数）。
- **出站**（`src/integrations/wechat-bridge/outbound.js`）：新增 `sendWeChatBridgeFile` 与 `sendWeChatBridgeImage`，与 `sendWeChatBridgeText` 同契约（`probeBridge` → `assertBridgeAccount` → 发送 → 记账 → 返回 `dispatched/verified/localId/chat/provider`）。`localId` 如实留空：两个接口都不返回消息库 id。
- **回声归属（文件）**：共享 `SentLedger` 按**文件名**登记，键写两个——解析出的 chat 标签和 recipient wxid（读侧用 `peer = 显示名 || wxid`）。
- **回声归属（图片）**：图片既没有正文也没有可预测的名字，所以用**一次性媒体令牌**：`SentLedger.recordMedia(peer, kind)` 在发送受理后记一个，`consumeMedia(peer, kind)` 由读侧消费，消费即消失。
- **读侧**（`src/integrations/wechat-db/inbox.js`）：精确归属仍在批次构建里做（`echoTextFor`：`kind=file` 取 `title`，其余取正文）。**令牌只在投递循环里花**，且要同时满足：行没见过（`seen` 之外）、可投递（非 baseline 轮）、不是过期自聊行、方向 outgoing、kind 是 image/video。批次每轮都重建，把花令牌放进批次会让同一行反复消费、把下一张图的令牌提前用掉；方向闸门则保证对端发进来的图永远不碰令牌。
- **投递验证**（`src/core/stream-delivery.js`）：图片投递原来是 `verified === true && localId` 才算成功，桥给不出 localId，会把一次真投递记成失败。现在增加 `provider === "wechat-bridge"` 分支：桥的 `verified` 是它能给的最强证明，其余驱动仍必须交 row id。
- **适配器路由**（`src/adapters/channel/weixin/index.js`）：`sendFile` 在 `CYBERBOSS_WECHAT_SEND_BACKEND=bridge` 且收件人是 id 形状（`isRecipientId`）时改走桥；图片（`generated_image`/`image`/图片扩展名）走 `sendImagesMsg`（真图片气泡），其余走 `sendFileMsg`。显示名、iLink 对端照旧走原路径。

### 连续多图的行为（实测用例钉住）

- 机器人连发 N 张：N 枚令牌，投递循环里每张各花一枚，N 张全被抑制；重复轮询同一批行不再消费。
- 对端（用户）连发 M 张：行是 incoming，主循环根本不看令牌，M 张全部正常投递、逐条进入这一轮。
- 数量不匹配时：多一张（没令牌）= 当作操作者输入，会回一条；少一张（剩令牌）= 120 秒内吞掉下一条 outgoing 图（同号会话才会遇到）。

### 验证

- `test/wechat-bridge-send-file.test.js`（7 例）：文件/图片请求体与绝对路径；坏路径、目录、未知显示名本地拒绝且零请求；文件回声在两个键上按名命中；图片每次发送只产生一枚令牌、消费一次即失效、kind 不串；账号不符拒发。
- `test/wechat-db-inbox.test.js` 新增 2 例：连续两张 outgoing 图各花各的令牌且重复轮询不重复消费；对端 incoming 图不花令牌、一枚令牌只覆盖一张 outgoing 图。
- 桥/账本/CUA 57 例、投递与读侧 58 例全绿；`npm run check` 通过。
- 真机：文件接口 52 ms 受理并以 appmsg type 6 落库（`upload_status=2`）；图片接口受理并以 64x64 原图落库（`localId=488`）。

## Alternatives considered

- **只把接口接进适配器，不碰回声账本**：最强理由是改动最小。否决原因是实测后果——文件发出 6 秒后服务自己回「处理中」，图片同样，机器人自言自语比发不出媒体更糟。
- **按 `localId` 记账**：最强理由是精确，同名文件、连拍图片都不会串。否决原因是两个接口都不回 `localId`，要拿 id 只能发送后回读数据库，把同步发送变成「发送 + 轮询」。
- **用图片 md5 归属**：最强理由是精确且零误伤。否决原因是实测两边不等（源 `2f3397a3…`，库里 `59649bf2…`），微信按自己加密后的载荷命名。
- **把令牌消费放在 `collectBatch`（第一版实现）**：最强理由是「归属」天然属于批次构建，代码更集中。否决原因是批次每轮重建且包含已见过的行，一张图会连续消费多轮——三张图只发两张、或者第二张被误吞；连续多图场景直接把这条打出来。
- **按 kind 抑制所有 outgoing 图（不记令牌）**：最强理由是最简单，不用管数量。否决原因是会把操作者从手机自己发的图一起吞掉，而且没有上界。
- **让模型自己记得发完媒体后不要回自己**：最强理由是零代码。否决原因是假回合发生在投递层，模型还没醒就已经在回「处理中」。

## Consequences

收益：

- 个人号通道能发任意文件（视频、压缩包、PDF）和真图片气泡；52.8 MB 视频 52 ms 受理、落库为文件消息、服务端已上传。
- 自发媒体不再稳定触发假回合：文件按名精确命中，图片按令牌一次性消费；连续多图逐张对齐，不会互借令牌。
- 对端的连续多图完全不受影响——方向闸门把令牌限定在 outgoing。
- 收件人是 id 形状时才走桥，显示名照旧不喂给桥；坏路径、目录、被别人 pin 的桥都在本地同步报错。

代价与边界：

- 文件名是文件的匹配键，2 分钟窗口内同名文件可能互相顶替。
- 图片令牌「一次性 + 120 秒」无法分辨「刚写进去的那行」和「同一账号随后自己发的一张图」：同号会话里，机器人发图后 120 秒内操作者再发一张，那**一张**会被吞（不回、不 ack），令牌用完立即恢复。对端会话不涉及。
- 令牌是进程内状态：服务重启后未消费的令牌消失，重启前那一瞬发出的图可能被当作操作者输入回一句。
- 桥的两个接口都是异步受理：`code` 只代表客户端接单，不代表对方已下载。
- `stream-delivery` 放宽了「verified 必须有 localId」，只对 `provider === "wechat-bridge"` 生效；桥的回复义务不带 `deliveryLocalId`，核对投递要回到 `sends.jsonl` 与消息库。
- 改动只在**服务重启后**生效。
