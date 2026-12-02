# 操作

只放怎么做；格式和服务边界见spec.md，当前验证状态见status.md。

## 新电脑首次使用

双击start.cmd，输入B站视频链接或BV/av编号。回车使用自动输出目录。无需安装运行环境。

浏览器完整批量功能另见browser.cmd打开的导入说明。

## 命令行

```powershell
.\run.cmd "https://www.bilibili.com/video/av117440931503689/"
.\run.cmd "BV197pS6WEoq" "E:\Videos\capture-01" 16   # 360P（默认，单文件直链）
.\run.cmd "BV197pS6WEoq" "E:\Videos\capture-01-hd" 64 # 720P 直链
.\check.cmd --quiet
```

## 迁移

解压完整ZIP到有写入权限的目录。三个包各自独立，任选一个即可；保持包内目录结构。系统无需另外安装Node/Python/Git。使用新输出目录，保留既有结果。先双击check.cmd确认环境，再运行任务。
