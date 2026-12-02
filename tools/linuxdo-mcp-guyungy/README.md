# linuxdo-mcp（Guyungy 0.2.0 本地副本）

来源：https://github.com/Guyungy/linuxdo-mcp ，commit `caf1b15`（2026-09-25），
基于 mrsxs/linuxdo-mcp 的 `d4c007a`（2026-09-10）快照。**不是**当前主用的 0.4.0。

## 安装位置

- 代码/虚拟环境：`D:\Projects\cyberboss\tools\linuxdo-mcp-guyungy\.venv`
- MCP 入口：`.venv\Scripts\linuxdo-mcp.exe`（stdio，无 CLI 子命令）
- 包装脚本：`C:\Users\79388\.local\bin\linuxdo-mcp-guyungy.cmd`
- 缓存：`D:\Projects\cyberboss\tools\linuxdo-mcp-guyungy\cache`

## 工具（13 个）

`whoami` `search` `get_topic` `format_search` `format_topic` `list_categories`
`category_topics` `list_tags` `tag_topics` `user_info` `latest_topics`
`top_topics` `user_actions`

没有 `login` / `logout`（0.4.0 才加入）；认证只看 `_t` cookie。

## 登录方式

单独一条会话，和桌面/微信在用的 0.4.0 **互不共享** `_t`：

- 独立授权结果：`auth-cache\session.json`（用 0.4.0 授权流程另开了一个 client）
- 0.2.0 读取的缓存：`cache\cookie.json`
- `LINUXDO_CACHE_DIR` 指向 `cache`，`LINUXDO_READ_BROWSER=0`

不要把这个 `_t` 复制给 0.4.0，也不要反过来——Discourse 每次请求都会轮换 `_t`
（实测 `whoami` 后 `session.json` 哈希就变了），共用会互相作废。

## 已知限制（重要）

0.2.0 没有 `cf_clearance` 处理；2026-11-30 实测：`whoami` 成功（UnhappyCaptain / TL3），
连续几次请求会触发 Cloudflare 窗口限流（`Just a moment...` / HTTP 429，约 240 秒恢复），
等窗口过去后单次调用又正常。不要连续调用；主用的 0.4.0 仍保留并负责桌面/微信的 MCP，
不要把本副本当作替代。

## 验证

```powershell
$env:LINUXDO_CACHE_DIR='D:\Projects\cyberboss\tools\linuxdo-mcp-guyungy\cache'
$env:PYTHONIOENCODING='utf-8'
& 'D:\Projects\cyberboss\tools\linuxdo-mcp-guyungy\.venv\Scripts\python.exe' `
  -c "from linuxdo_mcp import server; print(server._whoami())"
```

返回 `UnhappyCaptain` / trust_level 3 即表示独立会话有效。

MCP 客户端配置用包装脚本：

```json
{ "command": "C:\\Users\\79388\\.local\\bin\\linuxdo-mcp-guyungy.cmd", "args": [] }
```
