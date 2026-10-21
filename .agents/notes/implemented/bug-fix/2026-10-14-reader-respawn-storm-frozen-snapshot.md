# Agent Note: reader 换代的记账 bug —— 6200 次重启、快照冻结在 11:20（2026-10-14 不回复事故）

Status: implemented

## Problem

2026-10-14 白天，操作者报「消息未回复」。现场（22:00 取证）看上去完全是另一回事：

- 机器人活着（`cyberboss.pid` = 30700，10:46 起），`inbox stats` 每 20s 一行、`polls=2190`、`delivered=0 suppressed=0 deferred=0`；
- **明文快照缓存的 4 个库全部冻结在 11:20:30**，而源库当天一直在写；`bot 的 lastUserInboundAt` 停在 10:42，一整天没读到任何东西；
- 同一时刻场上有 **9 个 `python -u scripts\wechat-db-inbox-read.py --serve`**（全部是 30700 的子进程），最老的 11:18 起；
- `.err.log` 里 `reader exited … code=1` **12469 次**（`stats.errors=43727`），`.out.log` 里 `reader started … start=#6241`；每次新 reader 都会 `reaped leftover reader pid=… (sibling-same-owner(parent=30700))`。

这与 [10-13 那篇](2026-10-13-wechat-db-reader-single-instance-cache.md) 同一个终态（快照冻结 → 机器人聋），但触发机制是**新的一环**，那篇的「已知缺口 #1」正是它：*"不能确定那几次 `child.kill()` 是没生效、还是控制路径丢了引用"* —— 是后者。

## 机制（按日志顺序，逐环有现场证据）

1. **一个 20s 超时是全部的开始。** reader 在 11:0x 前后开始变慢（`.err.log` 开头就是一串 `slow poll costMs=2515…11348`，缓存库当时 550KB 级、源库 WAL 一直在动），一 poll 撞上 `DEFAULT_REQUEST_TIMEOUT_MS=20000` → `kill("request timeout")` → 日志 `reader kill did not take: pid=26044`（3s 未退出即告警）。
2. **`kill()` 先摘引用，再等一个不会来的退出。** `this.child = null` 之后，`request()` 里的冷却判据是 `if (this.lastExit && …)` —— **`lastExit` 还是 null**（进程没退出），于是**冷却被跳过**，下一次 poll 立刻 `start()`，在旧进程还活着时起了 #2。
3. **迟到的 exit 清掉了新 child 的引用。** 26044 最终 SIGTERM 退出，它的 `exit` 处理器无条件 `this.child = null`，而此时 `this.child` 已经是 #2 —— **worker 从此丢掉了手上唯一活着的 reader**，且没有任何地方记得它。
4. **换代变成自持循环。** #2 活着但不在引用里 → 下一次 poll 又 `start()` → 新 reader 启动时按 10-13 的登记规则把"上一代"（同父 #2）`reap` 掉 → #2 的迟到 exit 再把引用清成 null → 如此往复，每轮 ≈ 冷却 5s + 轮询 0.8s。实测 6241 次 spawn / 11.3 小时。
5. **孤儿把冻结钉死。** 被 reap 的只是"登记里的那一个"；输掉登记竞态的那些进程没人收，就成了 9 个持着 `<cache_dir>/*.db` 句柄的孤儿。只要有一个在场，任何 reader 的 `os.replace` 都撞 `WinError 5`，于是**每个 reader 都降级沿用旧快照**（`DecryptCache.ensure` 的既有取舍）—— 读侧不报错、`stats` 照常、`delivered` 不动。
6. **判据**：冻结起点（11:20:30 的 mtime）+ `lastUserInboundAt=10:42` + `delivered=0` 三者对齐；用**干净缓存目录**的读探针（`scripts/wechat-db-read-probe.js` + `CYBERBOSS_WECHAT_DB_CACHE_DIR=<tmp>`）一跑，"真相"立刻出来：只差 1 条未读（peer 的「还是没有多次换行」），`delivered=2`、`maxLagMs=13943001` —— 即"读了没回"与"根本没读"的分界。

## Decision

1. **`worker.js` 认账**（根治，本次唯一的行为改动）：
   - 新增 `this.children`（本 worker 起过、还没见退出的全部 child）+ `killReasons`；`start()` 只在这个集合为空时被调用；
   - `exit` 处理器**只在还是当前 child 时**清引用（`if (this.child === child)`），迟到退出再也偷不走新 reader；日志按 child 记原因（`unexpected / replaced / request timeout / stopping`）；
   - 换代走 `ensureChild()` 单飞：先把上一个 `askToDie` → `reapLeftovers()` 有界等待（默认 `killVerifyMs`，25ms 轮询）→ 仍未退出就**保留引用并告警**（下一次换代再试），然后才 `start()`。杀不掉的进程不再变成"谁都不知道的孤儿"，而是"worker 每次换代都会再敲一次门"；
   - `request()` 保留同步快路（活着就写、没有残留就同步 spawn），只有"还在死"的残留才让它等 —— 生产语义不变，测试里"先写后读 outbox"的假设也不破。
2. **读库侧加第二条命：共享快照被占时改用私有快照**（`db_crypto.DecryptCache`）：`ensure()` 的 `os.replace` 失败后，不再直接降级，而是换本进程独占的 `<cache_dir>/<name>.pid<PID>` 再解一次；成功则**粘住**这个私有名（`path_for()` 记录，`db_reader` 关连接也按它关），失败才回到"沿用旧快照 + 告警"。**新鲜度优先于共享**：多占 0.7MB 磁盘，好过整条入站静默冻结。私有副本在干净退出时删除；被强杀留下的由下一代 reader 启动时按进程表清理（`prune_dead_snapshots`，连同几十个 `<name>.<pid>.part`）。
3. **老 agent 的进程清理不需要新工具**：现场 9 个孤儿用一次 `Stop-Process` 收掉即可；代码上线后同类残留会被 `reapLeftovers`（worker 侧）与 `plan_for`（reader 侧）接管。

## Alternatives considered

1. **只加 reader 侧的"清扫所有同父兄弟"（把登记从单持有者扩成花名册）。** 最强理由：它直接消灭"输掉登记竞态的孤儿"，且不依赖 worker 的记账正确性。否决：需要在缓存目录维护一份可变花名册（多文件/多写者），而杀手判据仍要靠 pid + 父进程 —— 而那正是**已经出错过的那条链**；先修"引用被偷走"这个真因，孤儿就不再产生，清扫只是兜底（私有快照那条已经覆盖了兜底该管的事）。
2. **每个 serve 进程独立缓存目录（10-13 已否过一次）。** 最强理由：冲突从根上消失，一行改动。否决理由与 10-13 相同（明文微信数据按进程数翻倍、`docs` 与探针工具都建立在"一份共享快照"上），且它治不了 churn 本身 —— 6241 次重启仍在，只是每次都能成功解密（CPU 与日志噪声照旧）。私有副本只在**冲突发生时**才多占一份，是同一个思路的无痛版本。
3. **把 20s 超时调大，绕开第一次超时。** 最强理由：本次确实由一次超时触发，调大有即时效果。否决：超时是必要的闸（卡死的 reader 必须有出口），且它治标 —— 迟到的 exit 依然会偷引用，下一次任意的 reader 死亡仍会开启同一条循环。
4. **只修 `kill()` 后的冷却判据（`lastExit` 为 null 时也按 `lastSpawnAt` 冷却）。** 最强理由：改动最小，正好挡住"旧进程还活着就 spawn"的第一步。否决：不够 —— 即使放缓到 20s，迟到 exit 依然清掉新引用，循环只是变慢；且 `start()` 在"上一个 child 还在"时会真的叠两个 reader 到同一缓存上，那本身就是 10-13 事故的形状。
5. **让 `DecryptCache.ensure()` 直接抛错，逼运维修孤儿。** 最强理由：故障可见性最好，"读侧报错"比"读旧数据"更诚实。否决：入站整条链路会因此瘫掉（会话列表/消息都读不出来），而"略旧但仍可读"是有意的既有取舍；新方案在不牺牲可用性的前提下把"新鲜度"补回来。

## Consequences

- **收益**：换代不再丢引用 → 不再产生孤儿 → 快照不再冻结；实测重启后 `start=#1`、只有一个 reader、缓存 mtime 跟随源库推进、`errors=0`。私有副本这条即使将来又出现共享冲突，入站也不会再静默冻结（读到的至少是新的）。
- **代价**：`worker.js` 的状态比原来多（children 集合、单飞 promise）；一个杀不掉的进程会被反复敲打并每次告警一行日志（有意：那是个需要人看的异常态）。共享快照被占时每进程多一份解密产物（0.7MB 级/库）与一次额外解密；`cooperate` 场景（探针与机器人同时服务）从"双方都冻"变成"探针自己读一份私有快照"，磁盘换新鲜。
- **未做**：没有把"共享名被占"升级成告警级事件（现在是一行 warning，`stats` 里没有计数器）；没有为 `replayOnStart` 补"热重启也能重放积压"的通路 —— 实测 `state.initialized` 一旦为 true，这个开关就是空转（本次想用它补投积压时才发现，见发送侧那篇）。

## Verification

- `node --test test/wechat-db-worker.test.js` → **16/16**，其中新增「a reader that dies late does not orphan its replacement」在旧代码上先红（`children.length === 3` / 没有二次 kill）再绿。
- `node --test test/wechat-db-snapshot-contention.test.js`（新）→ **5/5**：共享名被真实句柄占住时用私有副本、私有名粘住、干净退出删除、两个名字都被占时"沿用旧快照 + 告警"的既有降级仍在，以及残留清理**放过"pid 活着但已经不是 python"的复用情况**。旧 `db_crypto` 上该组断言为红（返回共享名 + 旧内容），已用 `git show HEAD:` 的旧文件核对过。
- `node --test test/wechat-db-reader-lock.test.js test/wechat-db-inbox.test.js test/wechat-db-media-resolver.test.js` → 41/41。
- **生产**（22:21 清掉 9 个孤儿 → 22:22 重启；23:39 第二次重启带上发送侧改动）：`reader started pid=3656 start=#1`、进程表只有一个 reader、缓存 4 个库 mtime 22:39:30–31、`stats delivered=0 … errors=0`；此后 `last-rows` 探针证明新消息被读到并被回复（见发送侧那篇的端到端探针）。

## 已知缺口

- 第一次 `kill()` 为何 `did not take`（reader 在 TerminateProcess 后 3s 仍在）没有单独复现；进程确实被杀（随后 exit），所以大概率是 node 侧 3s 内还没处理 exit 事件。修复不依赖这个答案：无论哪种，换代都会等它真的退出。
- 残留清理的判据是"写下它的 pid 现在还是个 python 吗"（不是"pid 还在不在"）：pid 被 svchost/浏览器这类进程复用时，那份 `.part` 会被收掉 —— 这正是现场 3 个 659KB 残留留下的原因。反向的误删窗口仍在理论上存在（一个真正的 python 进程恰好复用了那个 pid，于是它对应的死 reader 的半成品被留下），代价只是磁盘，不影响正确性。
