# Agent Note: reply-obligations 的 recovered_corrupt 历史标记已清掉

Status: implemented

## Problem

2026-11-30 另一个会话在搬 `.cyberboss` 时顺手指出：`reply-obligations.json` 用 PowerShell 的
`ConvertFrom-Json` 解析会抛异常，文件里还挂着 `"integrity":{"status":"recovered_corrupt",
"recoveredAt":"2026-10-08T08:36:13.229Z","lastError":"reply obligation entry schema is invalid"}`。
如果不查，会被当成"义务对账现在就是坏的"。

实测结论：**文件本身是好的**。Node 侧 `JSON.parse` 正常，199 条义务（suppressed 124 / verified 60 /
timed_out 11 / deferred 3 / failed 1）；PowerShell 5.1 的 `ConvertFrom-Json` 报错更像读取时机/深度限制
（文件 350 KB、单行很长），不代表数据损坏。`recovered_corrupt` 只是 10-08 那次事故留下的历史标记，
`normalizeState` 会原样保留它，于是它跟着文件一直传到今天。

## Decision

- 先备份 `reply-obligations.json.bak-integrity-<ts>`，再把 `integrity` 改成
  `{"status":"healthy","recoveredAt":"","lastError":""}`。
- **必须紧接着重启 bridge**：应用启动时已把旧状态读进内存，下一次保存会用内存里的
  `recovered_corrupt` 覆盖文件；重启后 `normalizeState` 读到 `healthy`，此后一直保持。
- 用 WMI 分离方式重启（`Win32_Process.Create`），重启后核对：integrity=healthy、义务数仍是 199、
  `cyberboss-env-check -Mode Status` healthy、钩子 19088 正常。

## Testing

- `node -e` 读取：`{"status":"healthy","recoveredAt":"","lastError":""}`，obligations=199；
- 重启后再次读取仍为 healthy（证明不是只改了文件、被内存覆盖）；
- 服务 `Bridge running PID 7224`，env check healthy。

## Alternatives considered

- **直接删掉整个文件重建**：最强理由是彻底干净。否掉的原因：会丢掉 199 条义务里的 verified/timed_out
  记录与 `deferred` 三条未完成项，对账上下文断了；只改标记风险最小。
- **不改，留着历史标记**：最强理由是不碰运行态。否掉的原因：它会被下一个维护者当成现行故障，
  正是这次误判的来源；标记本身已经失去信息价值。
- **写个迁移脚本自动修**：最强理由是可复用。否掉的原因：一次性数据修复，脚本会长期躺在仓库里承担维护成本；
  备份 + 一次编辑 + 重启已经足够，过程写在本笔记里。

## Consequences

- 收益：义务文件不再自称损坏，后续排查不会被误导；199 条历史义务原样保留。
- 代价：需要一次 bridge 重启（无在飞 turn、队列为空时执行，无消息损失）。
- 边界：PowerShell 5.1 的 `ConvertFrom-Json` 对该文件仍可能报错——那是解析器限制，不是数据问题；
  判断文件健康请用 Node/应用自身。
