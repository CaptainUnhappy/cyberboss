# Agent Note: 微信「正在做事」改成像人发来的多条正常消息

Status: implemented

## Problem

微信桥在长时间任务中只会发出一种过程提示：`【进度】 正在执行 pwsh（<命令>）`。它来自两处——模型偶尔写的 interim text，以及 `runtime.tool.started` 事件生成的兜底文案。三个问题叠在一起：

- 前缀和工具名是机器口吻，读起来像日志，不像这个人在微信里说话；命令里还可能带路径、参数和内部工具名。
- 预算只有「30 秒静默 + 每 30 秒一条」，一个两分钟的任务通常只有一两条进度，用户仍然觉得中间是黑箱；而一旦模型多写几句，又会被同一条 `【进度】` 前缀串成汇报体。
- 模型自己写的自然句子和工具兜底文案是两种来源，同一 step 里可能先发「我先看一下」再发「正在执行 read」，重复且互相打架。

用户要的是 Poke / Muse 那种感觉：过程由几条短的自然消息组成，一条说一件事，第一条先说现在在干嘛；不是把工具流水账换个皮。

## Decision

过程消息现在只有一种对外形态：一条不带前缀的普通微信气泡。

- **模型 commentary 优先**：`runtime.reply.completed` 且 `phase: "commentary"` 时，文本按空行拆成最多 2 段，每段压到 160 字以内、一条一个意思，直接作为普通消息发出。旧实现可能残留的 `【进度】` / `进度：` 前缀会在 `normalizeProgressNarration` 里剥掉。
- **工具事件只做兜底**：模型没写 interim text 时，`runtime.tool.started` 生成一句中文动作句。常见类别映射为「在跑一条命令 / 在跑测试 / 在装依赖 / 在看一下改动 / 在改文件 / 在查资料 / 在打开链接 / 在发文件 / 在分析文件 / 在看素材 / 在记一下 / 在整理时间线」。首条用「我先…」；只有命令很短、不含路径/管道/代码标点时，才追加 `：npm test` 这类上下文，否则不带细节。
- **不重复**：模型 commentary 之后 10 秒内的工具事件静默；同一轮里语义相同的句子（去掉「我先 / 在」和标点后比较）只发一次。
- **有节奏**：工具兜底在「处理中」之后静默 10 秒，两条兜底之间至少 20 秒；一轮最多 8 条过程消息。额度用完只静默过程，最终回复不受影响。
- **内部语义不变**：`messageKind: "progress"` 继续随 payload 传递，用于「不关闭回复义务」「过期进度直接丢弃」，但渠道适配器 `src/adapters/channel/weixin/index.js` 不再给它加 `【进度】` 前缀，也不再为前缀预留长度。
- **顺序正确**：`src/adapters/runtime/dsh/events.js` 在同一个 `assistant/message` 同时带文字和工具调用时，先发文字、再发工具事件；ACP 适配器本来就是这个顺序。两个适配器都补了 `toolDescription`（取 `rawInput.description`），供兜底文案优先使用。
- **指令层**：`templates/weixin-operations.md` 增加「过程中发普通消息」的规则；线上 `~/.cyberboss/weixin-instructions.md` 同步增加「做事过程中的消息」一节（改前备份为 `weixin-instructions.md.bak-progress-natural-20261018`）。已有 thread 需要 `/reread` 才会重读指令；投递层改动重启后立即生效。

### 2026-10-18 追加：第一句按用户意图说，不按工具说

大号实测（05:45 的「总结 + B站视频链接」）暴露了兜底句的真正问题：`处理中` 之后第一句是「我先跑一条命令」，用户不知道这是在处理视频。工具事件只知道「将要跑 pwsh」，不知道用户发来的是视频、图、文件还是代码任务；要说出「好的，我来看一下这个视频」，必须把入站意图带进投递层。

- 新增 `src/core/turn-intent.js`：从入站正文、链接、附件和引用内容推导一个任务级意图（video / image / audio / file / link / code / task / summary），给出 opening 与一组 ongoing 句子。视频链接 + 「总结」得到「好的，我来看一下这个视频」；普通聊天（「在吗」）不产生过程消息。
- `buildReplyTargetFromPrepared` 把 `turnIntent` 写进回复目标，`normalizeReplyTarget` 保留它；`dispatchPreparedTurn` 在 `sendTurn` 之前把**合并后的** prepared 绑成 binding 级目标，这样 `runtime.turn.started` 时就能读到意图，不依赖 sendTurn 返回后的 turn 级绑定。
- `runtime.turn.started` 安排一个 2.5 秒的 opening 定时器；到点前模型自己写了 commentary 就取消，到点后发出「好的，我来看一下这个视频」。定时器在 turn 完成/失败/dispose 时清理，不会越过本轮。
- 后续工具兜底优先用 intent 的 ongoing 句子（「还在看这个视频」「视频有点长，我还在整理」），任务级句子用完才退回工具类别句；首条不再是「我先跑一条命令」。
- 两个防回归的边界：模型若自己写出「我先跑一条命令 / 正在执行」这类旧句，投递层用 intent opening 替换；`sharedContent && !explicitPrompt` 的纯收件链接/文件/语音不生成 opening，避免说了「我来看一下」又按静默规则不回（直接图片/视频仍是任务，不受此限）。
- 实测的 05:45 轮次：入站是「总结」+ `https://b23.tv/VjPl254`，现在 opening 是「好的，我来看一下这个视频」，而不是「我先跑一条命令」。

## Alternatives considered

- **只在提示词里要求模型多写 interim text，不改投递层**：最强理由是改动最小、语气最自然，且完全交给模型判断。否决原因是模型不写时用户仍然看不到任何过程，而现有工具兜底仍是 `【进度】正在执行 X`；把「是否可见」押在模型每次自觉上，等于把已经稳定的行为重新变成抽奖。
- **保留 `【进度】` 前缀，只把命令换成中文描述**：最强理由是用户仍能一眼区分过程和最终答案，误把进度当结论的风险最低。否决原因是前缀本身就是机器口吻的来源，用户点名要去掉「进度中」的显示；而且多条消息都带同一个前缀，读起来更像系统播报。
- **每个工具事件都发一条**：最强理由是过程最透明、实现最简单，不需要节流和类别判断。否决原因是一次多步任务会产生十几条气泡，把聊天刷满；Muse 的「消息气泡区分不同想法」不等于把同一步拆成多条。
- **把进度合并成一条持续编辑的消息**：最强理由是聊天最干净，Poke 也有类似形态。否决原因是微信个人号桥没有消息编辑能力，只能发新消息；要实现就得引入撤回/重发，失败面远大于收益。
- **只改工具兜底，不碰模型 commentary**：最强理由是模型文字本来就已经是自然语言，改了反而多一层裁剪。否决原因是模型 commentary 仍会被渠道层加上 `【进度】`，而且长篇 interim text 会整段塞进一条气泡，和「多条短消息」相反。
- **第一句只靠提示词让模型写**：最强理由是最自然、零启发式、不会误判类型。否决原因是 05:45 那轮实测模型根本没有 interim text，第一句仍会由工具事件兜底成「我先跑一条命令」；把用户最在意的那句话押在模型每次自觉上，等于没有保证。
- **第一句仍从工具事件推导，只把措辞改软**：最强理由是改动最小、不引入入站意图的分类。否决原因是工具事件只知道「将要跑 pwsh」，不知道用户发来的是视频、图、文件还是代码任务；无论怎么改措辞都不可能说出「我来看一下这个视频」。

## Consequences

收益：

- 用户看到的过程是一条条普通微信消息，不再有 `【进度】` 和工具名；模型自己写的句子优先，语气和最终回复一致。
- 处理中后的第一句现在来自用户发来的东西（视频/图/文件/链接/代码任务），不再来自即将运行的工具；后续消息也尽量停在任务层面，像「还在看这个视频」而不是「在改文件」。
- 长任务里会有多条短更新（最多 8 条），不再是每 30 秒才一条的黑箱；每条的阅读负担控制在 160 字以内。
- 同一 step 的「模型句子 + 工具兜底」不会双发；重复动作不会刷屏。
- 最终回复的投递路径、回复义务、过期进度丢弃逻辑都没有改，仍然完整送达。

代价与边界：

- 10 秒静默 / 20 秒间隔 / 8 条上限是经验值；长任务可能仍偏多或偏少。常量集中在 `stream-delivery.js` 顶部（`TURN_PROGRESS_QUIET_MS`、`TOOL_PROGRESS_THROTTLE_MS`、`MAX_PROGRESS_MESSAGES_PER_TURN`），按真机体感调整即可。
- 模型 commentary 超过 160 字会被截断；它只是过程更新，不承担最终答案的完整性。
- 未知工具（没有中文 `description`、也不匹配任何类别）不会产生兜底进度；这是为了避免「在继续处理」这类空话，代价是这类工具期间只剩模型自己的更新。
- 指令层只对新 thread 或 `/reread` 后的 thread 生效；投递层改动需要重启服务。
- 测试：`node --test test/stream-delivery-progress.test.js test/turn-intent.test.js test/stream-delivery.test.js test/weixin-chunks.test.js test/dsh-events.test.js test/dsh-acp-events.test.js test/reply-obligation-store.test.js test/generated-image-delivery.test.js` 151/151 通过；`npm run check` 与 `npm run verify-notes` 通过。仓库里 `test/sticker-service.test.js`（依赖本机路径）与 `test/weflow-model-canary.test.js`（依赖未注入的 config）在本机仍失败，与本次改动无关。
