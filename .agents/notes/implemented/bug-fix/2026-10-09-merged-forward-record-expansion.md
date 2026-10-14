# Agent Note: 合并转发卡片展开成完整记录（并把卡片里的图片按 md5 取回）

Status: implemented

## Problem

2026-10-09 21:15，用户在大号会话里发来一张「成品率啊的聊天记录」合并转发卡片，紧接着问
「发生了什么 adhd」。bot 收到的正文只有四行：

```
[合并转发] 成品率啊的聊天记录
成品率啊: [图片]
成品率啊: [图片]
成品率啊: [图片]
成品率啊: [图片]...
```

这条卡片在数据库里是 `local_type=81604378673`（base 49 / app_type 19）。它的 `<recorditem>`
里有 `<datalist count="20">`、20 个 `datatype="2"` 的 `<dataitem>`，每项都带 `sourcename`、
`sourcetime`、`fullmd5`、`datasize`、`cdndataurl/cdndatakey`——而
`scripts/wechat-db-inbox-read.py` 的 `summarize_message()` 对 app_type 19 只输出
`[合并转发] <title>` + appmsg 的 `<des>`。`<des>` 是**微信自己生成的预览**，固定截断在四五
行，所以进来的东西既没有发送人时间、也没有第 5 条之后的任何内容，20 张图一张都没变成附件。

这同时违反了一条已经写进运营指令的承诺（`<state>/weixin-instructions.md`：
「合并转发会展开为带发送人、时间和正文的有序记录」）。退役的 WeFlow 读侧
（`src/integrations/weflow-inbox.js` 的 `parseCombinedForward`）本来就会展开 `dataitem`，
输出 `[合并转发]\n[2026-08-07 10:00] A: 第一条`——数据库读侧从上线起就没有这段，
是**通道迁移时掉的一块能力**，不是新需求。

事实边界：本次这 20 张图的本体**不在本机**。全盘搜 20 个 `fullmd5` 中的 5 个，
`D:\xwechat_files` 下 0 命中；整个账号 `msg/attach` 下「文件名像 md5」的文件一共 24 个
（最新一个是当天 14:44 的截图，卡片到达的 21:15 之后没有任何新文件）。微信只在客户端真正
打开卡片时才去 CDN 拉里面的图。

**补记（2026-10-09 22:34，用户要求「点击 + 自主验证 + 端到端测试」后实测）：** 用 CUA 客户端
点开那张卡片后，微信确实把图写到了本机——但**不叫 `fullmd5`，也不在 `Img/` 目录**：

```
<attach>/<md5(柳毓琳)>/2026-10/Rec/9ca92578c8b711e4/Img/0   505365 B
                                                      /1   461369 B
                                                      /2   489367 B
                                                      /3   136509 B
                                                      /4   111584 B
```

名字是 `<index>`（无扩展名），大小 = 卡片里对应 item 的 `datasize` **+ 31**（V2 容器头），
`decode_dat` 解出来正好 `datasize` 字节的 JPEG。也就是说：只按 md5 找图的读侧，**即使图已经
在本机也永远找不到**（本次 40 个 md5 名 0 命中）。这条是点开卡片之后才暴露出来的，见 Decision 4。

## Decision

四处改动，全部在 `scripts/wechat-db-inbox-read.py`：

1. **解析 `<recorditem>`**：`parse_record_items()` 返回 `(items, declared_count)`。
   `datatype` 只映射**实测见过**的两个值：`1` = 文本、`2` = 图片（依据：本机两张真实卡片，
   localId=170 一项 datatype 1、localId=191 二十项 datatype 2）。其他值一律渲染成
   `[未知类型 N]`，不猜。该值在真实数据里是 `<dataitem>` 的**属性**，不是子元素
   （第一次跑出来 20 行 `[未知类型 0]` 就是因为读了子元素）。
2. **正文对齐既有契约**：每个 item 一行 `[<sourcetime>] <sourcename>: <正文>`，文本项用
   `datatitle — datadesc`（与 WeFlow 的 `parseCombinedForward` 一致）；图片项解析成附件时正文
   就是 `[图片]`，取不到时写 `[图片]（本机没有）`，并在记录末尾补**一行**说明原因
   （微信只在打开卡片时下载），避免同一句重复 20 遍。首行保留 `[合并转发] <title>`
   （`[合并转发]` 标记是 `isDirectMergedForwardText()` 的解析依据）。
   `count` 大于实际 item 数时追加「微信只把 N 条写进了卡片」。
   `<recorditem>` 缺失或解析失败时**回落到 `<des>` 预览**，不倒退。
3. **卡片里的图片按 `fullmd5` 取回**：`MediaResolver.resolve_image()` 增加两个可选参数
   `wait` 与 `search_all`；卡片图片用 `wait=False, search_all=True`。
   `search_all` 让查找从「`md5(talker)` 这一个 attach 目录」扩成「所有 attach 目录」——卡片
   到达的会话和图片所属的会话**本来就不是同一个**；`wait=False` 因为这类图不是「还在下载」，
   等 8 秒也等不来，20 张各等一次会毁掉 poll 预算。
4. **已打开的卡片按 `Rec/<recordId>/Img/<index>` 取回**（点开卡片后才发现的第二个名字）：
   `card_record_folders()` 找出该会话所有 `Rec/*/Img` 目录，`resolve_card_image()` 按
   `[item 在下标表里的位置, item 在图片里的序号]` 两个候选名去找 `<index>` / `<index>_t`，
   并且**必须**在 `datasize` 上对得上（`abs(文件大小 - (datasize + 31)) <= 16`）才交出去——
   索引口径（是否含文本项）无法从纯图片卡片观测，所以这个尺寸校验才是安全边界，而不是把
   「文件名 = 下标」当成定理。复用 `_pick_from_variants()` / `_publish()`：字节和预览/原图的
   判定规则与普通图片完全一致。

**单条卡片最多挂 10 张图**（`MAX_MERGED_FORWARD_IMAGES = 10`，镜像 `src/core/app.js` 的
`MAX_PENDING_INBOUND_BATCH_ATTACHMENTS`）。第 11 张起正文写 `[图片]（未随本条送出）`。
卡片**不设** message 级 `imageQuality`，因此不会进入迟到原图升级链（代价见 Consequences）。

## Testing

真机（柳毓琳 `wxid_ubo0cy5xh4px22`，`localId=191`，同一台机器同一次读取）：

- 改前：`[合并转发] 成品率啊的聊天记录` + `<des>` 的 5 行 `[图片]`，`attachments=0`；
- 只改 1–3 项之后：22 行 —— 首行标题、20 行 `[2026-10-09 09:05] 成品率啊: [图片]（本机没有）`
  （第 20 条发送人是「浩」、时间 09:06）、末行一行原因说明；`attachments=0`；
- 点开卡片 + 补上第 4 项之后：同样 22 行，但前 5 行是普通 `[图片]`、`attachments=5`
  （`rec-9ca92578c8b711e4-0..4.jpg`），正文写「本机没有」的只剩没下载的 15 张。

**端到端（22:44–22:48，全链路真机，无 mock）**：把这条消息从 `wechat-db-inbox-cursor.json`
的 `seenIds` 和 `pending-inbound.json` 的 `completed` 里各移掉一次（两处都是去重表，只清一处
会被当成已处理而丢弃），重启服务，然后：

1. `wechat-db inbox delivered talker=wxid_ubo0cy5xh4px22 localId=191` —— 读侧交出；
2. `inbound acknowledged message=weflow:71349ed7… sendMs=5383` —— 「处理中」发出；
3. `<state>/inbox/2026-10-09/` 出现 5 个文件，大小 505334 / 461338 / 489336 / 136478 / 111553，
   正好等于卡片里那 5 项的 `datasize` —— 附件落盘；
4. DSH 会话 `4a932c84-33a8-4267-9c1c-ede8268ae781` 的新回合内容块统计
   `{'text': 1, 'image': 5}`，文本里带 `[合并转发] 成品率啊的聊天记录` 及 20 行记录 —— 模型拿到图；
5. 微信里 22:47:24 出「处理中」、22:48:06 出正式回复，内容**是从截图里读出来的**：
   「一个广东学生用 GLM+DeepSeek 搭配 Claude Code 打穿了 7 家韩国银行……Claude Code 的 session
   历史一个没删，电话号码也留着……」。同一张卡片在当天 21:15 的回复是「图片本体也没导过来，
   所以看不出发生了什么」——前后对照就是这次修复的验收。

`test/wechat-db-merged-forward.test.js`（新，8 条，全绿）在合成账号目录上跑真实的
`summarize_message`：

1. 文本项按 `[时间] 发送人: 正文` 展开且保序，`datatype=9` 渲染成 `[未知类型 9]` 而不是被猜成文本；
2. **跨会话取图**：图片的 `fullmd5` 只存在于另一个会话的 attach 目录时也能解析成两个附件，
   且 `attachmentRef` 各不相同（同 ref 会让第二张覆盖第一张）；
3. **10 张上限**：12 张图全部在磁盘上时只挂 10 张，第 11、12 行写明「未随本条送出」；
4. **已打开卡片的下标名**：合成 `<md5>/2026-10/Rec/<id>/Img/0`、`/1` 时按 `datasize` 取回两张，
   正文不再写「本机没有」；
5. **尺寸不符就不交出去**：卡片声明的 `datasize` 比文件大 4 KB 时 0 附件 —— 宁可说没有，
   也不把别的 item/别的记录里的图塞进这一轮；
6. `<recorditem>` 不可解析时回落到 `<des>` 预览，卡片不丢；
7. `count=5` 而实际 2 项时，正文带上「微信只把 2 条写进了卡片」；
8. **跨文件契约守卫**：从 `src/core/app.js` 源码里读出 `MAX_PENDING_INBOUND_BATCH_ATTACHMENTS`，
   与读库脚本的 `MAX_MERGED_FORWARD_IMAGES` 比对——那个常量没有导出，所以这条耦合用源码断言
   钉住，任何一边单独改数字就红。

回归：`test/wechat-db-media-resolver.test.js`、`test/wechat-db-inbox.test.js`、
`test/wechat-db-image-upgrade-swap.test.js`、`test/wechat-db-worker.test.js` 连同上面 8 条
共 56 条，`fail 0`（1 条是原有的条件跳过；单图路径的调用形态与结果未变，
`wait`/`search_all` 都是默认值）。

## Alternatives considered

1. **直接从 CDN 取图（`cdndataurl` + `cdndatakey`）。**
   最强理由：这是唯一能拿到「本机根本没有」的图的路径，一次修好全部合并转发，本次那 20 张
   也能立刻看到。否决原因：**已经实测过、不通**——`resolve_video()` 的 docstring 记着
   2026-10-04 的测量：`novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=…`
   对所有参数形态都回 HTTP 400，图片同理（有一个 host 直接回 `file not exist`）；而且要带上
   账号密钥与客户端鉴权。不是「没做」，是「做过、走不通」。
2. **只展开文本，完全不碰图片（最小改动）。**
   最强理由：零新增风险；本次 20 张图本机 0 命中，做图片解析也是空转。否决原因：卡片来自
   **本机已有会话**时（例如把自己和某人的聊天记录转给另一个人），图片就在磁盘上、`fullmd5`
   也对得上，这条能力是「有时有用」而不是「永远没用」，代价只有一次 md5 解析加一次目录查找。
3. **20 张全部挂上，不做取舍。**
   最强理由：完整、不丢东西，用户不用回头再要。否决原因：`MAX_PENDING_INBOUND_BATCH_ATTACHMENTS`
   是 10，超过就会走 `takeBoundedPendingInboundMessages` 的拆分分支，把**一张卡片拆成两轮**——
   一条消息两次回答，正是仓库里反复防的行为；而且 20 张图 base64 进一轮本身就是上下文炸弹。
4. **卡片图片沿用本机单图路径（`wait=True`、只搜 talker 自己的目录）。**
   最强理由：与非卡片图片行为完全一致，原图晚到时能走既有的「迟到原图升级」链路补进同一轮。
   否决原因：升级链依赖 `imageQuality == "thumbnail"`，而合并转发的图不落盘的原因不是
   「微信还没下载完」，是「客户端没被打开过」——读侧等下去不会变好，只会让 `imageQuality`
   恒为 thumbnail、每轮重读一次卡片；而只搜本会话目录则**永远**取不到（卡片里的图天然属于
   另一个会话）。
5. **只按 `fullmd5` 找已打开卡片的图（即只做第 3 项）。**
   最强理由：`fullmd5` 是微信自己的图片主键，普通收图就是按它命名的，逻辑上最"正统"。
   否决原因：**实测不成立**——点开卡片后写入的 5 个文件叫 `0`..`4`，全盘 40 个 md5 名 0 命中；
   只做第 3 项的话，图明明已经在本机，回复仍然是「本机没有」。
6. **点开卡片后用合成滚轮把 20 张全刷下来。**
   最强理由：一次拿到全部图，最接近「用户自己翻完这张卡片」的效果。否决原因：实测无效——
   对 `成品率啊的聊天记录` 窗口连做 6 轮 `scroll`（`amount=20`、`delivery_mode=foreground`，
   返回 `via SendInput wheel (6 ticks)`），窗口 AX 帧不动、磁盘上始终只有 `0`..`4`。
   微信显然只为它自己渲染过的那几张建缓存；所以 Decision 4 只承诺「本机已有的都交出去」，
   不承诺「翻遍卡片把 20 张补齐」。

## Consequences

收益：

- 合并转发从「四五行的微信预览」变成「发送人 + 时间 + 正文的完整有序记录」，运营指令里那句
  承诺第一次在数据库通道上成立；模型不会再因为只看到 `[图片]` 占位而答「这段转发里没有文字」。
- 卡片里的图片在**磁盘上确实存在**时会作为真正的图片附件随轮次送达，最多 10 张。真机验收里
  模型据此直接读出了截图内容（GLM+DS+Claude Code 打穿韩国银行那条群聊记录），而修复前同一张
  卡片的回答是「图片本体也没导过来，所以看不出发生了什么」。
- 记录被微信截断、图片没落盘、图片文件损坏，这三种情况各自在正文里说清是哪一种。

代价与边界：

- 卡片图片**不走**迟到原图升级链：读第一遍时不在磁盘上的图，这一轮就是没有（与改前行为一致，
  不是倒退）。触发条件是「客户端打开过卡片」，不是时间。
- **只交出本机已有的图**：真机这张卡片点开后只落盘 5/20，合成滚轮也没能让微信多下（见备选 6）。
  剩下 15 行照实写「本机没有」；要让它们出现，只能由人在微信里真的把那几张翻出来，
  或让发送方重发。
- 已打开卡片的 `<index>` 绑定靠 `datasize`（±16 字节）而不是靠推导出的 recordId：`Rec/<id>`
  里的 id 与卡片里的 `messageuuid`/`server_id` 无法对应，所以是「遍历该会话所有记录目录 + 尺寸校验」。
  卡片没带 `datasize` 的项不会被这条路径取到（宁可没有，也不猜）。
- 跨 attach 目录查找是「所有会话」级别。理论上会命中另一会话的同 md5 文件——但 md5 就是图片
  内容哈希，同一个 md5 必然是同一张图，内容不会错。
- 一次卡片读取多出至多 **10 次**图片解析（第 11 张起连解析都不做，所以卡片再长每轮成本也封顶在
  10 次 `attach_folders` 探测 + `_variant_files`）。
  `CYBERBOSS_WECHAT_DB_TIMING=1` 实测（同账号、同样 50 行快照）：带这张 20 图卡片的会话
  `summarize=172ms`，同账号里没有卡片的会话 `summarize=47ms`，即每轮多约 125ms；`resolve`/`read`
  两段不受影响。800ms 轮询间隔下 `lagMs` 仍为 0，故未加负缓存——加了会让「客户端后来打开卡片
  触发了下载」这种情况继续报「本机没有」，代价大于收益。
- 第 11 张之后的图片即使本机有也不会随本条送出；正文写明，用户要的话可以让他重发或分段转发。
