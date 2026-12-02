# Agent Note: 第二个微信实例的 uin 没被读到，图片全部解不开

Status: implemented

## Problem

2026-11-30 起，Ally 账号（`wxid_ty69l7hjiqt012`）收到的图片全部变成
`[图片]（本地文件未取到：no image key decrypted this file）`，而 Azzy 账号的图片正常。

现场核对：

- 消息行 `localId=1632`（柳毓琳，15:54）的 `packed_info_data` 里 md5 是
  `14b81f32…`，磁盘上确实有 `14b81f32…_h.dat`/`_t.dat`，V2 文件头完整；
- 用 `derive_image_keys` 现有的全部候选 key 解密，`decode_dat` 全部失败；
- 全盘 163 个 `.dat` 逐个试，**0 成功**；而 Azzy 目录下 40 个 `.dat` **全部成功**；
- 扫描两个 Weixin 进程共 ~2GB 内存（ASCII 与 UTF-16 两种形态、170 万个候选串），找不到能解 Ally 图片的 key。

根因在 `scripts/wechat-db-inbox-read.py` 的 `derive_image_keys`：它只在
`%APPDATA%\Tencent\xwechat\net\kvcomm` 里找 uin。多开微信时**每个客户端一个网络目录**：
`net/kvcomm` 里只有 Azzy 的 `3472089850`，Ally 的 `246794235` 在 **`net_1/kvcomm`**，
从未进入候选列表。于是 Ally 的 key 从未被尝试，所有图片都报"没有 key 能解开"。

旁证：账号目录后缀就是 `md5(str(uin))[:4]`——`md5("3472089850")[:4] = 9e02` 对应
`wxid_s3178hwvzsl922_9e02`，`md5("246794235")[:4] = f2b4` 对应
`wxid_ty69l7hjiqt012_f2b4`，据此定位到 Ally 的 uin。

## Decision

- `derive_image_keys` 改为遍历 `%APPDATA%\Tencent\xwechat\net*/kvcomm`（`net`、`net_1`、`net_2`…），
  每个目录都按原规则提取 uin，再做 `md5(uin + wxid)` 派生。
- `.env` 增加 `CYBERBOSS_WECHAT_IMAGE_UINS=246794235,3472089850` 作为显式兜底：
  即使将来网络目录改名或 kvcomm 被清，reader 仍有正确 uin 可用（读取器本来就支持这个变量）。
- 解密候选顺序不变：环境变量 uin → 各 net 目录 uin；命中即用。

## Testing

- 新增 `test/wechat-db-image-keys.test.js`：伪造 `APPDATA`，在 `net/kvcomm` 与 `net_1/kvcomm`
  各放一个 uin 文件，断言派生结果同时包含两个账号的 key。
- `node scripts/wechat-db-image-report.js wxid_ubo0cy5xh4px22`：
  `keyFailures` 从 17 降到 **0**，localId=1632 解出 955x344（`_h` 变体，quality=fallback）；
  另外两张仍走缓存 original。

## Alternatives considered

- **把 key 硬编码进代码/配置**：最强理由是最快。否掉的原因：key 随 uin 派生、重登会变；
  `CYBERBOSS_WECHAT_IMAGE_UINS` 才是设计好的入口，硬编码会在下一次换号时再坏一次。
- **继续从进程内存扫 key**：已经扫了 ~2GB、ASCII 与 UTF-16 两种编码、170 万候选，
  仍未命中；Ally 的 key 很可能根本不以明文串存在。性价比远低于直接修 uin 列表。
- **暴力枚举 uin**：靠 `md5(str(uin))[:4] == "f2b4"` 过滤后仍需枚举 32 位空间，
  Python 要跑近一小时；而 `net_1/kvcomm` 里本来就有答案。
- **改用微信 CDN 重新下载并解密缩略图**：最强理由是能绕开本地 key。否掉的原因：
  要重写 CDN 协议（aeskey/cdnthumburl），工程量与风险都远超补一条目录遍历。
- **只加环境变量、不改代码**：能立刻恢复，但下次换机/清目录仍会踩同一个坑；
  代码修复才是根治。

## Consequences

- 收益：Ally 账号的图片恢复解析；多开微信（net_1/net_2）从此都能拿到各自 uin。
- 收益：`keyFailures` 可从 17 降到 0，错误文案不再是"没有 key 能解开"。
- 代价：派生会多读几个目录、多算几个 md5，忽略不计。
- 边界：只有 `_h` 变体存在时质量是 `fallback`（如 955x344），不是原图；
  原图仍需微信自己下载完成（`_h.dat` 与 `.dat` 是不同变体）。
- 未覆盖：wechat-image-keys.json 里那条 8 月的旧 key（Azzy 的 `31ab4ea8…`）仍然保留，
  它是 CLI inbox 的缓存，与 DB reader 的派生互不影响。
