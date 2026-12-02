# 状态

规则在AGENTS.md，事实在spec.md；改动后同步history.md。

**一句话**：视频转字幕（B接口）独立包已通过本机移动路径与隔离PATH启动检查；目标电脑仍需运行check.cmd。

## 工具清单

| 工具 | 版本 | 位置 |
|---|---|---|
| Python | 3.14.7 x64 | runtime/python/ |
| requests | 2.34.2 | runtime/python/Lib/site-packages/ |
| FFmpeg | 9.0.1 essentials | tools/ffmpeg/ |
| BcutASR | 0.0.3 | tools/asrtools/ |

## 已知边界

必剪接口依赖网络和服务端状态，不保证永久可用。原始音频被上传进行在线识别；机器字幕需人工校对专有名词。单个请求有连接/读取超时，任务查询总限600秒。

## 验证证据

`test/samples/portability.json`记录中文/空格迁移目录、仅Windows系统PATH、随包运行时路径与帮助入口通过。浏览器扩展的实际生效需在目标电脑确认；本地启动通过不代表外部服务永久可用。

## 本次在线实测

迁移目录中将12秒公开视频样片提音频并提交必剪B接口，实际得到8条字幕，时间和文字逐条等于原始响应。机器文字未人工校对。

证据：`test/samples/live-smoke.json`；测试路径只是历史记录，运行入口通过自身目录解析。
