# catbus（tools/catbus）

固定版本 `catbus-cli@0.3.0`，只提交 `package.json` / `catbus.cmd` / 本文件；
`node_modules/` 与 `runtime/` 由 .gitignore 排除。

安装 / 升级：

```powershell
cd tools\catbus
npm install --no-audit --no-fund
```

使用：

```powershell
tools\catbus\catbus.cmd --version
tools\catbus\catbus.cmd douyin item get "<链接>"
tools\catbus\catbus.cmd douyin item download "<链接>" --dir "<目录>"
tools\catbus\catbus.cmd douyin auth login     # 扫码登录
```

注意：catbus 的 engines 要求 Node ^24.15，当前系统是 24.14.1；实测 0.3.0 在本机
Node 24.14.1 上可正常运行（仅 npm 安装时会打 engine 警告）。若以后升级 catbus
出现 Node API 缺失，再在 `runtime/` 放一份 24.15+ 的 node.exe，并把 launcher 指过去。
