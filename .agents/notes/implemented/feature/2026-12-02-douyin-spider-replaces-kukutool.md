# Agent Note: 抖音抓取换成 DouYin_Spider，kukutool 下线

Status: implemented

## Problem

原来的抖音链路依赖 `tools/kukutool/client.py`：把分享链接发给 `dy.kukutool.com` 的匿名解析服务，
拿回直链再下载。优点是不需要抖音登录；缺点是**把链接交给了第三方服务**，上游协议一变就整条链路失效，
而且私密/好友可见/更高清的内容本来就拿不到。

操作者要求把 kukutool 去掉，换成开源的 `cv-cat/DouYin_Spider`（3.7k stars，Python 3.9+，2026-10-23 仍在更新）。

## Decision

- 删除 `tools/kukutool`（磁盘副本移到 `work/archive/kukutool-20261202`，不进版本库）。
- 在 `tools/DouYin_Spider` 放入上游源码（去掉了它的 `.git`，5.25 MB / 96 文件），
  并补一个一次性入口 `dy_fetch.py`：
  ```
  python tools/DouYin_Spider/dy_fetch.py "<分享文案或链接>" --out <目录> --json <目录>/result.json
  ```
  内部走 `DouyinAPI.get_work_info` → `handle_work_info` → `download_work`，
  stdout 打 JSON 摘要（work_id/title/file_count）。
- 认证改为**抖音登录 Cookie**：`tools/DouYin_Spider/.env` 里的 `DY_COOKIES` 必须含 `UIFID`，
  否则作品详情会被风控拦截（上游 README 明确写了 `Uifid Not Found`）。
- `.agents/notes/implemented/feature/2026-11-13-kukutool-douyin.md` 被本篇取代，已归档。

## Testing

- `dy_fetch.py` 通过 `py_compile`；导入路径与上游 `main.py` 的调用方式一致。
- **未做联网实测**：本机还没有 `DY_COOKIES`。没有 cookie 时脚本会以非零退出并说明
  `douyin returned no aweme_detail`，不会假装成功。
- 仓库检查：`npm run verify-notes` 全绿；`npm run check` 退出 0。

## Alternatives considered

- **保留 kukutool 作为匿名兜底**：最强理由是它不需要登录、拿到链接就能解析。否掉的原因：
  操作者明确要求替换；同时保留两条链路会让"该用哪条"变成每次都要判断的分叉，而且第三方服务随时可能消失。
- **直接用上游 main.py 的交互式菜单**：最强理由是零改动。否掉的原因：它是给人用的 TUI，
  一次只处理一个作品、还要手工填路径；机器人需要一条命令拿结果。
- **用 Playwright 打开抖音网页抓包**：最强理由是完全不依赖第三方代码。否掉的原因：
  需要常驻浏览器、登录态和验证码处理，比直接用上游 API 代码重得多。
- **把 DouYin_Spider 也当 vendored clone 忽略**：最强理由是它带自己的 `.git`、更新方便。
  否掉的原因：它只有 5 MB 源码且需要本地改一个入口脚本，vendored 进来才能保证 `dy_fetch.py` 与源码版本一致。

## Consequences

- 收益：不再把分享链接交给第三方解析服务；能读登录态可见的作品；上游活跃、可自行修。
- 代价：需要维护抖音 Cookie（会过期、会触发风控）；没有 cookie 时抖音链路直接不可用，
  必须如实告诉用户"未登录，拉不了原片"。
- 代价：`dy_fetch.py` 是本地补的入口，上游升级后要跟着核对 `get_work_info`/`download_work` 的签名。
- 未覆盖：字幕/总结仍走 `tools/video-subtitles`，本次没有改动。

[历史快照：抖音链接走 kukutool 本地解析，再进字幕流水线](../../archived/feature/2026-11-13-kukutool-douyin.md)
