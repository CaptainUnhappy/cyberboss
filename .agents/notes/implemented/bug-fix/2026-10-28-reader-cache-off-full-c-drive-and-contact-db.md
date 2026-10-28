# Agent Note: reader 缓存迁出写满的 C 盘；contact.db 跟随缓存目录

Status: implemented

## Problem

2026-10-28 00:05 起，`wechat-db` reader 反复 `reader did not answer within 45000ms`，每 45s 被 SIGTERM 后重启，`inbox stats` 停在 polls=7710；`cyberboss-pipeline-activity.json` 的原子替换还报 `EPERM rename`。C 盘此时 100% 满（201G 用 200G，剩 347MB）。

隔离探针：同一份源库（`D:\xwechat_files`）改用 D: 缓存后，`ping+sessions+snapshot` 4–11s 完成；C: 缓存下生产 reader 一直卡住。判定是缓存所在盘写满导致 reader 卡死（解密临时文件与快照替换都落在缓存盘）。

第二个独立故障：缓存搬到 D: 后，桥的 `DEFAULT_CONTACT_DB` 仍指向旧的 `C:\Users\79388\.cyberboss\wechat-db-cache\cyberboss-wechat-db\contact.db`（已删除）。标签寻址（`柳毓琳`）因此 `BRIDGE_BAD_RECIPIENT`，回退到已禁用的 Cua writer，**回复发不出去**——即使入站已经恢复。

`.env` 是 git-ignored 的，生产机的缓存目录由它决定；这条部署事实必须留下，否则下一个人只会看到"联系人对不上"。

## Decision

- 生产 `.env` 增加 `CYBERBOSS_WECHAT_DB_CACHE_DIR=D:\cyberboss-data\wechat-db-cache`（D: 当时约 23GB 空闲）；旧的 C: 缓存删除（可重新生成），并清理了约 1GB 旧 Temp 文件。
- `src/integrations/wechat-bridge/client.js` 的 `contactDbPath()` 在未显式指定 `CYBERBOSS_WECHAT_BRIDGE_CONTACT_DB` 时，优先用 `CYBERBOSS_WECHAT_DB_CACHE_DIR + "/contact.db"`，其次才回落到旧的固定路径。标签寻址与 reader 的快照因此永远在同一目录。
- `test/wechat-bridge-recipient.test.js` 新增 "the contact database follows the reader cache directory"：缓存目录优先、显式路径优先、两者都没有时保留旧默认。

## Verification

- 隔离探针（D: 缓存）：`ping+sessions+snapshot` 4–11s；全 5 chat 11s。
- 生产：02:32 启动后 reader 正常，`stats polls=120`、`errors=0`；`wechat-db-inbox` 恢复投递。
- 出站：`tools/jqr/wx_hook_bridge/bridge/control/sends.jsonl` 出现 `{"requested":"柳毓琳","resolvedTo":"wxid_ubo0cy5xh4px22","ok":true,"message":"success","transport":"http"}`（2026-10-28 02:28 左右），标签寻址恢复后回复真的发出去了。
- `node --test test/wechat-bridge-recipient.test.js` 4/4；`npm run check` 通过。

## Alternatives considered

- **只清 C 盘、缓存留在原处**：最强理由是零配置。否决原因：这块盘长期 100%，缓存写失败会再次把 reader 拖死；D: 有空间且缓存可重建，迁走更稳。
- **把 contact.db 的路径硬编码到新位置**：最强理由是改动最小。否决原因：换机或换缓存目录就再次失配；env 派生让两者只有一个事实来源。
- **把整个 `~/.cyberboss` 都搬到 D:**：最强理由是一次性解决所有 C 盘压力。否决原因：状态目录是产品契约（reader/inbox/outbox/models 都按它解析），搬家面大且需要迁移脚本；本次只迁热路径。
- **让桥回退到 Cua 处理标签**：最强理由是不用管 contact.db。否决原因是本部署的 CUA writer 已显式关闭（2026-10-16），回退只会得到第二个错误。

## Consequences

- 收益：reader 不再受 C 盘容量影响；标签寻址与 reader 共享一个缓存目录，搬家/换盘只需改一个 env。
- 收益：出站恢复，`sends.jsonl` 有 `ok=true` 的证据，不再静默失败。
- 代价/限制：桥的标签寻址依赖 reader 已经生成 `contact.db`（首轮 poll 之后）；reader 没起来时标签寻址仍会失败（错误会明确报 `BRIDGE_BAD_RECIPIENT`）。
- 代价/限制：生产 `.env` 是 git-ignored 的本地事实，新机器需要重新设置这个变量，否则会回到旧的 C: 默认路径。
- 未做：C 盘写满的根因（谁占满了 200GB）没有定位。02:50 复查时 C: 已回到约 19.5GB、D: 约 137GB 空闲（外部清理，未归因于本次改动）；本次只清 Temp 与旧缓存。后续要么查大文件，要么把更多状态迁到 D:。
