# AGENTS.md — 视频转字幕（B接口）

接手先读 `docs/status.md` 全文；运行或修改时再读 `docs/operations.md` 对应节。

## 地图

| 要做什么 | 读这个 | 读多少 |
|---|---|---|
| 查格式、网络边界与来源 | `docs/spec.md` | 全文 |
| 使用、迁移或验证 | `docs/operations.md` | 对应节 |
| 看当前验证状态 | `docs/status.md` | 全文 |
| 查最近改动 | `docs/history.md` | 前10行 |
| 查随包文件哈希 | `docs/manifest.json` | 相关条目 |

## 项目与目录

原AsrTools BcutASR在线识别；FFmpeg先提取音频，输出SRT/TXT/JSON。

```text
video-subtitles-win64/
├─ *.cmd        Windows启动与本地检查入口
├─ AGENTS.md    唯一文档索引与规则
├─ docs/        spec / operations / status / history / 来源 / 许可证
├─ tools/       当前程序、上游源码与第三方工具
├─ runtime/     随包解释器；路径均在本包内
├─ test/        验证脚本与证据
└─ output/      首次任务时按年/月-日创建
```

1. 根目录文件放启动入口和本文件；文档进入docs，程序进入tools。
2. 仅在实际有内容时创建目录。升级用新版本目录，保留用户输出。
3. 本包运行依赖放在本包内，迁移使用相对路径；输出默认进入output/年/月-日。
4. 上游源码和许可证保持原文；本地改动在来源记录标明。
5. 保存评论与字幕时同时保留原始响应和真实数量，无法读取的内容记录未知。
6. 记录外部服务错误并停止；音频上传仅限用户指定的输入。

完成改动后更新docs/status.md，并在docs/history.md顶部加一行。
