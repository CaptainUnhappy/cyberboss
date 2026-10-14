# Agent Note: 可展开消息（视频 / 合并转发卡片）在投递前自动点开

Status: implemented

## Problem

有两类消息，微信只把"壳"交给数据库，本体要等**客户端自己动手**才下载：

* **视频**：收到时不落盘，只在**播放**时下载（2026-10-04 与 2026-10-10 两次实测）；
* **合并转发卡片**：里面的图片只在**打开卡片**时下载（2026-10-09 实测：点开卡片后
  `Rec/<id>/Img/0..4` 才出现）。

在此之前这两件事都靠人：读侧只能交封面 / 写"本机没有"。2026-10-10 点击变成工具之后
（[在微信里点击一条消息](2026-10-10-wechat-message-click-tool.md)），视频那条已经能自动取
（`fetchMissingVideos`），但：

1. 它**只认视频**，卡片里的图仍然只能靠人点；
2. 点击发生在**投递之后**也可能发生——而消息一旦以"本机没有"投递出去，本轮就补不回来了。

用户的原话是："对于可展开消息如『视频』和『合并消息』等，在回复『处理中』时延长 CUA 存活时间
并用它点击展开，是否可行"。**可行，但瓶颈不是 CUA 存活时间**：会话与守护进程本来就长命，
稀缺的是**前台**（每次点击抢 150–300ms），而"处理中"这条纪律是"确认可以晚、回复不能等"。
所以真正的形状是：**在投递前的读阶段点一次、等一次、重读一次**，并把点击预算压到最小。

## Decision

四处改动：

0. **开关默认值修正（`src/core/config.js`）——"功能其实没开"的根因。**
   `wechatDbExpandFetch` / `wechatDbImageUpgrade` 原来写成 `readBoolEnv(name) !== false`，
   而 `readBoolEnv` 对**未设置**的变量返回 `false`，于是表达式恒为 `false`：注释和
   `docs/wechat-db-inbox.md` 都写着"默认开"，实际是"不显式打开就是关"。实测（2026-10-10，
   在没设这两个变量的机器上打印解析后的 config）：`{imageUpgrade:false, expandFetch:false}`
   —— 三条手机发来的视频没人点、`videoMissing` 长期非零，就是这么来的。
   改用 `readOptionalBoolEnv(name) !== false`（未设置 = `undefined` ≠ `false` = 开；
   显式 `false` = 关），并加 `test/wechat-db-expand-config.test.js` 钉住三种情形。
1. **读侧报出卡片的图片普查**（`scripts/wechat-db-inbox-read.py`）：
   `summarize_record_items()` 追加返回 `(images, missing)`，`summarize_message()` 暴露成
   `cardTitle` / `cardPictures` / `cardPicturesMissing`。真机核对（`tmp/probe-card-census.py`）：
   localId=170（纯文字卡）0/0；localId=191（二十张图）`cardPictures=20`,
   `cardPicturesMissing=5` —— 正是"该不该点开"的判据。视频早就有 `videoQuality`。
2. **inbox 把 `fetchMissingVideos` 一般化成 `expandPendingMedia()`**（`src/integrations/wechat-db/inbox.js`）：
   * `expandableReason(message)` 是唯一的判据函数，返回非空就说明"点一下能换来字节"
     （视频缺本体 / 卡片缺图，且卡片必须带 `cardTitle`——没有标题就无法在会话里认出它）；
   * 目标带着 `reason` 传给点击回调，回调返回 `false`（没写手/没点到）就不等待、不重读；
   * 成功点击后按 `CYBERBOSS_WECHAT_DB_EXPAND_FETCH_WAIT_MS`（默认 5s）等一次、重读一次，
     直到 `stillExpandable` 为假或超出预算；**每会话 60 秒冷却**，所以拒绝点击的客户端不会被
     无限点下去；
   * `mergeUpgrade()` 多一条规则：两边都还是 `missing` 时保留**旧对象**，否则一次以"找本体"
     为目的的重读会把一条本来带着可用附件的消息换成没有附件的版本；
   * `normalizeSnapshotMessage()` 现在透传 `videoQuality/videoSource/videoFile/cardTitle/
     cardPictures/cardPicturesMissing`（之前视频字段没被透传，交付的消息里就丢了）。
3. **app 侧 `clickExpandableMessages()`**（`src/core/app.js`，取代 `clickVideoBubbles`）：
   按类型分派匹配器（视频＝`^视频`；卡片＝标题包含，回退 `/聊天记录/`），**一次最多点 3 个**，
   每次点击之间隔 1.2 秒。并且新增两条硬规则：
   * **视野外的气泡不点**（`isFullyInView`）：实测一个 `y = -81` 的视频气泡会被"找到"、
     按中心点到 `y = 86`——那是聊天头部。点到那里比不点更糟：真的发出了一次点击，还报成功。
   * **不在视野就先滚动**（`findBubbleByScrolling`，默认 6 步）：元素在树里但挂出视野 →
     朝它挂出的方向滚一页；元素根本不在树里 → 先往上滚（最新消息在底部，读侧还认为不完整的东西
     在它后面）。滚完**必须重读**：滚动前的坐标在滚动后是错的。

开关：`CYBERBOSS_WECHAT_DB_EXPAND_FETCH`（默认开，`=false` 关整条）、
`CYBERBOSS_WECHAT_DB_EXPAND_FETCH_WAIT_MS`（默认 5000）。与图片升级同样需要 CUA 开关。

## Alternatives considered

1. **延长"处理中"之前/之后的 CUA 会话存活时间**（用户最初的设想）。最强理由：直觉上
   "客户端活着才能点它"，而且延长存活不需要新判据。否决原因：会话存活不是瓶颈——悬着的是
   **前台**，而"处理中"的纪律是它不能等；把点击塞进 ack 的路径会让确认变慢或让点击变成
   后台投递（实测后台投递到画布**无效**）。现在的形状（投递前的读阶段点一次 + 有界重读）
   花的钱一样多，但不会让 ack 变慢。
2. **投递之后再点（复用图片那条"迟到升级"链）**。最强理由：不拖慢投递，且已经有现成的
   `onImageUpgraded` 换附件机制。否决原因：那条链换的是"还没开始的那一轮"的附件，而视频/卡片
   缺的是一次**点击**不是一次等待；而且卡片缺图时消息正文已经写着"本机没有"，重投一次就是
   第二条回答——仓库里反复防的就是这个。
3. **只在视野内点击，不实现滚动**。最强理由：简单、便宜，且最需要展开的消息（刚到的）本来就在
   底部。否决原因：真机上立刻撞上两种"不在视野"（挂出视野的 211、昨天的卡片），而"点错地方"
   比"不点"危险，于是至少要有"不点"这条兜底——滚动是它的自然延伸，且滚轮已被证明能动这个画布。
4. **对每个可展开消息都点一次（不做 reason 过滤）**。最强理由：不漏。否决原因：每条点击都抢
   前台，一个 20 张图的卡片加一条视频就会连点多次；`expandableReason` 让"已经在盘上的"完全不花钱。
5. **把卡片也做成读侧的能力（读 `Rec/` 目录就算展开）**。最强理由：读侧已经有
   `card_record_folders`。否决原因：那个目录只有在**人点开过**之后才存在——它读的是结果，
   不是触发方式。触发只能在客户端，也就是点击。

## Testing

**离线**：
* `test/wechat-db-expand-fetch.test.js`（新，7 条）：本体已在盘上的视频**不点**；图片齐全的卡片
  **不点**；缺本体/缺图的分别以各自的 `reason` 被点；点击后重读变好 → `videoFetched=1`；
  点击无效 → 保留原消息且**冷却期内不重试**；没有点击回调 → 不等待也不重读；点击返回 false →
  只报"不可用"不等待。
* `test/wechat-cua-message-click.test.js`（12 条）：新增"中心点在窗口外的气泡不可点"、
  "挂出视野的气泡会被滚进来再点（滚动后重读，不是记住旧坐标）"、"滚到底也没出现就放弃，
  不盲点（步数有界）"。
* 全部相关套件：`wechat-db-expand-fetch` / `wechat-db-inbox` / `wechat-db-video` /
  `wechat-db-merged-forward` / `wechat-cua-message-click` / `wechat-db-media-resolver` /
  `wechat-db-image-upgrade-swap` / `wechat-db-worker` 全绿。

**真机**：
* **端到端（2026-10-10 15:13，零人工介入）**：视频 `localId=222`（0:15，手机发来）到达后，
  服务日志逐行写出完整链路——
  ```
  [cyberboss] wechat-db expand click chat=柳毓琳 kind=video localId=222 clicked=true route=helper-raise-click label=视频 0:15
  [cyberboss] wechat-db expand fetch chat=柳毓琳 improved=1 stuck=1 videos=5 waitedMs=5000
  ```
  即：读侧报不完整 → 服务**自己**按时间锚点找到 `视频 0:15`、按收到消息的左端取点点击 →
  客户端下载 → 重读把 `videoQuality` 抬成 `original`。为了确认"重读真的重读"，我在点击前
  手动删掉了它的本体：服务这次点击把 `6f19fe873e78f8f6fc7badc56ed8b06f.mp4`（1,244,469 B）
  **重新下载了回来**，读侧立刻 `original`。
* 服务的日志现在落在 `<state>/cyberboss-adhoc.out.log`（`cmd /c node scripts\shared-start.js >> … 2>> …`
  起的）：没有它，前面几轮"服务到底点没点"只能靠猜。
* 判据（`tmp/probe-card-census.py`，真库）：卡片 170 → `cardPictures=0`（纯文字）；
  卡片 191 → `cardPictures=20 / cardPicturesMissing=5`。
* 滚轮确实能移动消息列表（`tmp/probe-message-scroll.js`）：10 tick 后窗口截图哈希改变，
  视频气泡从 `y=-81` 移到 `y=543`。
* 端到端（`scripts/wechat-db-video-fetch-live.js`，真库 + 真客户端 + 生产回调形状）：
  `targets: ["card 191 missing 5 picture(s)", "video 211 without a body"]` → 卡片不在视野 → 不点；
  视频在视野时**点一次就拿到本体**（`improved=1`，磁盘新增
  `5cddfda1….mp4 8,784,135 B`，见消息点击工具那篇的实测小节）。
* 仍缺一条真机样本：**新到达的、没被打开过的合并转发卡片**，用来验证"卡片气泡的可访问性
  label 形如含标题/`聊天记录`"这个匹配假设。本次手头唯一的卡片已在盘上 5/20，且它是昨天
  的消息、当前不在视野，滚动搜索有界（6 步）够不到——这是**已知边界**，不是缺陷：
  卡片到达时就在底部，正常路径上它是可见的。

## Consequences

收益：

- 两条"只能靠人点"的路都接上了：视频缺本体、卡片缺图，都在**投递前**尝试点一次，
  于是模型拿到的第一条消息就可能带着本体，而不是"本机没有"。
- 点击预算被压在最小：只有真缺东西才点、每会话每 60 秒一次、一次最多 3 个目标、
  视野外先滚（有界）或直接不点。真机上"已经在盘上的东西"花 0 次前台。
- "找到气泡"与"点到气泡"之间多了两道闸（`isFullyInView` + 重读），把"点到聊天头部还报成功"
  这类假成功挡在代码里，而不是靠日志发现。

代价与边界：

- **前台成本照旧**：每次展开点一次前台（150–300ms），滚动搜索最多再加 6 次同价动作。
  所以这条路径只在**真的缺东西**时才会走，且被冷却限制。
- **滚不到就不点**：很老的、离当前视野很远的不完整消息（比如昨天的卡片）本次不处理。
  要覆盖它得做"按 localId 定位"的搜索式滚动，属于下一步。
- **卡片匹配仍是启发式**：卡片气泡的 label 形状没有实测过（本机唯一一张卡片的图已在盘上），
  所以匹配是"含标题，回退 `/聊天记录/`"。下一次真机新卡片到达时应当核对并收紧。
- **卡片展开了也只交前 10 张图**：`MAX_MERGED_FORWARD_IMAGES` 的既有上限不变，所以点开一张
  20 图的卡片之后，正文里仍会有"未随本条送出"的行——这是**故意**的，一条消息不许被拆成两轮。
- 与图片升级共用"需要 CUA 写手"的前置；`CYBERBOSS_ENABLE_WECHAT_CUA=false` 时两条都静默关掉
  （回调为 `null`，只报 unavailable，不等待）。
