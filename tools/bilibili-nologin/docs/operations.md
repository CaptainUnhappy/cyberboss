# 操作

只放怎么做；格式和服务边界见spec.md，当前验证状态见status.md。

## 新电脑首次使用

浏览器免登录：双击start.cmd，查看导入步骤，安装脚本管理扩展并导入tools/browser/beefreely.user.js。

导出评论：双击comments.cmd，输入视频链接。CLI已自带Node，无需浏览器扩展。

## 命令行

```powershell
.\comments.cmd "BV197pS6WEoq"
.\comments.cmd "https://www.bilibili.com/video/av117253345447469/" "E:\Comments\capture-01"
.\check.cmd --quiet
```

## 迁移

解压完整ZIP到有写入权限的目录。三个包各自独立，任选一个即可；保持包内目录结构。系统无需另外安装Node/Python/Git。使用新输出目录，保留既有结果。先双击check.cmd确认环境，再运行任务。
