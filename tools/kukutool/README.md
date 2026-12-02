# kukutool — 抖音分享链接解析 / 下载

从 `kukutool.zip` 解出，放在工作区里方便之后直接调用。上游协议见同目录 `API.md`（2026-11-02 验证）。

## 依赖

系统 Python 3.11（本机 `D:\Tools\miniconda3\python.exe`）已装 `requests` 与 `cryptography`；换机时：

```powershell
python -m pip install -r requirements.txt
```

## 用法

在仓库根目录执行：

```powershell
# 解析 + 保存 JSON + 下载视频
python tools\kukutool\client.py "<抖音分享文案或链接>" \
  --output "tools\kukutool\output\<日期>\result.json" \
  --download "tools\kukutool\output\<日期>\video.mp4"

# 图集 / 多段视频：全部打包
python tools\kukutool\client.py "<分享文案>" --zip "tools\kukutool\output\<日期>\media.zip"

# 已保存过解析结果，跳过再次解析
python tools\kukutool\client.py --from-json "tools\kukutool\output\<日期>\result.json" \
  --zip "tools\kukutool\output\<日期>\media.zip"
```

- 默认普通画质；`--quality hd` 请求高清，实际清晰度由上游返回决定。
- 解析结果里 `title` / `type` / `cover` / `url` / `videos` / `pics` 是主要字段。
- 视频 URL 有时效，解析后应立刻下载。
- 命令会串行读写 `.session.json`（匿名客户端标识、Cookie、成功计数），不要并发跑多个进程。
- 遇到验证码或点数限制会直接报错；人工拿到验证码时可传 `--captcha-key` / `--captcha-input`，脚本不会自动购买或重试。
- `.session.json` 属于本机状态，已在 `.gitignore` 中排除，不要提交或外发。

## 需不需要抖音登录

不需要。客户端只维护 dy.kukutool.com 的匿名会话（`uwx_id` + `parse_sid`），不发送抖音 Cookie；2026-11-17 无登录实测解析成功。登录态只在私密 / 好友可见 / 付费或更高清原片时才可能用得上，而 kukutool 是服务端解析、拿不到你的浏览器登录态；这类链接要另走已登录浏览器会话（Playwright/CDP 或 `yt-dlp --cookies-from-browser`），不要把抖音 Cookie 塞进 `.session.json`。

## 目录里的样本

- `test-result*.json` / `download-info-*.json`：历史解析回执，可用于 `--from-json` 离线复跑。
- `test-video.mp4`、`downloads-7P1TipVUwZs/`、`晚一分钟回信息都不行哦-7P1TipVUwZs.zip`：当时下载的样本，可删。
