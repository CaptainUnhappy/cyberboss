# 操作

只放怎么做；格式和服务边界见spec.md，当前验证状态见status.md。

## 新电脑首次使用

双击start.cmd，粘贴或拖入视频文件路径；也可把视频文件拖到start.cmd图标。字幕自动存入本包output/年/月-日/。

随包Python、requests与FFmpeg已就绪，无需安装环境。B接口需要联网，会上传你指定视频提取出的音频。

## 命令行

```powershell
.\run.cmd "E:\Videos\示例 视频.mp4"
.\run.cmd "E:\Videos\sample.mp4" "E:\Subtitles\capture-01"
.\run.cmd "E:\Videos\sample.mp4" --proxy "http://127.0.0.1:7890"
.\check.cmd --quiet
```

## 迁移

解压完整ZIP到有写入权限的目录。三个包各自独立，任选一个即可；保持包内目录结构。系统无需另外安装Node/Python/Git。使用新输出目录，保留既有结果。先双击check.cmd确认环境，再运行任务。
