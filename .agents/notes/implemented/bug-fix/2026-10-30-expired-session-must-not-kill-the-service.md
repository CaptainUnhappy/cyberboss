# Agent Note: ilink 会话过期不再拖死整个服务

Status: implemented

## Problem

2026-10-30，`cyberboss` 又一次"静默死亡"，但这次**有答案了**——上一轮给 launcher 加的那行日志第一次派上用场：

```
[cyberboss] The WeChat session has expired. Run `npm run login` again.
[cyberboss] service child pid=83412 exited at 2026-10-30T17:31:58.698Z code=1
```

（前一个实例同样：`pid=54952 exited at 2026-10-30T17:21:44.992Z code=1`。）

链条是这样的：`app.js` 的 ilink 长轮询（`channelAdapter.getUpdates`）收到 `errcode -14`（`SESSION_EXPIRED_ERRCODE`）→ `isSessionExpiredError` 命中 → `throw new Error("The WeChat session has expired. Run \`npm run login\` again.")` → 整个进程退出 1 → 看门狗 15 分钟后看到 `cyberboss` 死亡 + 活动快照 `activity_pid_mismatch`，按 `Restart` 拉起 → 新实例 boot 完再撞 -14，**~80 秒后又退出** → 循环。17:21、17:31 两次已经发生，本轮接手时服务是**down** 的（`cyberboss.pid` 为空），而看门狗的 2 小时/4 次预算就这么被烧掉。

关键在于：**这个部署真正在干活的两条腿都不需要这个会话。**

- 入站：`CYBERBOSS_ENABLE_WECHAT_DB_INBOX=true`，直接读微信库（`wechat-db reader started`，`errors=0`，死亡前一直在 poll）；
- 出站：`CYBERBOSS_WECHAT_SEND_BACKEND=bridge`，注入在 Weixin.exe 里的 wx_hook_bridge（`repair-verify` 的 `transport=wechat-bridge` 也证明了这条路是通的）。

也就是说：为了一条**辅助通道**的会话过期，把一条**健康**的通道整条杀掉，还要靠一个只有人能做的动作（`npm run login` 扫码）才能恢复。这是"一个输入源的过期被当成了进程级致命错误"。

## Decision

- `app.js` 的长轮询 catch 里，`isSessionExpiredError` 不再 `throw`：
  - `sessionExpiredStreak += 1`，首次与每第 10 次打一行
    `[cyberboss] The WeChat session has expired. Run \`npm run login\` again. (attempt N; the other inbound sources keep running)`；
  - `await sleep(SESSION_EXPIRED_RETRY_DELAY_MS)`（60s，比普通 500ms/2s 重试慢得多：对着一个死会话高频轮询没有意义）→ `continue`，进程继续用其它入站源服务；
  - `getUpdates` 成功时把 streak 清零（与 `consecutiveFailures = 0` 同步）。
- 两个纯函数 `shouldLogSessionExpiredAttempt(streak)` / `formatSessionExpiredAttempt(streak)` 负责"第一次 + 每第 10 次"的节流与文案，并从 `src/core/app.js` 导出以便单测。
- 不改 `npm run login` 的语义：这条通道要恢复仍然只能靠人扫码，日志每次都这么说。

## Verification

- 新单测 `test/app-session-expired.test.js`（2 条，全绿）：
  - 节流：0→false、1→true、2..9→false、10→true、19→false、20→true、`"3"`→false；文案含 `Run \`npm run login\` again`、`attempt N`、`the other inbound sources keep running`，缺省/非数字按 attempt 1 处理；
  - 源码断言：`isSessionExpiredError` 分支里有 `sessionExpiredStreak += 1`、`await sleep(SESSION_EXPIRED_RETRY_DELAY_MS)`、`continue`，并且**不再有**那句 `throw new Error("The WeChat session has expired…")`；常量 `SESSION_EXPIRED_RETRY_DELAY_MS = 60_000` 在。
- `npm run check` 退出 0（`src/core/app.js` 在 check 清单里）。
- 真机：服务本来已经 down（`cyberboss.pid` 空、`pid=83412` 于 17:31:58Z 退出）。用 `tmp/start-cyberboss.vbs` 重新拉起后 **pid 59984 越过 80 秒死亡窗口仍然活着**，活动快照按 10s 节拍更新，err 日志里是那行"已过期、其它入站源照常"的提示而**不是**退出行（见报告里的现场记录）。

## Alternatives considered

- **只让看门狗别重启（把"会话过期"判成 `weixin_login_required` / 不可机械修复）**：最强理由是它直接止住 churn，且看门狗里已经有 `waiting_for_login` / `weixin_login_required` 的既有语义可复用。否掉的原因：那只让机器人**一直躺着**等人扫码——而它的入站（DB 直读）和出站（注入桥）都是好的。对"维修"来说，先让服务跑起来，比先把告警变安静重要得多。
- **保留退出，但退出码区分（例如 90），让看门狗识别**：最强理由是退出语义干净、诊断明确。否掉的原因：还是让别人（人）来恢复服务；而且"以退出码表达通道降级"要求看门狗与服务脚本各维护一份码表，跨文件契约比现在这个局部改动更容易腐化。
- **在 app.js 里加自动重新登录/刷新 token**：最强理由是根治。否掉的原因：ilink 的登录需要人用微信扫码（`npm run login` 的交互流程），没有可脚本化的 refresh；而且那属于登录链路的功能开发，不是本轮故障的修法。
- **把整个 ilink 通道在配置里关掉（`CYBERBOSS_...`）**：最强理由是既然这个部署靠 DB 直读+注入桥，ilink 就是多余的。否掉的原因：`.env` 的通道/身份开关是操作者领域（本轮边界明确不碰端口与账号身份）；而且 ilink 可能还承载官方 bot 侧的入站，关掉会静默丢消息——降级并把话说清楚，比替操作者做取舍更稳妥。
- **只把重试延长（不 `continue`）**：最强理由是最小改动。否掉的原因：不 `continue` 就是继续走到 `consecutiveFailures += 1` 的普通重试路径，2s/30s 的退避对一个死会话毫无意义，而且日志会被 `poll failed` 刷屏——正是这条分支被单独拎出来的原因。

## Consequences

- 收益：一条辅助通道的会话过期不再导致整栈反复重启；服务在等人扫码期间继续用 DB 直读入站 + 注入桥出站正常收发（本轮已现场验证进程越过死亡窗口）。
- 收益：日志第一次把"这是降级、不是崩溃"和"要恢复得跑 `npm run login`"写在同一行，且不会刷屏（首次 + 每 10 次）。
- 代价：ilink 通道在重新登录前**确实**是坏的：官方 bot 侧的入站消息在这段时间收不到，而进程看起来是健康的。日志是唯一提示——看门狗的组件快照里还没有"ilink 会话过期"这一项，操作者若不看服务日志不会知道。
- 代价：`run()` 从此不会因为会话过期而返回；如果将来某个部署**只**靠 ilink 入站，这条降级会让它静默变哑（而不是退出）。届时需要把"是否还有别的健康入站源"作为条件——本轮没做这个判断，因为当前部署恒有 DB 直读。
- 未覆盖：`Restart` 循环 17:21 / 17:31 已经烧掉的修复预算、以及看门狗侧"登录需人工"的显式状态（`waiting_for_login` 只对 `StartWeixin` 生效），都还需要单独一轮。
