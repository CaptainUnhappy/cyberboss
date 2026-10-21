# Agent Note: 一个缓存目录只允许一个读库进程（2026-10-13 不回复事故）

Status: implemented

## Problem

2026-10-13 生产：机器人不回微信消息，但**读侧看上去是活的** —— `wechat-db inbox stats` 每 24s 一行、`polls` 78600+、`lastPollMs` 100ms 量级、`deferred=0`。不活的是数字：

- `delivered` 停在 **5**、`lastLagMs` 卡在 **206019ms**（最后一条投递在 00:48 前后）；
- 明文快照缓存 `…\wechat-db-cache\cyberboss-wechat-db\*.db` 的 mtime 停在 **00:48:12**，而源库 `D:\xwechat_files\wxid_ty69l7hjiqt012_f2b4\db_storage\{session,message,contact}` 在 17:28–17:29 仍在写；
- `stats.errors` 只涨不降（123→129）；真正的错误不在 stdout 日志里，而在同名的 `.err.log`：`reader did not answer within 20000ms` ×24、`reader is down (exited …ms ago: code=null); not restarting yet` ×98、`reader exited (code=null signal=SIGTERM)` ×5；
- 现场同时活着 **6 个** `python -u scripts\wechat-db-inbox-read.py --serve`（操作者清点），**全部是同一个 node（9752）的孩子**，最老的一个已跑了 17 小时；清掉 5 个后不到 10 分钟，worker 又 spawn 了一个新的（17:31:19），而被保留的那个旧 reader 仍活着 —— 拒绝访问照旧。

## 机制（每一环都有现场证据）

1. **失败点是改名，不是权限。** 日志原文是 `重新解密 session.db 失败（[WinError 5] 拒绝访问）: '…\session.db.part' -> '…\session.db'`：`.part` 写得出来（缓存目录可写，操作者实测过），被拒的是 `os.replace` 覆盖**目标文件**。Windows 下 sqlite 打开的句柄不允许 DELETE，所以只要另一个进程正拿着 `session.db`，这次替换必然失败。排除 Defender/ACL：ACL 会连 `.part` 一起拒；失败点集中在替换那一步，且只要多一个 reader 在场就复发。
2. **谁在写 `.part`**：`db_crypto.decrypt_database()`（先写 `<dst>.part`，再 `_replace_with_retry`）。多个 serve 进程共享同一个 `<dst>` 名：既互相挡住替换，也可能把对方写到一半的 `.part` 发布出去（**同一段代码里的第二个缺陷**，见 Decision 第 4 条）。
3. **降级设计把"报错"变成了"静默变旧"**：`DecryptCache.ensure()` 在替换失败时**沿用已有一份快照**，只记一行 warning（有意的取舍：宁可数据略旧，也不要整条读侧报错）。于是每个进程都冻在它最后一次成功解密的那份快照上 —— 读侧不报错、`stats` 照常推进、`delivered` 不再上涨。"不回复"就是从这一刻开始的。
4. **worker 看不见旧 reader**：`worker.js` 只持有它自己 spawn 的那一个 child。被漏掉的、更早一代的 reader 它没有引用、也没有 pid：既不杀，也不在日志里留下"reader 又起了一个"的痕迹（本次事故里 spawn/exit 在 stdout 日志里完全不可见，只能从 reader 自己的 `opened` 行推断）。
5. **churn 与冻结互相喂养**：每次 20s 超时会 `kill()` 当前 child、下一轮再重启（`reader is down … not restarting yet` ×98 = 冷却期内的轮询在报错），新 child 冷启动要重建快照；只要还有一个旧 reader 拿着文件，重建就继续失败。

**排查上最贵的一步**：`stats.errors` 涨了 129 次而 stdout 日志里一行对应错误都没有 —— stdout / stderr 被**分别**重定向到 `cyberboss.service.<stamp>.out.log` / `.err.log`（`scripts/cyberboss-service.ps1`）。不知道这一点，就会一直停留在"读侧正常、只是没人发消息"的假象里。这份笔记记下它，下一个排查的人不必再花两小时。

## Decision

**不变量：同一个缓存目录上同时只有一个 serve reader。** 它由读库进程自己守（worker 结构上守不住，见机制 4）：

1. **新增 `scripts/wechat_reader_lock.py`**：serve 进程启动时把自己（pid / 父 pid / 可执行文件 / 脚本名 / 启动时刻）原子写进 `<cache_dir>/.reader-lock.json`，并按**纯函数** `plan_for()` 处置上一个持有者：

   | 上一个持有者 | 动作 | 理由 |
   | --- | --- | --- |
   | 没有登记 / 登记读不出来 / pid 已消失 / pid 现在属于别的程序 / 登记的是别的脚本 | `takeover`：改写登记，**不杀** | 陈旧登记是常态（TerminateProcess 没有清理机会）；pid 复用绝不能误杀 |
   | 活着的 python，且**父进程 = 本进程的父**（同一个 worker 的上一代） | `reap`：先结束它再接管 | 这正是本次事故的形状 |
   | 活着的 python，且**父进程已经不在进程表里**（没人再要它） | `reap` | 上一代机器人死掉后留下的 |
   | 活着的 reader，但父进程是**另一个活着的属主**（探针、另一个检出） | `cooperate`：只记一行 `another live reader owns this cache dir`，照样登记并服务 | 互杀会让两边来回重启，比共享缓存更糟 |
   | 回收被关掉（`CYBERBOSS_WECHAT_DB_READER_REAP=0`） | `takeover`，不杀 | 唯一的破坏性动作留一个闸 |

   杀之前**再看一眼**目标必须仍然是 `python*`（`is_our_python`），并用 toolhelp（Windows）/ `/proc`（POSIX）确认它真的离开进程表；查不到进程表就降级为"未知"，不做任何破坏。登记文件是**建议性**的（谁最近在服务），不是互斥量。
2. **接线**：`--serve` 的 `serve()` = 登记 → `serve_loop()` → `finally` 摘牌；每个请求 `touch()` 一次（登记文件的 mtime 就是心跳）。一次性 `--chat` 调用（探针、计时脚本）**不登记、不杀**，行为完全不变。
3. **worker 生命周期可见**：`worker.js` 现在把 `reader started pid=… start=#N`、`reader exited pid=… code/signal (谁结束的)`、以及 `reader kill did not take: pid=…`（3s 未退出即告警）写进日志；`describe()` 增加 `pid` 与 `lastKillReason`。这是**唯一**能把"reader 被替换"和"reader 自己死了"分开的证据，本次事故里它完全缺失。
4. **临时文件名带 pid**：`db_crypto.decrypt_database()` 的 `.part`（与 `decrypt_to_bytes()` 的 `.mem`）改成 `<name>.<pid>.part`。这修掉的是同一段代码里的独立缺陷：两个写入者并发解密同一个库时，各自的半成品不能叫同一个名字，否则 `os.replace` 可能把对方写到一半的文件发布成"新快照"。

## Alternatives considered

1. **让 worker 在重启 reader 前先杀掉旧子进程。** 最强理由：故障就是"旧进程没被收掉"，而 worker 是唯一的发起方，改它最直接；而且不引入新文件格式。否决：worker 手里**根本没有**旧进程的引用 —— 泄漏恰恰表现为"它已经忘了这个 child"（没有 pid、没有句柄），它无从杀起；要杀就得从 node 里去枚举系统进程（PowerShell/WMIC 子进程，Windows-only、慢、还依赖外部工具）。同一个判定在读库进程内部只要一次 toolhelp 快照就够，而且**谁在服务缓存**这件事本来就该由服务者自报。
2. **每个 serve 进程用独立的 cache 目录。** 最强理由：冲突从根上消失，不需要任何登记或杀进程；实现只有一行（目录名带 pid）。否决：明文快照会按进程数翻倍落盘（这是**解密后的**微信数据，落一份已经足够敏感）；而且 `run`/探针/文档（`docs/wechat-db-inbox.md` 的 "give each a different CACHE_DIR"）与 `wechat-db-image-report.js` 这类工具都建立在"一份共享快照"之上，改布局等于同时改这些契约。
3. **用 Windows 命名互斥量（named mutex）代替登记文件。** 最强理由：进程被 TerminateProcess 时内核自动释放，没有"陈旧登记"这个状态需要处理。否决：它只能回答"有人持有"，不能回答"持有者是谁、该不该收掉"；拿到"有人持有"之后仍然要退出或等待，而**退出**会把整条入站变成"5s 冷却 → 启动 → 立刻退出"的循环（机器人继续聋），等待则等于把可用性交给一个看不见的进程。登记 + 判定规则同时提供了身份、父属主和回收路径，这是互斥量给不了的。
4. **只把 `.part` 改成唯一文件名。** 最强理由：改动最小、直觉上"避免冲突"，且确实修掉"半成品被互相覆盖"的完整性风险。否决：它治不了这次的病 —— 失败发生在 `os.replace` 的**目标**上（别人打开着 `session.db`），临时名唯一并不能让覆盖成功。保留为附带修复（Decision 4），并明确它不承担主责。
5. **什么都不动，只把 `stats.errors` 的成因写进文档。** 最强理由：读侧最终仍会恢复（只要旧 reader 自己退出），停机是"降级"而不是"崩溃"，符合"宁可数据略旧"的既有取舍。否决：旧 reader 不会自己退出（实测 17 小时），而冻结**没有时限**：`delivered` 可以永远停在 5。这是"机器人永远不回话"，不是"晚一点回话"。

## Consequences

**收益**

- 这一类故障（旧 reader 不走 → 快照冻结 → 机器人聋）现在**自愈**：任何一次新 spawn 都会按判定规则把同属主的残留收掉，此后缓存目录上只有一个服务者，重解密重新成功。
- 生命周期的三个事实（起了、怎么死的、杀没杀掉）第一次进入机器人日志，`reader kill did not take` 直接把"孤儿是怎么诞生的"指出来 —— 下一次不必再靠进程清点。
- 并发写入者不再能互相覆盖临时文件，"发布一份写了一半的快照"这个数据完整性隐患被消掉。
- 判据全是纯函数 + 注入进程表的单测（`test/wechat-db-reader-lock.test.js`，9 例），"什么时候会杀进程"是可枚举、可回归的行为，而不是散在代码里的 if。

**代价与限制**

- 多了一个磁盘产物（`<cache_dir>/.reader-lock.json`）与一个环境开关，读库进程启动时多一次进程表快照（毫秒级）。
- `reap` 是**破坏性**动作：只在"同一个父进程"或"父进程已死"时开枪，且杀前重新确认目标仍是 python；但工具链本身跑着别的 python（语音 worker、探针）时，规则仍然依赖"父进程"这一判据 —— 判错的代价是杀掉一个旧 reader（可被 worker 在 5s 内重启），不是杀错无关进程。
- `cooperate` 场景（探针与机器人同时服务同一缓存）**保持今天的行为**：两边共享、各自的替换可能失败、可能各自读到旧快照。这条路径没有变好，只是不再沉默。
- 本次修复不改变"20s 超时就杀 reader"的策略：单进程下重解密通常只需毫秒级（缓存库实测 70KB–550KB），但若真的慢到超时，churn 仍会发生 —— 区别是它不再能把缓存冻住。

## Verification

- **单测**：`node --test test/wechat-db-reader-lock.test.js`（9 例：判定表全部分支 / reap 只杀该杀的 / 外来属主不杀 / 关闸不杀 / 老旧登记不杀 / 摘牌只摘自己 / 坏登记与不可写目录降级 / 真实进程表自检 / serve 接线源码断言）+ `test/wechat-db-worker.test.js` 新增 4 例（spawn 日志、退出归属、stop 不是死亡、kill 没生效要报警）。
- **读侧回归**：`wechat-db-worker` / `reader-lock` / `inbox` / `media-resolver` / `video` / `merged-forward` / `image-upgrade-swap` / `expand-fetch` 共 87 例、86 通过 1 跳过（既有条件跳过：本机真实预览文件），`npm run check` 通过。
- **活体回收（真实进程，临时缓存目录）**：先起 reader A（登记 `pid=18796, parentPid=3732`），再由同一父进程起 reader B —— B 打印 `reaped leftover reader pid=18796 (sibling-same-owner(parent=3732))`，A 被真实 `TerminateProcess`（返回码 1），登记改写为 B，B 收到 `stop` 干净退出后登记文件消失。这是本次唯一会**杀进程**的代码路径的实机证明。
- **生产（2026-10-13，全程未碰微信客户端）**：
  1. 17:45:22 看门狗按自己的 canary 判据做了机械 `Restart`（日志：`Stopping Bridge process tree rooted at PID 9752` → `Bridge PID: 37272`），旧实例的两个 reader 随 node 退出而自行结束（stdin EOF → serve 循环结束）。
  2. 新实例在 17:46–17:48 卡在运行时初始化（err：`dsh request timed out: initialize`，与本次改动无关；`bootstrap ok` 之后再无输出，inbox 从未启动），`ls` 里没有任何 reader。
  3. 看门狗把下一次修复**推迟**（`action: deferred_not_idle`，canary 未到期），于是按服务约定重启：停掉那棵空转的树（`shared-start.js` + `bin/cyberboss.js` + dsh 子进程），用 `node scripts/shared-launch.js --stdout/--stderr cyberboss.service.<stamp>.{out,err}.log` 起新实例。**这是本轮唯一一次人工重启，原因是"实例已启动失败、看门狗不再接手、且验证必须有活的 inbox"，操作前已在汇报里写清。**
  4. 新实例 18:01 正常启动：`[cyberboss] wechat-db reader started pid=32088 start=#1`（本轮新增的生命周期日志，第一次在生产上出现）→ `[wechat-db reader: [wechat-db] opened …`。
  5. 四条硬证据：**只有一个 reader**（`32088`，父进程 = 新机器人 `23044`）；`<cache>\.reader-lock.json` = `{pid:32088, parentPid:23044, script:'wechat-db-inbox-read.py', …}`；缓存快照 mtime **从 00:48:12 跳到 18:01:25–18:01:28**（冻结解除，`message_0.db` 552,960 → 561,152 B，与源库一致）；新日志里 `WinError 5` 计数 **0**、`stats … delivered=2 suppressed=0 deferred=0 errors=0 lastPollMs=61`。
  6. 入站真的通了：两条停机期间到达的消息被投递 —— `delivered talker=wxid_ubo0cy5xh4px22 localId=345/346 direction=incoming lagMs≈2003484/2029541`（约 33 分钟的积压，lag 数字本身就是"冻结期间没读到"的证明）。
  7. 出站**仍差一步**（不是本次改动引入）：composer 里卡着崩溃前的旧草稿，`cua send` 按其设计拒绝打字 —— err 两次 `cua send unconfirmed … the message box already holds unsent text ("【进度】正在执行 pwsh：…"); refusing`，`reply-obligations.json` 里对应一条 `terminalOutcome=delivery_uncertain / lastError="the desktop send did not dispatch and nothing was typed"`。清掉草稿（`node scripts/cua-rescue-draft.js 柳毓琳 --clear`，或手动全选删除）后回复即可发出。本轮按"不碰客户端窗口"的约束没有替操作者点这一下。

## 已知缺口

- **漏杀触发条件没有复现**：能确定的是"6 个同父 reader 并存"与"其中若干存活 17 小时"，不能确定那几次 `child.kill()` 是没生效、还是控制路径丢了引用（两种形状在旧日志里都不可见）。修复不依赖这个答案：任何残留都会被下一代按父属主规则收掉，且 `kill did not take` 现在会说出口。
  - **2026-10-14 补：答案是"控制路径丢了引用"，且它是可以根治的。** 同形状事故再次发生（6200 次换代、9 个孤儿、快照冻结 11 小时），日志顺序把机制钉死了：`kill()` 先摘 `this.child`、而冷却判据 `if (this.lastExit && …)` 因进程还没退出而跳过 → 旧进程活着时就 spawn 了下一代 → 迟到的 `exit` 处理器**无条件** `this.child = null`，把新 child 的引用偷走。修法见 [2026-10-14 reader 换代记账 bug](2026-10-14-reader-respawn-storm-frozen-snapshot.md)：worker 用 `children` 集合认账、exit 只在仍是当前 child 时清引用、换代前有界等待旧 child 退出；本篇的登记规则保持原样，作为第二道闸。
- **前置版本的 reader 对新代码不可见**：它们不写登记，新读者无从得知（本次是一次性手工清理 + 让 worker 自行重启）。这只影响升级当次。
- **`cooperate` 路径仍是降级态**（探针与机器人共用一个缓存目录时），按 Mechanism 4 的取舍保持不变。
- **发送侧的崩溃残留**（composer 里的未发送草稿）不在本次范围内：机器人按设计不会覆盖它，需要操作者清一次；`delivery_uncertain` 的那条回复不会自动重发（想让它重发要等"延迟重试"或让用户重发那条消息）。
