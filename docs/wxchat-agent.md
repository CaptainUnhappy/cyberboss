# wxchat：给其他 Agent 读取微信会话

`scripts/wxchat.py` 把某个微信会话导出成 Agent 可直接消费的 Markdown / JSON，并把图片解密成真实文件。

## 依赖

- Python：`D:\Tools\miniconda3\python.exe`（需要 pycryptodome）
- 仓库根 `.env` 里的 `CYBERBOSS_WECHAT_DB_KEY`（Ally）和 `CYBERBOSS_WECHAT_DB_KEY_AZZY`（Azzy）
- 微信数据目录，默认 `D:\xwechat_files`
- 账号用 `--account ally|azzy` 选择，默认 ally

> Azzy 的密钥是用 `scripts/wxdb-key-scan.py` 从微信进程内存里扫出来的（`--mode hex`，命中 PID 12996 的堆），已用 Azzy 的 message_0.db 验证通过。

## 用法

```bash
python scripts/wxchat.py --chat wxid_6r2qv9w2hgth22 --limit 100
python scripts/wxchat.py --chat wxid_6r2qv9w2hgth22 --limit 100 --images-dir tmp/wxchat-images/meinv
python scripts/wxchat.py --chat wxid_6r2qv9w2hgth22 --format json
python scripts/wxchat.py --chat wxid_6r2qv9w2hgth22 --since 2026-11-20
```

## 输出约定

- Markdown：每条 `- **时间** 我/对方: 正文`；图片行是 `![图片](绝对路径)`，可直接交给 Read / vision 工具。
- JSON：读取器原始快照 + 每条图片的 `imageFile` / `imageError`，以及顶层 `mediaFiles`。

## 接进不同 Agent

| Agent | 接法 |
|---|---|
| Claude Code | 已提供 `.claude/commands/wxchat.md`，直接 `/wxchat wxid_6r2qv9w2hgth22 100` |
| Codex / DSH / 其他 CLI Agent | 在 AGENTS.md 或提示里写明：需要微信记录时运行上面的命令，读 Markdown 与图片路径 |
| 需要工具调用形态 | 用 `--format json` 包一层 MCP server（stdio），chat/limit 作为参数 |

## 排错

| 现象 | 原因 / 处理 |
|---|---|
| `chat not found in this account` | 会话不在当前 `--wxid` 账号里；换账号的 `--wxid` 与 `--data-dir` |
| 图片行显示 `[图片缺失: ...]` | 微信还没下载原图（等 8 秒重试），或附件目录只有缩略图 |
| `缺少数据库密钥` | `.env` 没有 `CYBERBOSS_WECHAT_DB_KEY`，或传 `--key` |
| 中文乱码 | 用 `python` 而不是 `py`；终端 `chcp 65001` |

## 已验证

- `wxid_6r2qv9w2hgth22`（美女）：259 条文字/链接，Markdown 输出正常；
- `wxid_s3178hwvzsl922`：3 张图片全部导出（1.4 MB 原图 PNG、5.6 KB 缩略图 JPG、358 KB PNG），文件头校验为真实 PNG/JPEG。
