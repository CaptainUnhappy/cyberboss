# Agent Note: .env 被写成乱码后，checkin 目标变成了「鏌虫瘬鐞?」

Status: implemented

## Problem

2026-11-30 14:35 一次进程崩溃后重启，日志里出现：

```
[cyberboss] checkin reply route weflow:鏌虫瘬鐞? provider=weflow-uia
[cyberboss] bridge skipped (BRIDGE_BAD_RECIPIENT) -> cua driver recipient="鏌虫瘬鐞?"
```

`鏌虫瘬鐞?` 是「柳毓琳」的 UTF-8 字节被当作 GBK 解码后再写回 UTF-8 的典型双层乱码。
直接读 `.env` 确认第 50 行就是 `CYBERBOSS_CHECKIN_CHAT=weflow:鏌虫瘬鐞?`——不是显示问题，是文件内容坏了。

连带影响：

- checkin 路由解析不到人，bridge 拒绝（`BRIDGE_BAD_RECIPIENT`），回退到已禁用的 CUA writer，直接失败；
- `deferred-system-replies.json` 里积了两条当天 checkin（12:19「中午了…」、13:47「十一月最后一天…」），
  `senderId` 也是 `鏌虫瘬鐞?`，于是每轮重试都再撞一次 `BRIDGE_BAD_RECIPIENT`；
- 同一批被写坏的行还有 60（`WEFLOW_WINDOW_LABELS`）、85/136（注释）、87/89（CUA 名单），
  但 WeFlow inbox 与 CUA 在本部署都是关闭的，暂时只有 50 行真的影响行为。

## Decision

- 先备份 `.env`（`.env.bak-env-mojibake-<ts>`），再按行号精准替换：
  - 50 → `CYBERBOSS_CHECKIN_CHAT=weflow:柳毓琳`
  - 87 → `CYBERBOSS_WECHAT_CUA_ALLOW_PEERS=柳毓琳,美女,文件传输助手,Ally`
  - 89 → `CYBERBOSS_CUA_CHAT_BY_TALKER=柳毓琳=柳毓琳,美女=美女,文件传输助手=文件传输助手,Ally=Ally`
  其余行（含 ASCII 的 wxid/开关）字节不动，保留原有 CRLF/LF 混排。
- 清空 `deferred-system-replies.json` 的两条历史 checkin（备份为 `.bak-mojibake-<ts>`）：
  它们是按旧窗口生成的消息，补发反而制造"迟到的中午问候"；下一次 16:10 的 checkin 会用修好的路由正常发出。
- 不做程序化反解：`encode('gbk').decode('utf-8')` 对「美女」「文件传输助手」有效，但「柳毓琳」「大号/小号」
  在原始坏化时已经丢字节（出现 `?`），反解只能得到 `柳毓?`，所以按已知值手写更可靠。
- 没有动第 60 行 `WEFLOW_WINDOW_LABELS` 与两条注释：前者在 `CYBERBOSS_ENABLE_WEFLOW_INBOX=false`
  下不参与任何路径，后者只是注释；它们仍带乱码，等用到 WeFlow inbox 时再按实际窗口名重建。

## Testing

- 重启后日志：`checkin reply route weflow:柳毓琳`、`next checkin in 88m at 16:10`；
- 全文统计 `BRIDGE_BAD_RECIPIENT` 只剩修复前那 1 条，之后 240 轮轮询没有新增；
- 服务：`Bridge running PID 2172`、`polls=240 errors=0`、`pendingInboundCount=0`；
- `.env` 第 50/87/89 行用 UTF-8 读回均为正确中文。

## Alternatives considered

- **程序化反解所有乱码行**：最强理由是能一次修干净、不依赖人工抄写。否掉的原因：原始转换丢过字节
  （`?` 替换），反解会得到半截名字，写回后更隐蔽；已知目标值只有几个，手写更安全。
- **把 `CYBERBOSS_CHECKIN_CHAT` 改成 wxid**：最强理由是 wxid 不会乱码。否掉的原因：bridge 的
  recipient 解析要的是会话显示名（标签），wxid 形式会被判 `BRIDGE_BAD_RECIPIENT`；标签才是这条链路的地址。
- **保留 deferred 里的两条 checkin 让它自动补发**：最强理由是"消息不该丢"。否掉的原因：它们带的是坏
  senderId，改字段等于伪造一次迟到的系统问候；清空后下一轮 checkin 会自然覆盖这个时段。
- **在启动时检测 .env 乱码并告警**：最强理由是从此不会再静默坏掉。否掉的原因：本轮先修数据；
  真要防复发应该在"写 .env 的工具"上加编码约束（PowerShell 的 `Add-Content` 默认 ANSI 就是元凶），
  那是另一篇笔记的范围。

## Consequences

- 收益：checkin 路由恢复为 `weflow:柳毓琳`，不再每天撞 `BRIDGE_BAD_RECIPIENT`；延迟队列清空后不再循环重试。
- 收益：`.env` 里真正影响行为的三个中文值已按 UTF-8 写回，并留了可回滚备份。
- 代价：第 60 行与两条注释仍是乱码；如果以后启用 WeFlow inbox，需要按实际窗口名重建 `WEFLOW_WINDOW_LABELS`。
- 未覆盖：这次 14:35 的 bridge 崩溃本身（0xC0000409 / STATUS_STACK_BUFFER_OVERRUN，无事件日志、无 stderr 栈）
  与乱码无关，仍是待查项；本笔记只修了它顺带暴露出来的配置损坏。
