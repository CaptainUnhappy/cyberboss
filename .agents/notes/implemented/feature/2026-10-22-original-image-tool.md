# Agent Note: 给 agent 一个「取原图」工具，而不是靠投递流程

Status: implemented

## Problem

2026-10-22 用户发了一张 1170×14496 的竖屏截图，机器人连续三次说「只有 64 像素宽」。

把链路拆开看：高清副本确实被下载到了本机（`83ac93…_h.dat`，1,488,053 B），读侧也能解出 1170×14496；但**投递那一刻**只有 64×800 的压缩副本，app 把那个路径写进了这一轮消息里。之后无论怎么「再看一次」，agent 读的都是同一个旧路径，投递流程里没有任何东西会重新解析。

结论：把「取原图」塞进投递流程是错的位置——投递只需要快，原图需要按需。

## Decision

新增工具 `cyberboss_get_original_image`（`src/services/original-image-service.js`）。

- 参数：`localId`（可选，默认取当前会话最新一张图）、`waitMs`（默认 12 s）。
- 行为：用 `scripts/wechat-db-inbox-read.py --chat <wxid> --limit 12` 现读一次；若命中的不是 `_h` 变体，就向桥的 outbox 写 `27 <msgid> 3 1 1 8000 260`（`dl_type=3` 是触发真实下载的关键），然后每 1.5 s 重读一次，面积变大或出现 `_h` 就返回。
- 返回：`localId / path / width / height / bytes / quality / source / hd / requested`，agent 直接读 `path`。
- 环境：子进程继承 `CYBERBOSS_WECHAT_DB_*`，缺失时回落到 `config.wechatDbKey / wechatDbDataDir / wechatDbWxid / wechatDbCacheDir`。

### 验证

- 工具注册：`ProjectToolHost.listTools()` 里出现 `cyberboss_get_original_image`。
- 直调服务：`fetchOriginal({senderId:'wxid_ubo0cy5xh4px22'})` 返回 `localId=900`、`media/83ac93….jpg`、**1170×14496**、1,488,022 B。
- 桥侧：outbox 命令被执行，`result_*.json` 记录 `command=download_image_wechat_probe, dl_type=3, ok=true`。

## Alternatives considered

- **继续修投递流程里的升级**：最强理由是用户不需要额外动作。否决原因是投递发生在消息到达那一秒，而 HD 可能在几分钟后才落盘；把「等原图」塞进投递要么拖慢每一条消息，要么留下一个永不触发的升级窗口。
- **只把旧路径的缓存副本覆盖成 HD**：最强理由是改动最小，重读旧路径就能拿到大图。否决原因是它依赖「投递时就记下了哪个路径」，对新会话有效、对历史消息无效，而且解释不了「为什么还是小图」。本次两者都保留，但工具才是可靠的入口。
- **让 agent 自己 curl 桥接口**：最强理由是不用改代码。否决原因是那正是 2026-10-22 图片变文件的来源——绕过账本、参数靠猜。

## Consequences

收益：

- 取原图变成显式动作，成功与否当场可见（尺寸/字节/hd 标记），不再依赖投递时机的运气。
- 对话里说「原图/清晰版」时 agent 有确定的工具可用，不必再靠重读旧附件。

代价与边界：

- 每次调用要起一个 python 进程读库（冷启动约 1-2 s，`--limit 12` 已压到可接受）；调用方要接受这个延迟。
- 下载依赖桥在跑；桥不在时 `requested=false`，工具会返回当前最好的一张并说明。
- `hd` 标记靠 `_h` 命名或面积增长判断；被别名覆盖成 HD 的旧文件可能显示 `hd=false`，但尺寸是真实的，以 `width/height/bytes` 为准。
- `dl_type=3` 是 2026-10-22 在 4.1.9.23 上实测的结论，微信升级后要重验。