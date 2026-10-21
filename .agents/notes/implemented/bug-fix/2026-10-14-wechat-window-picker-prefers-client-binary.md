# Agent Note: 微信 Cua 找窗只认客户端本体，不认标题里带「微信」的窗口

Status: implemented

## Problem

2026-10-14 维修轮次实测：桌面同时开着两个标题匹配 `WECHAT_TITLE = /微信|Weixin|WeChat/i` 的窗口 ——

- 真客户端：pid 44964，标题 `微信`，`app_name="Weixin.exe"`，1107×866，会话列表里 `Ally` 等 8 行俱在；
- DeepSeek Harness 窗口：pid 7608，标题 `清理微信更新升级包 — DeepSeek Harness`，`app_name="DeepSeek Harness.exe"`，1920×1020，**自己也有会话列表和一个输入框**。

`findWeChatWindow` 的判据是「先按标题过滤，再按 `chatWindowScore` 挑结构最像聊天客户端的那个」，而 `chatWindowScore` 只看「窄的多行 ListItem ≥ 2」+「非搜索用 Edit」——Harness 窗口两项全中，分数与真客户端并列甚至更高，于是在 `scored.sort()` 里胜出（`matchedBy="chat-structure"`，日志里 `pid=7608`）。

后果是整条出站通道对着一个没有 `Ally` 的窗口说话：

- canary 连续 6 次失败，尾部错误 `no conversation row matching "Ally" in the chat list` / `could not open "Ally" (foreground click refused: …)`；
- 本轮 `node scripts/repair-verify.js --force` 第一次运行直接抛 `Error: no conversation row matching "Ally" in the chat list`（`sendWeChatCuaText` → `outbound.js:127`），而**微信本体登录着、Ally 会话就在列表里**。

标题命中只是「这个窗口提到了微信」，不是「这个窗口是微信」；把 Harness 自己生成的任务标题（本次任务恰好叫「清理微信更新升级包」）当成客户端身份，是判据本身选错了证据。

## Decision

- 新增 `WECHAT_APP = /^(weixin|wechat)\.exe$/i` 与 `isWeChatClientWindow(win)`（读 `list_windows` 已经返回的 `app_name`），`findWeChatWindow` 里把候选池改成两段：

  ```js
  const byTitle = all.filter((w) => WECHAT_TITLE.test(w.title || ""));
  const byApp = byTitle.filter(isWeChatClientWindow);
  const pool = byApp.length > 0 ? byApp : byTitle;
  ```

  即：**只要窗口列表里有属于客户端二进制的窗口，标题命中的其它窗口一律出局**；结构分与面积回退只在池子内部排序，不再承担「哪个才是客户端」的判断。
- `app_name` 缺失时（老驱动、以及降级到 CLI 的传输路径）`byApp` 为空，行为退回原来的纯标题规则 —— 弱，但不比改动前更差。
- 返回值新增 `titleCandidates`（标题过滤放进来几个）并让 `candidates` 表示**过滤后**的候选数：下次再出现这类抢窗，日志里 `candidates=1 / titleCandidates=2` 一眼就能看出是被二进制过滤掉的，而不是结构分没算出来。
- 顺手把这轮的诊断事实写进注释（含两个窗口的实测尺寸、`app_name`、报错原文），并补单测钉住。

## Verification

- `node test/wechat-cua-window.test.js`：4 条全绿。新增两条 ——
  - `a chat-like window of another binary never shadows the client`：Harness 窗口结构分更高也必须落选，`pid=44964`、`candidates=1`、`titleCandidates=2`；
  - `the binary filter does not depend on the client scoring`：客户端快照为空（结构分 0）时仍只它一个候选，`matchedBy="largest-window"` 如实标注是猜的。
  既有两条（promo 弹窗不抢聊天窗、无结构命中时按面积并在 `matchedBy` 说明）不变，证明没有把「弹窗」这类同进程窗口误伤 —— promo 与主窗的 `app_name` 同为 `Weixin.exe`，过滤后仍在同一池子里比结构。
- 真机探针（`tmp/pick-window15.js`，改前 / 改后同一时刻）：改前 `PICK pid=7608 title="清理微信更新升级包 — DeepSeek Harness" matchedBy=chat-structure candidates=2`；改后 `PICK pid=44964 title="微信" matchedBy=chat-structure candidates=1 titleCandidates=2`。
- 权威验证：`node scripts/repair-verify.js --force` → `ok=true`、`marker=REPAIR_OK_20261014T042402-6ca1da`，Ally 回执原文「服务重启验证收到，一切正常。REPAIR_OK_20261014T042402-6ca1da」（`~/.cyberboss/repair/verify-2026-10-14T04-25-08-166Z.json`）。同一条命令在修复前一次运行以 `no conversation row matching "Ally"` 退出 1。

## Alternatives considered

- **等 Harness 那个窗口自己改名 / 关掉**：最强理由是零代码改动，抢窗的直接原因就是那个窗口的标题，它一变判据就恢复正确。否掉的原因：标题来自**任务本身的名字**，任何与微信相关的会话都可能叫这个；真机验证期间它就一直在那里，而 canary 的失败是**持续 6 次**的。修脆弱判据，不去赌桌面上没有第二个「提到微信」的窗口。
- **把 `chatWindowScore` 调严（要求标题精确等于 `微信`、或要求行数更多）**：最强理由是仍留在结构判据里，不动 `app_name` 这个可能缺失的字段。否掉的原因：真客户端标题实测就是 `微信`，但**弹窗/子窗口同样可能叫 `微信`**（2026-10-01 的 promo 就叫这个），精确匹配挡不住本次的 Harness 窗口（它标题更长，能挡住），却会在客户端改标题（如带未读后缀）时反向失效；结构分再调也是同一条"谁更像聊天界面"的猜谜，而 `app_name` 是**身份**不是相似度。
- **直接过滤掉标题不等于 `微信` 的候选**：最强理由是一行就能挡住本次事故。否掉的原因：把「标题必须精确」当契约，等于否认 `Weixin`/`WeChat` 这些真实存在的标题变体（Windows 版本差异、语言差异），而这些变体恰恰是 `WECHAT_TITLE` 当初要容纳的。
- **改 `ensureConversation`：找不到行时换一个候选窗口重试**：最强理由是它对所有"pick 错了"的情形都更鲁棒，不止二进制这一种。否掉的原因：一次发送会变成多窗口试探（可能把消息打进错误的会话），而 pick 的错因是可判定的身份问题，应该在 pick 处修；重试式补救会把"确定性错误"变成"概率性交付"。
- **跑一次 `--force --reason queue` 的 canary 绕开预算**：最强理由是能立刻拿到一条绿色的 canary 记录来收掉本轮故障单。否掉的原因：`--reason queue` **不是看门狗自己使用的路径**（它只用 `repair_verification` / `user_demand` / `durable_backlog` / `routine` / `configuration_validation`），用假 reason 把一次 probe 塞进预算等于对账本说谎；预算耗尽本身就是设计内的抑制。

## Consequences

- 收益：出站找窗从"谁更像聊天界面"变成"谁是客户端进程"，harness / 安装向导 / 任何标题含微信的第三方窗口都不再可能抢到发送目标；canary 与 repair-verify 的失败根因（本轮）被消掉。
- 收益：`titleCandidates != candidates` 在日志里自解释，下一次同类抢窗不用再从头查窗口列表。
- 代价：判据开始依赖 `list_windows` 的 `app_name`；驱动若换名（如 `Weixin.exe` 之外的新可执行名）或降级到不返回 `app_name` 的传输，就退回旧的标题规则 —— 此时抢窗问题会重现（旧行为，不是新回归）。
- 代价：本轮**未提交**。工作副本里还有其它会话未提交的 14 个改动文件（含 `client.js` 里 78 行 `WM_RETURN` 窗口消息档，与本改动无关），单独 commit 会把别人未完成的工作一起带进来，因此代码与笔记都留在工作副本：`src/integrations/wechat-cua/client.js`、`test/wechat-cua-window.test.js`、本篇。
- 未覆盖：canary 自身仍是 `lastStatus=failed` / `consecutiveFailures=6`，且 routine（4/24h，实测 24h 内 6 次）与 urgent（4/24h）两条预算都耗尽 —— 它的下一次尝试由预算解冻时间决定（本轮被 `urgent_budget_wait` 记下的 `nextDueAt=2026-10-15T01:53:32.502Z`；`decideCanaryDue` 每次都会重算，该字段只是对外展示值）。本轮没有为了"看起来绿"去动预算或伪造 demand。
- 未覆盖：`Get-WeChatWindow`-之外的其余既知缺陷仍在（`Ensure-WeixinStarted` 只看进程、watchdog `Restart` 停 8776 桥不拉回、失败发送留下草稿卡住后续写入、`window-message` 档对未送达也报 `verified=true`），本轮按"一次只修一个故障"未动。
- **2026-10-16 补上这里留下的洞**：`app_name` 过滤挡得住"别的二进制"，挡不住"同一个二进制的两个账号"（本机 Ally/Azzy 多开）。现在候选跨多个客户端进程时 `findWeChatWindow` **直接拒绝**（`CUA_WINDOW_AMBIGUOUS`，除非显式 `CYBERBOSS_CUA_WINDOW_PID`），因为窗口记录里没有账号——**挑不到比挑错便宜**。同批把 CUA 写侧关掉，见[CUA 关掉，azzy 不再是服务可操作对象](2026-10-16-cua-disabled-and-azzy-off-limits.md)。
