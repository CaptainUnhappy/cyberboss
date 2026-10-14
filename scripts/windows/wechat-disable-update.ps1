#Requires -Version 5
<#
.SYNOPSIS
    彻底禁用微信 PC 的自动更新（hosts + 更新器禁用 + 防火墙出站拦截 + 可选目录锁）。

.DESCRIPTION
    微信 PC 4.x 的更新有两条路，本脚本把它们全部切断：
      1) 安装目录里的更新器        <VersionDir>\WeixinUpdate.exe
      2) 用户目录里的插件更新器    %APPDATA%\Tencent\WeChat\XPlugin\Plugins\WeChatUpdate\*\extracted\WeChatUpdate.exe
         由 %APPDATA%\Tencent\WeChat\All Users\config\configEx.ini 的 [Update] pluginUpdateExePath 指向

    以及它下载更新包用的两个域名（从 Weixin.dll 里挖出）：
      dldir1.qq.com / dldir1v6.qq.com

    默认只做前三层（hosts / 更新器 / 防火墙），都是可逆的。
    -LockDir 会额外给版本目录加"拒绝写入/删除"的 ACL，防止原地替换 —— 这是最强的一层，
    但它对管理员同样生效，之后要再装/升级微信必须先 -Revert。

.PARAMETER VersionDir
    要保护的版本目录，例如 "C:\Program Files\Tencent\Weixin\4.1.9.23"。
    省略时自动探测 C:\Program Files\Tencent\Weixin 下唯一的版本目录。

.PARAMETER LockDir
    额外锁死版本目录写权限（deny Users: WD,AD,DC,DE）。

.PARAMETER Revert
    回滚：恢复更新器文件名、删除 hosts 条目与防火墙规则、移除目录 ACL。

.EXAMPLE
    # 以管理员身份运行
    powershell -ExecutionPolicy Bypass -File scripts\windows\wechat-disable-update.ps1 -LockDir

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\windows\wechat-disable-update.ps1 -Revert

.NOTES
    需要管理员权限（写 hosts / 防火墙 / 安装目录）。用户目录里的插件更新器不需要管理员也能禁用，
    非管理员运行时脚本会跳过需要提权的部分并明确报告。
#>
param(
    [string]$VersionDir = "",
    [switch]$LockDir,
    [switch]$Revert
)

$ErrorActionPreference = "Continue"   # 每层独立容错：hosts 被占用不应阻断更新器/防火墙/目录锁
$HostsPath = Join-Path $env:windir "System32\drivers\etc\hosts"
$Marker = "# cyberboss: block WeChat updater"
$BlockHosts = @("dldir1.qq.com", "dldir1v6.qq.com")
$PluginRoot = Join-Path $env:APPDATA "Tencent\WeChat\XPlugin\Plugins\WeChatUpdate"
$ConfigEx = Join-Path $env:APPDATA "Tencent\WeChat\All Users\config\configEx.ini"

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
}

$isAdmin = Test-Admin
"admin=$isAdmin"

if (-not $VersionDir) {
    $root = "C:\Program Files\Tencent\Weixin"
    $dirs = @(Get-ChildItem $root -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^\d+\.\d+' })
    if ($dirs.Count -eq 1) { $VersionDir = $dirs[0].FullName }
    elseif ($dirs.Count -gt 1) {
        "检测到多个版本目录，请显式传 -VersionDir："
        $dirs | ForEach-Object { "  " + $_.FullName }
        exit 2
    } else { "找不到版本目录，请传 -VersionDir"; exit 2 }
}
"versionDir=$VersionDir"

# --- 1) hosts：封更新下载域名 -------------------------------------------------
if ($Revert) {
    if ($isAdmin) {
        $keep = Get-Content $HostsPath | Where-Object {
            $_ -notmatch [regex]::Escape($Marker) -and
            -not ($BlockHosts | Where-Object { $_ -match ("^\s*0\.0\.0\.0\s+" + [regex]::Escape($_) + "\s*$") })
        }
        Set-Content -Path $HostsPath -Value $keep -Encoding ASCII
        "hosts: 已移除更新域名拦截"
    } else { "hosts: 跳过（需要管理员）" }
} else {
    if ($isAdmin) {
        $current = Get-Content $HostsPath -ErrorAction SilentlyContinue
        $add = @()
        foreach ($h in $BlockHosts) {
            if (-not ($current | Where-Object { $_ -match [regex]::Escape($h) })) {
                $add += "0.0.0.0 $h"
            }
        }
        if ($add.Count) {
            $ok = $false
            for ($i = 1; $i -le 4 -and -not $ok; $i++) {
                try {
                    $text = [System.IO.File]::ReadAllText($HostsPath)
                    if (-not $text.EndsWith("`n")) { $text += "`r`n" }
                    $text += $Marker + "`r`n" + ($add -join "`r`n") + "`r`n"
                    [System.IO.File]::WriteAllText($HostsPath, $text, [System.Text.Encoding]::ASCII)
                    $ok = $true
                    "hosts: 新增 " + ($add -join ", ")
                } catch {
                    if ($i -eq 4) { "hosts: 写入失败（文件被其他进程占用，稍后可重跑本脚本）：" + $_.Exception.Message }
                    else { Start-Sleep -Seconds 2 }
                }
            }
        } else { "hosts: 已存在，跳过" }
    } else { "hosts: 跳过（需要管理员）" }
}

# --- 2) 更新器可执行文件：改名 + 拒绝执行 ------------------------------------
$targets = @()
$installUpdater = Join-Path $VersionDir "WeixinUpdate.exe"
if (Test-Path $installUpdater) {
    $targets += Get-Item $installUpdater
} elseif (Test-Path ($installUpdater + ".disabled")) {
    $targets += Get-Item ($installUpdater + ".disabled")
}
if (Test-Path $PluginRoot) {
    $targets += @(Get-ChildItem $PluginRoot -Recurse -File -Filter "WeChatUpdate.exe" -ErrorAction SilentlyContinue)
    $targets += @(Get-ChildItem $PluginRoot -Recurse -File -Filter "WeChatUpdate.exe.disabled" -ErrorAction SilentlyContinue)
}

foreach ($t in $targets) {
    $file = $t.FullName
    if ($Revert) {
        if ($file -like "*.disabled") {
            $orig = $file -replace '\.disabled$', ''
            try { Rename-Item -Path $file -NewName (Split-Path $orig -Leaf) -ErrorAction Stop; "更新器已恢复: $orig" }
            catch { "更新器恢复失败: $file -> $($_.Exception.Message)" }
        }
        icacls $file /remove:d "Users" 2>&1 | Out-Null
        "已移除拒绝执行 ACL: $file"
        continue
    }
    if ($file -notlike "*.disabled") {
        $new = "$file.disabled"
        try { Rename-Item -Path $file -NewName (Split-Path $new -Leaf) -ErrorAction Stop; "更新器已禁用（改名）: $new"; $file = $new }
        catch { "更新器改名失败: $file -> $($_.Exception.Message)"; continue }
    } else { "更新器已是禁用态: $file" }
    try { icacls $file /deny "Users:(X)" 2>&1 | Out-Null; "已拒绝执行: $file" }
    catch { "ACL 设置失败: $file -> $($_.Exception.Message)" }
}

# --- 2b) 配置指向一个不存在的路径（插件更新器不会被唤起）----------------------
if (Test-Path $ConfigEx) {
    $cfg = Get-Content $ConfigEx -Raw
    if ($Revert) {
        $real = Get-ChildItem $PluginRoot -Recurse -File -Filter "WeChatUpdate.exe" -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($real) {
            $cfg = $cfg -replace '(?m)^pluginUpdateExePath=.*$', ("pluginUpdateExePath=" + $real.FullName)
            Set-Content -Path $ConfigEx -Value $cfg -NoNewline
            "configEx.ini: pluginUpdateExePath 已恢复"
        } else { "configEx.ini: 找不到原更新器，未改动" }
    } else {
        $cfg = $cfg -replace '(?m)^pluginUpdateExePath=.*$', 'pluginUpdateExePath=C:\__disabled_by_cyberboss__\WeChatUpdate.exe'
        Set-Content -Path $ConfigEx -Value $cfg -NoNewline
        "configEx.ini: pluginUpdateExePath 已指向不存在的路径"
    }
} else { "configEx.ini 不存在（跳过）" }

# --- 3) 防火墙：出站拦截两个更新器路径 ---------------------------------------
if ($isAdmin) {
    $ruleTag = "cyberboss: WeChat updater block"
    if ($Revert) {
        Get-NetFirewallRule -DisplayName "$ruleTag*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
        "防火墙: 已移除拦截规则"
    } else {
        $paths = @()
        if (Test-Path $installUpdater) { $paths += $installUpdater }
        $paths += @(Get-ChildItem $PluginRoot -Recurse -File -Filter "WeChatUpdate.exe*" -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty FullName)
        foreach ($p in ($paths | Select-Object -Unique)) {
            $name = "$ruleTag ($p)"
            if (-not (Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue)) {
                New-NetFirewallRule -DisplayName $name -Direction Outbound -Program $p -Action Block -Profile Any | Out-Null
                "防火墙: 已拦截 $p"
            } else { "防火墙: 规则已存在 $p" }
        }
    }
} else { "防火墙: 跳过（需要管理员）" }

# --- 4) 可选：锁死版本目录（防原地替换）-------------------------------------
if ($LockDir) {
    if (-not $isAdmin) { "目录锁: 跳过（需要管理员）" }
    elseif ($Revert) {
        icacls $VersionDir /remove:d "Users" 2>&1 | Out-Null
        "目录锁: 已移除 $VersionDir 的写拒绝 ACE"
    } else {
        icacls $VersionDir /deny "Users:(OI)(CI)(WD,AD,DC,DE)" 2>&1 | Out-Null
        "目录锁: 已对 $VersionDir 拒绝 Users 的写入/添加/删除子项/删除"
        "       （要再安装或升级微信时，先运行本脚本 -Revert）"
    }
}

"完成。验证：Resolve-DnsName dldir1.qq.com 应解析到 0.0.0.0；上面列出的更新器应已改名并拒绝执行。"
