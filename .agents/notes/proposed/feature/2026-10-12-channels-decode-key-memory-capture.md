# Agent Note: 视频号 decode_key——播放期内存抓取（与 hook 会话的交接）

Status: proposed

## Problem

看一条视频号视频需要三样东西：加密文件、配对的 `decode_key`、解密链。现在缺的只有 key。

- **解密链已在本机验证**：微信官方 WASM 密钥流 + reverse + XOR 前 128KB，官方样本解出可播放 mp4；但**手上 7 个候选 key**（URL svrnonce / objectId / WxMM 数字 / 文件大小等）对真实文件全不中。
- **磁盘没有明文**：26 小时全盘扫描下 `D:\xwechat_files` 只有数据库文件——播放不解密落盘，内存是唯一窗口（见 [2026-10-12-wechat-channels-card-extraction](../../implemented/bug-fix/2026-10-12-wechat-channels-card-extraction.md)）。
- **预览页不给 key**：`sph` 链接渲染的 `finder-preview` 页只返回封面/文案/统计；curl 直调被服务端拒。
- **用户实测事实**：本机微信**点击视频号卡片可以播放**（"升级提示"只影响卡片外观，播放本体可用）——播放时会请求详情 API 并拿到 key，这是唯一抓取窗口。

## Proposal

工具 [wechat-hook-video.js](../../../../scripts/wechat-hook-video.js)：Frida 挂微信主进程，**只读** `Memory.scanSync` 循环扫描 `decode_key` / `decodeKey` / `finderDetail` / `objectNonceId`，命中连周边 ascii 写 `~/.cyberboss/hook-video-scan.jsonl`（账本 JSONL）。

已完成的校准（2026-10-12 16:1x）：`objectNonceId` 命中 27–114 处，周边可见 feed 结构字段序列（`…videoPlayDuration…objectId…objectNonceId…feedType…mediaCount…localId…`）；`decode_key` 播放前 0 命中。仪器可信。

**Frida 17 该运行时的两个实测陷阱**：

1. `Memory.scanSync` 的 pattern **必须用 hex 字节串**（"64 65 63 …"）——纯文本 pattern 恒 0 命中（"Windows" 都扫不到）；扫描器内 `toPattern()` 显式转换。
2. `Memory.readByteArray` 在该运行时未定义；读内存用 `NativePointer.readByteArray(len)`（hook 会话已在发送观测里踩过同坑）。

性能：一轮全扫（rw 722 MB + r 646 MB，3370+ 区域）约 22 秒；实例以 30 秒间隔循环。偶发 `access violation` 是区域被释放的瞬态，忽略。

流程：用户点卡片播放 → 读账本**最后一条 observer armed 之后**的命中 → 提取 `"decode_key":"<10位数字>"` → 跑 `tmp/lcs-finder-decrypt/decrypt-try.js try <file> <key>` 验证解出 `ftyp` → 接转写，全链闭环。

## 与 Hook 会话的接口（低频沟通约定）

"Hook DLL 替代 UIA 方案验证"会话已交付：`scripts/wechat-hook-observe.js`（出站消息字节级观测）、零前台发送（`SendMessageW(WM_KEYDOWN, VK_RETURN)` + 后台 `set_value`）、以及整套 Frida 账本范式与"不猜、只读验证"的锚点方法。

本篇向它的能力槽提出一个请求：**若播放期内存扫描落空**，请用你的静态锚点法在 `Weixin.dll` 里定位 isaac64/解密调用链（或任何"decode_key 消费点"），把 hook 点交给本工作流；反过来，本工作流抓到的命中记录（账本 JSONL）可反向验证你找到的解密点是否同一处。

沟通方式：本笔记 + 项目账本（`~/.cyberboss/hook-video-scan.jsonl`）即为低频通道，不必实时互发消息。

## Alternatives considered

- **磁盘找明文**：26 小时扫描直接否掉（播放不落盘），所以内存是唯一窗口。
- **预览页接口**（`finder-preview/api/feed/get_feed_info`）：实测只返回封面/文案/统计，curl 直调被服务端拒（`{"error":{"name":"ServerError","message":"请求异常"}}`），走无头浏览器仅再多拿封面图。否。
- **升级微信客户端再抓包（MITM）**：成功率高但要动生产 + 装根证书；本方法在**不升级**的前提下先探，失败再考虑。
- **合成点击驱动播放**：普通视频气泡已证伪（自绘画布、抢前台），但视频号卡片点击已被用户手动证实可行——触发交给用户一次点击，不做合成。

## Acceptance criteria

1. 用户点卡片播放后，账本出现 `decode_key`（或 `decodeKey`）命中，周边 ascii 能读出 10 位数字 key。
2. 用该 key 对已下载的加密文件跑 `decrypt-try.js try`，输出中出现 `ftyp isom` → 解密成立（可播放 mp4）。
3. （可选加分）转写链跑通：解密文件 → whisper 转写出文本。

## Risks

- 扫描期间占用目标进程 CPU（每 30 秒一轮、每轮 22 秒），可能有轻微卡顿；可随时降低频率或停挂。
- 命中与否取决于 key 的驻留形式：可能是原始 JSON 字符串（直接命中），也可能已被解析进结构体（需要按数值特征再扫一轮）。
- 全部操作只读（`Memory.scanSync` + 读内存），不写目标进程、不注入输入；Frida 断连后自动卸载。
