# Agent Note: 图片批次不再用缩略图作答——起 turn 前等更好的那一份

Status: implemented

## Problem

2026-11-30 19:28，柳毓琳发来一张截图。服务正常回复，但答案是：

> 这张只下到缩略图，180×124，字全糊了…

日志把过程摊得很清楚：

```
19:28:35  …_t.dat 落地（缩略图 180×124）
19:28:52  …_h.dat 落地（521×358）           ← 投递后 12 秒
          image upgrade improved=1 ... _t.dat->521x358 source=..._h.dat
          image upgrade arrived too late to swap size=521x358 waitedMs=23293
```

两个独立缺陷叠在一起：

1. **升级只换"还没开始的 turn"**：`handleWechatDbImageUpgraded` 找不到待处理草稿就放弃，
   设计上拒绝为此再起一个 turn（避免同一消息两个答案）。而 quiet window 15 秒、`_h` 12 秒后才到，
   等升级到达时 turn 已经开跑。
2. **reader 首轮 45 秒超时**：重启后第一次快照要重建，超过 45 秒就被 SIGTERM，
   缓存全丢，下一次又是冷启动——17:32–19:22 之间重启 54 次，这期间所有图片都被当成"没到"。

## Decision

- 新增 `resolvePendingInboundImageHoldRemainingMs(draft, nowMs)`：当批次里存在**带附件的消息**
  且文本仍带预览提示（`缩略图 / 尚未到达 / 本地文件未取到`）时，按
  `CYBERBOSS_PENDING_INBOUND_IMAGE_HOLD_MS`（默认 **30 秒**）从 `lastContentAtMs` 起算，
  在起 turn 前继续等；每 3 秒重排一次 flush。
- 升级一旦换进更好的附件，`stripThumbnailNotice` 会把提示从文本里去掉，hold 条件立即失效 →
  下一个 3 秒 tick 就正常投递，不必等满 30 秒。
- hold 只挂在"图片 + 预览提示"的批次上：纯文字消息、已经是 original/fallback 的图片、
  以及窗口已过的批次都不受影响；没有 `lastContentAtMs` 的草稿直接不 hold，避免用 `now` 做基准导致永不释放。
- `wechatDbReaderTimeoutMs` 默认 **45s → 120s**：冷启动重建快照不再被误杀，
  避免"越杀越冷、越冷越超时"的重启风暴。`.env` 里仍可用
  `CYBERBOSS_WECHAT_DB_READER_TIMEOUT_MS` 覆盖（本机已设 180s）。
- 升级替换消息时同步写回 `imageQuality`，避免旧标记继续让批次空等。

## Testing

- 新增 `test/pending-inbound-image-hold.test.js`（5 条）：
  预览 + 附件在窗口内应 hold 并给出剩余毫秒；过期返回 0；original/纯文字不 hold；
  无 `lastContentAtMs` 不 hold；配 0 可整体关闭。
- 现场：修复后图片仍按缩略图到达，但 batch 会多等最多 30 秒；下一次 `_h` 在窗口内落地时应看到
  `image upgrade swapped into the pending turn` 而不是 `arrived too late`。
- `npm run check` / `npm run verify-notes` 全绿。

## Alternatives considered

- **把全局 quiet window 从 15s 调到 30s**：最强理由是一行配置、无代码。否掉的原因：所有文字消息
  也会被一起拖慢 15 秒，用户每条都要多等；而且它仍然治不了"升级在 turn 之后到达"。
- **升级成功后再起一个 turn 补发清晰版**：最强理由是用户最终能看到好图。否掉的原因：一条消息两个答案，
  且与现有"绝不二次作答"的约束冲突，历史里已经踩过重复回复的坑。
- **直接拒绝投递缩略图，等原图到了再回**：最强理由是绝不会给糊图。否掉的原因：原图可能永远不来
  （微信 4.x 打开会话也不重下，10-03 实测 2.5 分钟无补），用户会一直收不到回复。
- **只改 reader 超时**：最强理由是重启风暴是主因。否掉的原因：风暴修好后仍会遇到"升级晚于 turn"
  这一半问题，19:29 那次就是活例子。
- **让 reader 在快照里就多等（调大 image_wait_ms）**：最强理由是居中处理、app 无感。否掉的原因：
  reader 的等待是阻塞式快照，5 个会话共享预算，一张图等 30 秒会拖慢整轮投递；app 侧按作用域等待更精细。

## Consequences

- 收益：预览先到、好图后到的场景，模型拿到的是最终更好的那一份；用户不会再收到"只有缩略图"的结论。
- 收益：reader 超时默认值提高后，冷启动不会再触发重启风暴。
- 代价：纯图片消息最长多等 30 秒才起 turn；acknowledgement（"处理中"）仍立即发出，感知上只是正式回复晚一点。
- 代价：hold 用文本里的中文提示做判据，reader 若改文案（"缩略图"改成别的词）需要同步改正则。
- 边界：30 秒内原图仍未下载、且只有缩略图时，仍会用缩略图作答——这是上游下载能力的极限，不是本层能补的。

## 2026-12-01 增补：图片走的是共享内容队列，等待必须加在那里

2026-12-01 10:43 柳毓琳再发一张图，回复仍是「只有缩略图 175×210」。现场：

- 该图 md5 `f8569d72…` 在本机只有 `_t.dat`（12,501 B），`_h.dat` 与原图**从未落地**；
- 上一轮加的 30 秒等待只写在 `flushPendingInboundMessages`（文字批次）里，而图片进的是
  `pendingSharedContentInboundByScope`，由 `promotePendingSharedContentInbound` 投递——
  等待逻辑从未被执行到。现在两处都做同样的 hold，并已重启生效。
- 原图为什么没落地：微信只在会话被渲染时下载原图，唯一的自动触发是 CUA 点击
  `openChatForImageUpgrade`；本机 `CYBERBOSS_ENABLE_WECHAT_CUA=false`，`imageUpgrade` 为 null。
- 新增独立开关 `CYBERBOSS_WECHAT_IMAGE_UPGRADE_CLICK`（只放行图片升级点击，不连带开启 CUA inbox/writer）。
  实测先验证窗口解析：CUA 的 `findWeChatWindow` 在这台机器上把标题含「微信」的
  DeepSeek Harness 窗口当成了微信窗口（`matchedBy=largest-window`，即便设置
  `CYBERBOSS_CUA_WINDOW_PID=7388` 也没有生效），一旦点击会打到错误窗口。因此开关保持 **false**，
  等驱动的 `list_windows`/pid 固定修好再启用。
- 桥的 `/api/downloadAttach` 在本构建不可用：19 位 `server_id` 被解析成 0 并回
  `missing_or_invalid_msgid`；vendored 面板的 `WORKSPACE.md` 也明确写着「不调用 downloadAttach、
  不联网补拉媒体」，所以"无前台强制下载"这条路暂时关闭。

结论：等待升级的逻辑现在对图片真正生效；但只要微信没下载原图、CUA 点击又不安全，
缩略图就是本机唯一的一份——这时 bot 会明确说"只有缩略图"，不会再假装看懂了细节。

## 2026-12-02 增补：没有 CUA 也要盯着磁盘；`_b` 变体

2026-12-02 09:25 Azzy 发来一张截图（localId 637）：

- 到达时只有 `_t.dat` 108×180，机器人 09:25:56 回"只有缩略图…字一个都认不出来"；
- `_h.dat` 681×1143 在 **09:25:35** 才落地（+17 秒），但共享内容已在 15 秒 quiet window
  后提升进 turn，升级没换进去；
- 现场还发现 `.dat` 123,746 B 连 ffmpeg 都解不开（HEVC/容器），`_b.dat` 297×500 是可读的
  小图变体——读取器的后缀集合是 `("", "_h", "_t")`，**根本不认识 `_b`**。

根因不是"没有升级逻辑"，而是升级被 CUA 绑死：`upgradeThumbnailImages()` 开头
`if (!this.imageUpgrade) return snapshots;`，而本机 `CYBERBOSS_ENABLE_WECHAT_CUA=false`、
点击开关也为 false，于是**永远不会重读磁盘**。客户端自己下载的 `_h` 也就没人发现。

修改：

- `upgradeThumbnailImages()` 拆成"点击可选、重读必做"：没有 click 回调时跳过点击，
  仍然 `sleep(imageUpgradeWaitMs)` → `worker.snapshots()` → `mergeUpgrade()`；
- 被动模式下冷却从 30 秒缩到 **3 秒**（`isUpgradeCoolingDown`）：原冷却会让被动监视
  睡过 `_h` 落地的那 17 秒；
- 读取器后缀集合补上 `_b`：`_variant_files`、`_folder_holds_md5`、
  `_pick_from_variants` 的 rank 元组、`_cached_winner` 的有效性判断都改成
  `("", "_b", "_h", "_t")` / `("", "_b", "_h")`。

测试：新增 `test/wechat-db-passive-image-upgrade.test.js` 两条——无点击回调时仍能把
thumbnail 重读成 original；被动冷却 4 秒后不再冷却（有 CUA 时仍是 30 秒）。

边界：`.dat` 解不开时 ffmpeg 会回退到 `_h`；若只有 `_b`，现在也能被选中（按像素排序）。
