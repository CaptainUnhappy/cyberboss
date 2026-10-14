# Agent Note: 彻底禁用微信 PC 自动更新

Status: implemented

## Problem

cyberboss 的部分能力（`tools/jqr/wx_hook_bridge` 的 324 个硬编码偏移）**锁死微信 PC `4.1.9.23`**，而微信 PC 4.x 会自动更新：一旦升级到别的版本，注入桥与整套偏移即刻失效；本会话实测升级后的 `4.1.11.55` 与 `4.1.9.23` 代码布局差异足以让偏移语义错位（见 [偏移移植方案](../../proposed/architecture/2026-10-13-wx-hook-bridge-offset-port.md)）。

需要一套**可回滚**的方案把更新彻底关掉。

## 本机侦察结论（2026-10-13）

| 事实 | 证据 |
| --- | --- |
| 更新器有**两条路** | ① 安装目录 `<VersionDir>\WeixinUpdate.exe`（2.5 MB）；② **插件更新器** `%APPDATA%\Tencent\WeChat\XPlugin\Plugins\WeChatUpdate\<ver>\extracted\WeChatUpdate.exe` |
| 插件更新器由配置唤起 | `%APPDATA%\Tencent\WeChat\All Users\config\configEx.ini` 的 `[Update] pluginUpdateExePath=<上条路径>` |
| 下载域名 | `Weixin.dll` 内含 `dldir1.qq.com`、`dldir1v6.qq.com` |
| 无微信自己的计划任务/服务 | 计划任务里只有我们自己的 `cb-launch-wechat`；服务列表无微信条目 |
| 安装行为 | 4.1.9.23 安装器**原地替换**了 4.1.11.55 目录（`C:\Program Files\Tencent\Weixin` 下只剩 `4.1.9.23`） |

## Decision

新增 [`scripts/windows/wechat-disable-update.ps1`](../../../scripts/windows/wechat-disable-update.ps1)，四层可逆加固：

1. **hosts**：`0.0.0.0 dldir1.qq.com` / `0.0.0.0 dldir1v6.qq.com`（带 `# cyberboss: block WeChat updater` 标记便于回滚）；
2. **更新器改名 + 拒绝执行**：安装目录与用户目录插件两份 `*Update.exe` → `.disabled` + `icacls /deny "Users:(X)"`；
3. **配置失效化**：`configEx.ini` 的 `pluginUpdateExePath` 指向 `C:\__disabled_by_cyberboss__\` 下的不存在路径；
4. **防火墙出站拦截**：对上面两个 exe 路径各建一条 `-Action Block` 规则；
5. 可选 `-LockDir`：`icacls <VersionDir> /deny "Users:(OI)(CI)(WD,AD,DC,DE)"`，**防止原地替换**（最强，但对管理员同样生效）。

`-Revert` 一键回滚全部五层（恢复文件名、移除 hosts 段/防火墙规则/ACL）。

**权限分层**：第 2、3 层在**用户目录**，非管理员即可完成（已在生产机执行）；第 1、4、5 层需要管理员。

## Alternatives considered

1. **只在客户端设置里关自动更新**：微信 PC 4.x 的 UI 不提供"永不更新"的开关，且插件更新器由服务端下发驱动，UI 设置挡不住。已否决（作为补充而非主方案）。
2. **用防火墙整段封禁微信进程**：会切断登录/收发，等于停用客户端。已否决。
3. **封 `weixin.qq.com` 等主域**：会连带影响登录、二维码、图片与公众号资源。已否决（只封两个**下载**域名）。
4. **定期用脚本比对并回滚版本**：被动、要常驻进程，且回滚期间偏移已失效。已否决。
5. **换用"绿色版/免安装版"**：来源不可信且同样会自更新。已否决。

## Consequences

**收益**
- 对**已安装版本**形成四层（可选五层）阻断：下载域名、两个更新器可执行、配置唤起点、防火墙出站；`-LockDir` 再加"文件不可被替换"。
- 全程可逆，`-Revert` 一条命令恢复，便于将来升级。

**代价 / 风险**
- **`-LockDir` 之后无法直接安装或升级微信**（deny ACE 对管理员也生效），必须先 `-Revert`；
- hosts 拦截会让"检查更新"相关功能静默失败（预期行为）；
- 若微信改用新的下载域名，需按同一脚本补一条（域名是从 `Weixin.dll` 里挖的，升级字符串会变）；
- 本方案保护的是**文件与网络**，不阻止客户端弹出"有新版本"的提示。

## 复现

```powershell
# 非管理员：完成用户目录两项（插件更新器改名 + 配置失效化）
powershell -ExecutionPolicy Bypass -File scripts\windows\wechat-disable-update.ps1

# 管理员：补齐 hosts / 安装目录更新器 / 防火墙，并锁死版本目录
powershell -ExecutionPolicy Bypass -File scripts\windows\wechat-disable-update.ps1 -LockDir

# 回滚
powershell -ExecutionPolicy Bypass -File scripts\windows\wechat-disable-update.ps1 -Revert -LockDir

# 验证
Resolve-DnsName dldir1.qq.com          # 期望 0.0.0.0
```
