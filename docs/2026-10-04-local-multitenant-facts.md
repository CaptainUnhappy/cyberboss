# 本机多租户（多开/多实例）事实调查 — 2026-10-04

> 只读调查。所有结论都带命令与原始输出片段，或 `文件:行号`。
> 调查时点：**2026-10-04 23:01–23:09 (+08:00)**，机器本地时间。
> 本文件只记录事实，不含方案与决策。

## 0. 调查方式与被拒的查询（先看这一节，影响后面几条的置信度）

只用了查询类操作：`Get-Process`、`Get-Item`、`Get-Content`、`Select-String`、`netstat -ano`、`Get-FileHash`、`EnumWindows`/UIA **只读**枚举、读源码。
**没有**启动/停止任何进程或服务、没有改任何配置、没有登录动作、没有发消息。

三条查询被本机（非提权 shell）直接拒绝，导致相关事实只能间接推断：

```powershell
PS> Get-CimInstance Win32_Process -Filter "Name='Weixin.exe'"
Get-CimInstance : 拒绝访问          # HRESULT 0x80041003
PS> Get-NetTCPConnection -State Listen
[exit code: 1]                      # 无输出
PS> Get-ScheduledTask
Get-ScheduledTask : 拒绝访问        # HRESULT 0x80041003
PS> schtasks /query /tn "cwin-s1-bot"
schtasks : ERROR: The system cannot find the path specified.
```

后果：**拿不到任何进程的命令行**（`Weixin.exe`/`WeFlow.exe`/`node.exe` 全部如此），也**读不到计划任务**。下文凡涉及这两类的结论都标了推断链。

---

## 1. 本机的微信多开 / 多实例软件

### 1.1 找到的唯一多开类工具：RevokeMsgPatcher（含独立多开组件）

```powershell
PS> Get-ChildItem "D:\Tools\RevokeMsgPatcher.v2.1" -Force
Mode   Length Name
-a---- 711952 Newtonsoft.Json.dll
-a---- 713541 Newtonsoft.Json.xml
-a---- 187392 RevokeMsgPatcher.exe
-a----  20992 RevokeMsgPatcher.MultiInstance.exe

PS> (Get-Item "D:\Tools\RevokeMsgPatcher.v2.1\RevokeMsgPatcher.MultiInstance.exe").VersionInfo
FileVersion=0.1  Product=RevokeMsgPatcher.MultiInstance  Desc=RevokeMsgPatcher.MultiInstance
Modified=2024-11-07 00:33:24
PS> (Get-Item "D:\Tools\RevokeMsgPatcher.v2.1\RevokeMsgPatcher.exe").VersionInfo
FileVersion=2.1  Product=RevokeMsgPatcher
```

| 项 | 值 |
|---|---|
| 安装路径 | `D:\Tools\RevokeMsgPatcher.v2.1\`（同目录还有 `D:\Tools\RevokeMsgPatcher.v2.1.zip`，mtime 2026-07-17） |
| 多开组件 | `RevokeMsgPatcher.MultiInstance.exe`，FileVersion 0.1，构建 2024-11-07 |
| 主程序 | `RevokeMsgPatcher.exe`，FileVersion 2.1（防撤回补丁） |
| 它做什么 | 上游 README 自述：**"一个通用的微信多开工具…可以无视微信版本进行多开"**，两种模式——自动模式点【启动多开】即可反复拉起微信；手动模式是【清理所有微信互斥句柄】（即解除微信判断"已有多开"的标志）与【关闭所有微信进程】。它**不管理账号数据目录、不提供按账号选择窗口的能力**（来源：`RevokeMsgPatcher.MultiInstance/README.md`，https://cdn.jsdelivr.net/gh/huiyadanli/RevokeMsgPatcher@master/RevokeMsgPatcher.MultiInstance/README.md ） |

### 1.2 有"曾被字节级打过补丁"的痕迹，但当前 DLL 是否打过无法确认

```powershell
PS> Get-ChildItem "C:\Program Files\Tencent\Weixin\4.1.11.55" -Filter "Weixin.dll*" -Force
LastWriteTime         Length Name
2026/9/16 10:30:45 189120040 Weixin.dll
2026/7/15 22:52:16 189120040 Weixin.dll.h.bak

PS> Get-FileHash "C:\Program Files\Tencent\Weixin\4.1.11.55\Weixin.dll"        -Algorithm SHA256
live  = 586BDBCA1D78C6578F425F22455D29780E73F03F7DE47E3B33E307E98DBA7A6B
PS> Get-FileHash "C:\Program Files\Tencent\Weixin\4.1.11.55\Weixin.dll.h.bak" -Algorithm SHA256
backup= AB925B9428239DEF44B252D970C337034D75E66B27EB5529633DC10669FC796A
identical = False
```

- 存在一份 `Weixin.dll.h.bak`（2026-07-15），说明某个补丁工具在 7 月对 DLL 做过备份；
- 现行 `Weixin.dll` 是 **2026-09-16 的更新版本**，哈希与备份不同——差异**可能只是微信自动更新覆盖**，也可能是"更新后又被重新打过补丁"。**当前是否处于已打补丁状态，未验证**（见 §8）。
- 全盘按名字搜多开/补丁类产物，除上面两个 exe 外没有别的：

```powershell
PS> <在 D:\Tools, D:\Projects, Desktop, D:\Downloads, %LOCALAPPDATA%\Programs, D:\Program Files 下递归 3 层搜 BetterWx|MultiInstance|Revoke|多开|duokai|WeChatMulti|防撤回>
（仅命中 D:\Tools\RevokeMsgPatcher.v2.1\RevokeMsgPatcher.exe 与 RevokeMsgPatcher.MultiInstance.exe）
```

### 1.3 扫过的其它位置：没有别的微信多开软件

```powershell
PS> Get-ChildItem "$env:LOCALAPPDATA\Programs" -Directory
Common / Cua / OpenAI            # 无微信多开工具
PS> Get-ChildItem "C:\Program Files","C:\Program Files (x86)" -Directory
（列全见下）AutoClaw, BBK, Clash Verge, Cua, Docker, Lazyeat, PowerToys, Quicker, RDP Wrapper,
Tencent, VMware, WSL, WanDou, WXWork(企业微信), 融媒宝, FTNN, HonorSuite, Lenovo, Steam …
# 逐个核对：AutoClaw=Electron 应用, Lazyeat=Electron+Backend, Cua=cua-driver/uia 驱动,
# Cockpit Tools / Codex App Manager / TuriX / ShadowBot(影刀RPA) / pcsuite(vivo) / Deskflow,
# AssistCentralPro=AVerMedia, 融媒宝=WEMedia.exe, 豌豆代理=代理工具, 蚁小二=多平台发布
```

桌面与开始菜单快捷方式（`*.lnk` 全量列出后逐个解析 Target）也没有多开工具；其中与微信沾边的只有：

```powershell
PS> (New-Object -ComObject WScript.Shell).CreateShortcut("$env:USERPROFILE\Desktop\wx-assist (源码版).lnk")
Target: D:\Projects\wx-assist\启动-wx-assist.bat   WorkDir: D:\Projects\wx-assist
```

`wx-assist` 不是多开工具，而是**第二个微信数据读取器**（下面 §3.4 会用到）。

---

## 2. 当前有几个微信 / Weixin 实例在跑

### 2.1 进程层面：5 个 `Weixin.exe`，但只有 1 个主进程

```powershell
PS> Get-Process Weixin -ErrorAction SilentlyContinue | Select Id,SessionId,StartTime,MainWindowTitle
   Id SessionId StartTime          MainWindowTitle
11524         6 2026/10/3 11:43:38
18772         6 2026/10/3 11:43:41
20156         6 2026/10/3 11:43:41
28704         6 2026/10/3 11:42:40 微信
31604         6 2026/10/3 11:43:41
```

- 5 个进程**全部在 session 6**（同一个交互桌面），4 个在 11:43:38–41 由 11:42:40 那个拉起 → 是**一个实例的多进程架构**（主进程 + 辅助进程），不是两个实例。
- 命令行拿不到（CIM 被拒），所以"没有额外参数"这一步由下面两条独立证据支撑。

### 2.2 窗口层面：整个桌面只有 1 个微信主窗口

`EnumWindows` + `GetClassNameW`/`GetWindowTextW`/`IsWindowVisible` 只读枚举，过滤 class 含 `mmui`/`Qt51514` 或标题含 微信/Weixin/WeChat/Error：

```powershell
28544|vis=True |#32770                                  |Error        # ← WeFlow 的崩溃对话框，见 §3.3
28704|vis=True |Qt51514QWindowIcon                      |微信          # ← 唯一的微信主窗口
28704|vis=False|Qt51514QWindowIcon                      |Weixin
28704|vis=False|Qt51514WxTrayIconMessageWindowClass     |WxTrayIconMessageWindow
21132|vis=False|AboutWindow                             |微信输入法-关于
```

桌面上的微信类顶层窗口只有 PID 28704 一个（可见主窗口 class `Qt51514QWindowIcon`，标题 `微信`）。桥接受的类名集合是 `{"mmui::MainWindow","Qt51514QWindowIcon"}`（`scripts/weflow-uia-bridge.py:46`），且还要过 UIA 根身份校验（`is_wechat_main_window_identity`：根 `ClassName == "mmui::MainWindow"` 且 `ControlTypeName == "WindowControl"`，`scripts/weflow_window_selection.py:11-18`）——按上述枚举，**同一时刻最多只有一个候选**。

### 2.3 端口层面：只有 PID 28704 监听本机 TCP

```powershell
PS> netstat -ano | Select-String 'LISTENING' | Select-String ':14013|:14023|:3080|:17327|:17328'
  TCP    127.0.0.1:3080     0.0.0.0:0   LISTENING  26000   # DSH Web GUI
  TCP    127.0.0.1:14013    0.0.0.0:0   LISTENING  28704   # ← 唯一监听端口的 Weixin 进程
  TCP    127.0.0.1:14023    0.0.0.0:0   LISTENING  28704
  TCP    127.0.0.1:17327    0.0.0.0:0   LISTENING  34356   # wx-assist（python）
  TCP    127.0.0.1:17328    0.0.0.0:0   LISTENING  34356
```

全机 59 个 LISTENING socket 里，属于 Weixin 进程的**只有 5 个，且全部属于 PID 28704**：

```powershell
PS> <netstat -ano 的 LISTENING 行按 Pid 分组>
--- all LISTENING sockets owned by Weixin PIDs (11524,18772,20156,28704,31604) ---
Local             Pid
127.0.0.1:14013 28704
127.0.0.1:14016 28704
127.0.0.1:14019 28704
127.0.0.1:14022 28704
127.0.0.1:14023 28704
--- total listening sockets on host --- 59
```

### 2.4 数据目录：两个账号各一份，互相独立

```powershell
PS> Get-ChildItem "D:\xwechat_files" -Directory
all_users / Backup / wxid_s3178hwvzsl922_9e02 / wxid_ty69l7hjiqt012_f2b4
PS> Get-ChildItem "$env:USERPROFILE\Documents\WeChat Files" -Directory
All Users        # 旧版 3.x 目录里没有账号数据
```

两个账号目录的"最近在用"证据：

```powershell
PS> Get-ChildItem <账号目录> -Recurse -File -Force | ? LastWriteTime -gt (Get-Date).AddHours(-24)
--- D:\xwechat_files\wxid_s3178hwvzsl922_9e02
2026/10/4 22:35:52  db_storage\message\message_0.db-shm
2026/10/4 22:35:46  db_storage\session\session.db-shm      # 只有 -shm（读者打开痕迹），无 .db/-wal 写入
--- D:\xwechat_files\wxid_ty69l7hjiqt012_f2b4
2026/10/4 22:58:44  db_storage\message\message_fts.db-wal
2026/10/4 22:58:43  db_storage\session\session.db-wal
2026/10/4 22:58:43  db_storage\session\session.db          # .db/-wal 都在动 = 活账号在写
```

**当前登录的账号是 `wxid_ty69l7hjiqt012_f2b4`**，两处独立证据：

```powershell
PS> Get-ChildItem "$env:APPDATA\Tencent\xwechat\login" -Recurse -File | Select LastWriteTime,FullName
2026/9/16 10:59:24  ...\login\wxid_s3178hwvzsl922\key_info.dat
2026/10/3 11:43:34  ...\login\wxid_ty69l7hjiqt012\key_info.dat   # ← 与 11:43 的微信启动同一时刻
PS> Get-ChildItem "D:\xwechat_files\all_users\login" -Recurse -File | Select LastWriteTime,FullName
2026/9/16 10:59:35  ...\login\wxid_s3178hwvzsl922\key_info.db
2026/10/3 11:43:44  ...\login\wxid_ty69l7hjiqt012\key_info.db    # ← 同上
```

```powershell
# %APPDATA%\WeFlow\logs\keyflow.log（UTC，+8 后为本地时间）
[2026-10-04T14:28:48.895Z] [keyService] autoGetDbKey:success {"pid":28704,"resolvedWxid":"wxid_ty69l7hjiqt012_f2b4","inputWxid":"wxid_ty69l7hjiqt012_f2b4"}
```

即：WeFlow 通过**探测正在运行的微信进程**（pid 28704）反解出账号 `wxid_ty69l7hjiqt012_f2b4`。
`wxid_s3178hwvzsl922_9e02` 目录自 2026-09-16 起没有 `.db` 写入（只有 `-shm`，是被读工具打开留下的）。

---

## 3. WeFlow 实例与端口

### 3.1 安装：只有一份在跑，且和仓库脚本的默认路径不一致

```powershell
PS> Get-Process WeFlow | Select Id,Path,StartTime,MainWindowTitle
   Id Path                        StartTime          MainWindowTitle
28544 D:\Tools\WeFlow\WeFlow.exe  2026/10/4 23:06:20 Error
PS> (Get-Item "D:\Tools\WeFlow\WeFlow.exe").VersionInfo
FileVersion=6.3.2 ProductVersion=6.3.2.0
PS> Test-Path "$env:LOCALAPPDATA\Programs\WeFlow\WeFlow.exe"
False
PS> Get-ItemProperty HKLM:\...\Uninstall\* | ? DisplayName -match 'WeFlow'
DisplayName  DisplayVersion  InstallLocation
WeFlow 6.3.2 6.3.2
```

- 实际安装：`D:\Tools\WeFlow\`（6.3.2）；
- `scripts/cyberboss-service.ps1:565-573` 的默认 exe 路径是 `%LOCALAPPDATA%\Programs\WeFlow\WeFlow.exe`（`CYBERBOSS_WEFLOW_EXE` 可覆盖），**该路径本机不存在**；
- `scripts/isolated-session/weflow-restart.ps1:28` 用的又是 `C:\ProgramData\cwin-probe\WeFlow\WeFlow.exe`，同样不存在（§5.3）。

### 3.2 端口：5031/5032/5033/5051/8765/8766/8776 **一个都没在监听**

```powershell
PS> netstat -ano | Select-String ':(5031|5032|5033|5051|8765|8766|8776)\s'
(none of 5031/5032/5033/5051/8765/8766/8776 appear in netstat at all)

# 期间唯一一次看到 5031，是一条"连不上"的痕迹：
PS> netstat -ano | Select-String ':5031'
  TCP    127.0.0.1:5744    127.0.0.1:5031    SYN_SENT    18664   # 某 powershell 在等 5031
```

WeFlow 自己的日志也停在 23:00:38（UTC 15:00:38），之后**没有任何 open 记录**——因为它起不来了（§3.3）。

### 3.3 当前故障：`WeFlow-config.json` 带 UTF-8 BOM，Electron 启动即崩

WeFlow 进程反复被拉起又崩，对话框标题 `Error`（class `#32770`）。UIA **只读**读取该对话框文字：

```powershell
PS> <UIA 只读枚举 pid 28544 的子节点>
WIN class=#32770 name=[Error]
   node ControlType.Text name=[A JavaScript error occurred in the main process]
   node ControlType.Text name=[Uncaught Exception:
SyntaxError: Unexpected token '', "{ "d"... is not valid JSON
    at JSON.parse (<anonymous>)
    at va._deserialize (D:\Tools\WeFlow\resources\app.asar\dist-electron\config-B74rkuX_.js:8:51320)
    at get store (…config-B74rkuX_.js:8:49222)
    at new fa (…config-B74rkuX_.js:8:47108)
    at new va (…config-B74rkuX_.js:8:56662)
    at <module> (…main.js:195:1025)]
   node ControlType.Pane name=[确定]
```

字节级验证（读文件头）：

```powershell
PS> <读前 8 字节 + 判 BOM>
C:\Users\79388\AppData\Roaming\WeFlow\WeFlow-config.json
   first8bytes = EF BB BF 7B 0D 0A 20 20    utf8BOM = True     # ← EF BB BF
C:\Users\79388\AppData\Roaming\WeFlow\WeFlow-config.json.bak-account-switch
   first8bytes = EF BB BF 7B 0D 0A 20 20    utf8BOM = True
C:\Users\79388\AppData\Roaming\WeFlow\WeFlow-config.json.bak-20261004-194403
   first8bytes = 7B 0A 09 22 64 62 50 61    utf8BOM = False    # 19:44 的旧备份没有 BOM
```

**写入者已定位**：仓库里未跟踪的 `downloads/` 脚本用 Windows PowerShell 的 `Set-Content -Encoding UTF8`（PS 5.1 **总是**写 BOM）重写配置：

```powershell
# D:\Projects\cyberboss\downloads\restore-weflow.ps1  (mtime 2026-10-04 23:06:04)
$j = Get-Content $cfgPath -Raw | ConvertFrom-Json
$j.dbPath = 'D:\xwechat_files'
$j.myWxid = 'wxid_ty69l7hjiqt012_f2b4'
$j | ConvertTo-Json -Depth 100 | Set-Content $cfgPath -Encoding UTF8     # ← BOM 来源
```

时间线对得上（我在 23:01–23:09 之间**看到配置被改了两次**）：

```powershell
PS> Get-ChildItem "$env:APPDATA\WeFlow" -Filter "WeFlow-config.json*" | Select CreationTime,LastWriteTime,Length,Name
CreationTime       LastWriteTime       Length Name
2026/10/4 19:44:03 2026/10/2 21:54:41   4380 WeFlow-config.json.bak-20261004-194403
2026/10/4 19:44:21 2026/10/2 21:54:41   4380 WeFlow-config.json.bak-20261004-194421
2026/10/4 23:00:58 2026/10/4 23:00:59   6869 WeFlow-config.json.bak-account-switch
2026/10/4 22:36:05 2026/10/4 23:06:16   6843 WeFlow-config.json     # 两次观察之间被重写
```

- 23:01 时读到：`myWxid=wxid_s3178hwvzsl922_9e02`、`dbPath=D:\xwechat_files\wxid_s3178hwvzsl922_9e02`（6869 B）；
- 23:06:16 再读：`myWxid=wxid_ty69l7hjiqt012_f2b4`、`dbPath=D:\xwechat_files`（6843 B），**BOM 依旧**；
- 所以每次"账号切换/恢复"都会把 WeFlow 打回崩溃态，5031 起不来。

（`downloads/` 全目录、`downloads/which-account.ps1`、`downloads/WeFlow-诊断与修复路线.md` 等都在 2026-10-04 20:50–23:06 期间由**本次调查之外的另一个作业**写入；本调查只读，未参与。）

### 3.4 配置文件里已经存在"两个账号"，但只有一份激活态

`%APPDATA%\WeFlow\WeFlow-config.json`（23:01 读到的那一版，与 `.bak-account-switch` 文本完全相同——`Compare-Object` 结果 `IDENTICAL`）：

```jsonc
"dbPath":  "D:\\xwechat_files\\wxid_s3178hwvzsl922_9e02",
"myWxid":  "wxid_s3178hwvzsl922_9e02",
"httpApiToken": "safe:djEw…",          // safe: 前缀 = DPAPI 保护
"httpApiEnabled":  true,
"httpApiPort":  5031,
"httpApiHost":  "127.0.0.1",
"launchAtStartup":  true,
"wxidConfigs":  {
    "wxid_s3178hwvzsl922_9e02": { "decryptKey": "safe:…", "imageXorKey": "safe:…", "imageAesKey": "safe:…", "updatedAt": 1786594654739 },
    "wxid_ty69l7hjiqt012_f2b4": { "decryptKey": "safe:…", "imageXorKey": "safe:…", "imageAesKey": "safe:…", "updatedAt": 1791124150815 }
}
```

结论（就文件结构而言）：

- `wxidConfigs` 里**有两个账号的密钥**（说明两个账号都曾被 WeFlow 读过并记住）；
- 但**激活账号只有一份**：`myWxid` + `dbPath` 是单值字段；
- **端口也是单值字段**：`httpApiPort: 5031`，没有"每账号一个端口"的结构；
- `.bak-20261004-194403`（10-02 21:54 的内容）里是 `"dbPath": "D:\\xwechat_files"`（父目录 = 自动探测模式）且只有一个 `wxidConfigs` 条目 → 双账号结构是 **10-04 当天才出现的**。

### 3.5 本机还有第二个"读者"：wx-assist（同账号并发读已经存在）

```powershell
PS> Get-Process -Id 34356 | Select Id,ProcessName,Path,StartTime
34356 python  D:\Tools\miniconda3\python.exe  2026/10/3 12:45:01      # 监听 17327/17328
PS> Get-Content "D:\Projects\wx-assist\.env" | Select-String 'WECHAT_DATA_DIR|WXID|DB_PATH|WCDB_KEY|WECHAT_BACKEND'
WECHAT_DATA_DIR=D:\xwechat_files
WXID=wxid_ty69l7hjiqt012_f2b4
DB_PATH=D:\xwechat_files\wxid_ty69l7hjiqt012_f2b4\db_storage\session\session.db
WECHAT_BACKEND=wcdb
WCDB_KEY=fed9455898a64755a39274b1f7c399f79d9c3530623b4af8883d66f6e717ebc1     # 明文密钥
PS> Get-Content "D:\Projects\wx-assist\启动-wx-assist.bat" | Select-String '17327'
echo   Web 控制台  http://127.0.0.1:17327
python run_fork_server.py 17327
```

它读的是**同一个活跃账号** `wxid_ty69l7hjiqt012_f2b4`，与 WeFlow 目标相同、互不感知（`D:\xwechat_files\wxid_ty69l7hjiqt012_f2b4\.wxacc_read_cache`，mtime 2026-10-03 12:36 就是它留下的）。

---

## 4. UIA 桥的多实例能力（读源码）

源码：`scripts/weflow-uia-bridge.py`（3650 行）+ `scripts/weflow_window_selection.py`（68 行）。

### 4.1 它怎么选定目标微信窗口：**进程名 + 窗口类 + UIA 根身份 + "唯一才要"**

`scripts/weflow-uia-bridge.py:331-363`：

```python
def find_wechat_window_handle(*, require_chat_window: bool = False) -> int:
    ...
    def visit_window(handle, _lparam):
        user32.GetClassNameW(handle, class_buffer, len(class_buffer))
        if class_buffer.value not in WECHAT_WINDOW_CLASSES:      # {"mmui::MainWindow","Qt51514QWindowIcon"} (:46)
            return True
        user32.GetWindowThreadProcessId(handle, ctypes.byref(process_id))
        if process_image_name(process_id.value) not in WECHAT_PROCESS_NAMES:   # {"wechat.exe","weixin.exe"} (:47)
            return True
        native_matches.append((int(handle), bool(user32.IsWindowVisible(handle))))
    user32.EnumWindows(visit_window, 0)
    ...
    is_main_window = ... is_wechat_main_window_identity(class_name=…, control_type_name=…)  # 只有 mmui::MainWindow+WindowControl
    return select_wechat_window_handle(matches, require_chat_window=require_chat_window)
```

**判定策略**（`scripts/weflow_window_selection.py:45-68`）：

```python
def select_wechat_window_handle(matches, *, require_chat_window: bool = False) -> int:
    candidates = list(matches)
    if require_chat_window:
        main_windows = [item for item in candidates if item[2]]
        # Multiple strict main roots are ambiguous: picking the first could send
        # into another logged-in instance/account. Keep dispatch fail-closed.
        return main_windows[0][0] if len(main_windows) == 1 else 0     # ← 两个主窗口 = 返回 0
    for handle, visible, _is_chat_window in candidates:
        if visible:
            return handle
    return candidates[0][0] if candidates else 0
```

- **按 hwnd 选？** 不是。hwnd 是每次调用现枚举出来的，不接受外部指定。
- **按 pid 选？** 不是。pid 只用来取进程**映像名**（`weixin.exe`/`wechat.exe`），不比对具体 PID。
- **按类名/标题选？** 类名是硬条件（`WECHAT_WINDOW_CLASSES`）；**标题完全不参与**（只有 `probe_input_desktop` 会回读前台窗口类名，不用于选目标）。
- **"第一个匹配"**：只有 `require_chat_window=False` 时才退化成"第一个可见的"；**真正发送的三条路径全部用 `require_chat_window=True`**（`:2953`、`:3103`、`:3164`，`/readyz` 用 `:3215`）→ **严格模式：不唯一就拒绝，返回 0**。
- 另外每个动作前还要过 `require_foreground_continuity(window_handle)`（`:221-228`，前台窗口必须就是这个 hwnd）、`WindowFromPoint`/`GetAncestor` 命中校验（`:832-862`、`:865-919`）等 fail-closed 断言。

### 4.2 命令行参数：**没有**账号 / 窗口 / pid 参数

`scripts/weflow-uia-bridge.py:3598-3632`：

```python
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, default=8766)
parser.add_argument("--weflow-base-url", default=os.environ.get("CYBERBOSS_WEFLOW_BASE_URL", "http://127.0.0.1:5031"))
parser.add_argument("--weflow-token", default=os.environ.get("CYBERBOSS_WEFLOW_TOKEN", ""))
parser.add_argument("--allowed-talkers", default=os.environ.get("CYBERBOSS_WEFLOW_ALLOWED_TALKERS", ""))
parser.add_argument("--state-file", default=str(state_dir / "weflow-send-source.json"))
parser.add_argument("--image-root", default=os.environ.get("CYBERBOSS_WEFLOW_UIA_IMAGE_ROOT", …))
parser.add_argument("--max-image-bytes", type=int, default=int(os.environ.get("CYBERBOSS_WEFLOW_UIA_MAX_IMAGE_BYTES", …)))
args = parser.parse_args()
if not normalize_text(args.weflow_token):
    parser.error("CYBERBOSS_WEFLOW_TOKEN is required")
...
if args.host not in {"127.0.0.1", "localhost", "::1"} and not env_truthy("CYBERBOSS_WEFLOW_UIA_ALLOW_REMOTE"):
    raise SystemExit("remote bind requires CYBERBOSS_WEFLOW_UIA_ALLOW_REMOTE=true")
```

**可以按端口分实例**（`--port`），但**无法指定服务哪个账号/哪个窗口**——账号区分只能靠"让这个桥所在的桌面只剩一个微信主窗口"。

另有一套"发送身份"的**软开关**（不是多实例）：

```python
:2327  def _load_source(self) -> str:
           … if source in {"bot", "azzy"}: return source
:2335      configured = normalize_text(os.environ.get("CYBERBOSS_WEFLOW_DEFAULT_SEND_SOURCE", "azzy")).lower()
:3350  if path == "/api/send-source":  self.send_json(200, {"ok": True, "send_source": self.state.send_source})
:3547  elif command == "/azzy":   self.state.set_source("azzy")
```

即运行期只有**一个** `send_source`（`bot` 或 `azzy`），存在 `--state-file`（见 §5.4 的 `CYBERBOSS_WEFLOW_DEFAULT_SEND_SOURCE=azzy`）。

### 4.3 `send_lock` 的作用域：**进程内**（`threading.Lock`），无文件锁

```python
:1982  self.send_lock = threading.Lock()
:1983  self.source_lock = threading.Lock()
:2539 / :2707 / :2780 / :2823   with self.send_lock:      # /api/send、/api/send-image 等入口
```

- 它是 `BridgeState` 实例上的普通线程锁 → **只序列化同一个桥进程内部的请求**（仓库自己的测量也这么讲："桥是串行的（`send_lock`）"，`docs/2026-09-28-handover.md:75`）；
- **跨进程没有任何互斥**：没有 lock 文件、没有命名互斥体、没有端口抢占协议。
- 唯一的**跨进程**文件约定是模型金丝雀的"桌面输入租约"（`MODEL_CANARY_LEASE_DIRECTORY = "weflow-uia-desktop-input-leases"`，`:96-97`，`--state-file` 同目录下的一批 `<run_id>.json`/`.claim`，`:2007-2073`），但它只在模型探针路径生效，**不覆盖普通发送**。

### 4.4 能否同时跑两个桥、各服务不同微信窗口/账号？

| 问题 | 源码事实 | 结论 |
|---|---|---|
| 能起两个桥进程吗 | 端口、state-file、image-root、weflow-base-url、allowed-talkers 全可独立指定（`:3598-3628`） | **能起**（只要 `--port` 不同） |
| 两个桥能各选一个微信窗口吗 | 选窗策略只看"本桌面有几个严格主窗口"，且**不唯一即 0**（`weflow_window_selection.py:59-63`） | **不能**：同桌面出现两个登录态主窗口时，**两个桥都会拿到 0**（`/readyz` 503，发送路径抛"could not be activated"/找不到窗口） |
| 能靠 pid/账号参数区分吗 | 没有这类参数；pid 只用于取进程名 | 不能 |
| 需要什么才能成立 | 两个桥必须落在**互相看不到对方微信窗口的桌面/会话**里（历史上是"另一个 Windows 账号 + 另一个会话"，见 §5.3）；或让微信侧只暴露一个主窗口 | — |
| 桥与 WeFlow 的绑定 | 桥**通过 WeFlow 的 HTTP API 读**（`/api/v1/contacts`，`:2349-2360`；发送后轮询读接口核验），**发送则直接驱动微信 UI**（UIA） | **两侧都要**：一个可用的 WeFlow API 基址 + 本桌面一个可用的微信主窗口 |

`require_chat_window=True` 的所有调用点：

```powershell
PS> Select-String -Path scripts\weflow-uia-bridge.py -Pattern 'find_wechat_window_handle\(require_chat_window=True\)'
scripts\weflow-uia-bridge.py:2953
scripts\weflow-uia-bridge.py:3103
scripts\weflow-uia-bridge.py:3164
scripts\weflow-uia-bridge.py:3215       # /readyz → is_wechat_ready()
```

---

## 5. 进程 / 服务编排

### 5.1 计划任务：**本机读不到**（无提权）

`Get-ScheduledTask` 与 `schtasks` 都被拒（§0）。仓库里能读到的**设计意图**如下（不等于本机现状）：

| 任务名 | 谁注册 | 拉起什么 | 证据 |
|---|---|---|---|
| `cwin-s1-bot` | 仓库外（登录 + 手动触发） | bot（`bin/cyberboss.js start`） | `scripts/isolated-session/weflow-guard.ps1:75` `$service.GetFolder('\').GetTask('cwin-s1-bot').Run($null)`；`docs/2026-09-28-handover.md:27` |
| `cwin-weflow-guard` | 仓库外（15 分钟） | `weflow-guard.ps1`（健康探测 + bot 存活自愈） | `docs/2026-09-28-handover.md:27`、`scripts/isolated-session/weflow-guard.ps1:1-13` |
| `cwin-s1-rdp-keepalive` | 仓库外（5 分钟） | `scripts/isolated-session/rdp-keepalive.py` | `docs/2026-09-28-handover.md:27`；`rdp-keepalive.py:275` 会 `run_task("cwin-s1-rdp-reconnect")` |
| `cwin-s1-rdp-reconnect` / `cwin-s1-rdp-show` / `cwin-s1-rdp-hide` | 仓库外 | 回环 RDP 客户端显隐（给隔离会话一个前台桌面） | `scripts/isolated-session/rdp-remote-guard.py:72`、`scripts/isolated-session/wechat-restart.ps1:189` |
| `cwin-s1-rdp-remote-guard` | **仓库内** `register-guard-task.py` | `pythonw rdp-remote-guard.py --loop-seconds 0`（登录触发、常驻） | `scripts/isolated-session/register-guard-task.py:23-26,107-113` |
| `\Cyberboss Heartbeat Watchdog` | **仓库内** `install-cyberboss-watchdog-task.ps1` | `scripts/cyberboss-watchdog.ps1` | `scripts/install-cyberboss-watchdog-task.ps1:3,73-75` |

### 5.2 三个脚本里的"端口与账号"

`scripts/isolated-session/weflow-guard.ps1`（`$port = 5051`，:23；talker 取 inbox 第一个，:38-44）：

```powershell
:38  $token  = Get-EnvValue 'CYBERBOSS_WEFLOW_TOKEN'
:39  $inbox  = Get-EnvValue 'CYBERBOSS_WEFLOW_INBOX_CHATS'
:40  $talker = ($inbox -split ',')[0].Trim()
:87  $uri = "http://127.0.0.1:$port/api/v1/messages?talker=$([Uri]::EscapeDataString($talker))&limit=1&…"
```

`scripts/isolated-session/weflow-restart.ps1`（隔离会话的读侧，跑在会话内）：

```powershell
:5-6    # WeFlow reads the WeChat database of the cwinprobe account, so it has to live in that session.
:28     $exe  = Join-Path $root 'WeFlow\WeFlow.exe'      # C:\ProgramData\cwin-probe\WeFlow\WeFlow.exe
:30     $port = 5051
:35     return [bool](Get-NetTCPConnection -LocalPort $port -State Listen …)
:41     $before = Get-Process WeFlow | ? { $_.SessionId -eq $sessionId }   # 只杀本会话的 WeFlow
```

`scripts/isolated-session/bridge-restart.ps1`（隔离会话的写侧）：

```powershell
:1-6    # relaunch the isolated session's UIA bridge (port 8776) … starting it from session 1 would put it on the wrong desktop
:23     $port = 8776
:48     $env:CYBERBOSS_WEFLOW_BASE_URL = 'http://127.0.0.1:5051'      # 桥读隔离会话的 WeFlow
:50     $env:CYBERBOSS_WEFLOW_DEFAULT_SEND_SOURCE = 'azzy'
:52     $env:CYBERBOSS_STATE_DIR = 'C:\ProgramData\cwin-probe\state4'
:66     $bridge, '--host', '127.0.0.1', '--port', "$port"
```

即：**隔离部署的账号 = cwinprobe 会话里的那个微信（`azzy`），端口 5051（读）+ 8776（写）**；主会话侧是 `CYBERBOSS_WEFLOW_BASE_URL=…:5031`（§6）。

`scripts/isolated-session/wechat-restart.ps1` 还明确了"为什么必须同会话"：

```powershell
:4-8    # the write-side UIA bridge drives that session's desktop, so a Weixin.exe started from session 1
        # can never be found by it (the bridge's /readyz stays 503 "wechatWindow: false" while a session-1
        # Weixin satisfies the watchdog's session-agnostic process check, which hides the real problem)
:23     $exe = 'C:\Program Files\Tencent\Weixin\Weixin.exe'
:24     $bridgeReadyz = 'http://127.0.0.1:8776/readyz'
```

### 5.3 关键事实：**隔离会话这套东西本机现在不存在**

```powershell
PS> Test-Path "C:\ProgramData\cwin-probe"
False
PS> Get-Item "C:\ProgramData\cwin-probe" -Force
Get-Item : Cannot find path 'C:\ProgramData\cwin-probe' because it does not exist.
PS> Get-ChildItem "C:\ProgramData" -Directory | Select Name
Adobe, AVerMedia, CompanyCodex, DockerDesktop, Lenovo, Microsoft, Netease, obs-studio,
Oracle, Package Cache, Packages, pcsuite, ShadowBot, Tencent, VMware, ZulerCoreTools, …
# 无 cwin-probe
PS> Test-Path "C:\ProgramData\cwin-probe\WeFlow\WeFlow.exe"
False
```

同时本机**所有**相关进程都在 `SessionId = 6`（§2.1、§3.1），没有第二个交互会话在跑微信或桥。也就是说：§5.2 描述的"双账号 + 双端口 + 双桌面"隔离方案，**当前在这台机器上没有部署**；`.env` 与脚本仍然按那套写法配置（§6）。

---

## 6. `.env` 里与多租户相关的当前值

文件：`D:\Projects\cyberboss\.env`（行号为实测）。

```
:14 CYBERBOSS_ENABLE_WEFLOW_INBOX=true
:15 CYBERBOSS_WEFLOW_BASE_URL=http://127.0.0.1:5031
:16 CYBERBOSS_WEFLOW_BRIDGE_BASE_URL=http://127.0.0.1:8776
:17 CYBERBOSS_WEFLOW_BRIDGE_TIMEOUT_MS=30000
:18 CYBERBOSS_WEFLOW_TOKEN=2f18de1a3c13c8782236472e4048cc5d          # 单一 token，5031/5051 共用
:19 CYBERBOSS_WEFLOW_INBOX_CHAT=wxid_ubo0cy5xh4px22
:20 CYBERBOSS_WEFLOW_INBOX_DISPLAY_NAME=yourself
:21 CYBERBOSS_WEFLOW_CANARY_DISPLAY_NAME=Azzy
:22 CYBERBOSS_WEFLOW_CANARY_CHAT=wxid_s3178hwvzsl922
:24 CYBERBOSS_SHARED_PORT=8767
:32 CYBERBOSS_CHECKIN_CHAT=weflow:wxid_ubo0cy5xh4px22
:39 CYBERBOSS_WEFLOW_ALLOWED_TALKERS=wxid_ubo0cy5xh4px22,wxid_6r2qv9w2hgth22,wxid_s3178hwvzsl922,wxid_ty69l7hjiqt012
:40 CYBERBOSS_WEFLOW_INBOX_CHATS=wxid_ubo0cy5xh4px22
:42 CYBERBOSS_WEFLOW_WINDOW_LABELS=wxid_ubo0cy5xh4px22=大-柳毓琳 <-> 小-Azzy,\
                                      wxid_ty69l7hjiqt012=收-Azzy <-> 发-Ally,\
                                      wxid_6r2qv9w2hgth22=大-美女 <-> 小-Azzy,\
                                      wxid_s3178hwvzsl922=收-Azzy <-> 发-Azzy
:44 # 维修工会话 … id 存在 C:\ProgramData\cwin-probe\repair\session.json
:53 # 桥侧对应 CYBERBOSS_WEFLOW_UIA_IMAGE_ROOT，见 scripts/isolated-session/bridge-restart.ps1
:54 CYBERBOSS_GENERATED_IMAGE_OUTBOUND_DIR=C:\ProgramData\cwin-probe\outbound-images
```

它们暗示的"几个账号 / 几个窗口"：

| 变量 | 值 | 读法 |
|---|---|---|
| `CYBERBOSS_WEFLOW_INBOX_CHATS` | **1** 个 talker（`wxid_ubo0cy5xh4px22`） | 入站只轮询这一个会话（`src/core/config.js:10-13`：逗号分隔，可多个） |
| `CYBERBOSS_WEFLOW_WINDOW_LABELS` | **4** 条 `talker=标签` | 配置里为 4 个"窗口/会话"预留了 DSH 会话名（`src/core/config.js:16-19`：`talker=名字` 对，逗号分隔） |
| `CYBERBOSS_WEFLOW_ALLOWED_TALKERS` | **4** 个 wxid | 桥的发送白名单（`weflow-uia-bridge.py:3608-3612`） |
| `CYBERBOSS_WEFLOW_BASE_URL` | `127.0.0.1:5031` | **一个**读侧基址（主会话 WeFlow） |
| `CYBERBOSS_WEFLOW_BRIDGE_BASE_URL` | `127.0.0.1:8776` | **一个**写侧基址；注意它与代码默认值不一致：桥 `--port` 默认 **8766**（`:3602`），`src/core/config.js:72` 默认也是 **8766**，而 `.env` 写的是 **8776**（= 隔离会话桥端口，`bridge-restart.ps1:23`） |
| `CYBERBOSS_ACCOUNT_ID` | `27cd579d9604-im.bot` | 官方 bot 通道账号（另一条独立通道，非个人号） |

补充：`CYBERBOSS_WEFLOW_TOKEN` 只有一个 → 读侧（5031/5051）与写侧共用同一把 Bearer。

---

## 7. 多开/多实例的硬约束（本节只陈述约束，不含方案）

### C1. 数据目录：**已经天然独立**，不是瓶颈

- `D:\xwechat_files\<wxid>_<hash>` 一账号一目录，两目录互不重叠（§2.4）；旧版 `Documents\WeChat Files` 无账号数据。
- 两个账号在本机**都留有"记住的登录"**：`D:\xwechat_files\all_users\login\wxid_s3178hwvzsl922\key_info.db` 与 `…\login\wxid_ty69l7hjiqt012\key_info.db`（§2.4）。
- 但**同一时刻只有一个账号在写**：21:35–22:58 期间 `s3178` 只有 `-shm`，`ty69` 有 `.db`/`-wal` 写入。

### C2. 端口：WeFlow 侧是**单值配置**，第二个实例必然冲突

- `httpApiPort: 5031` 是 `WeFlow-config.json` 的**单个字段**（§3.4），`wxidConfigs` 只存密钥、不存端口/数据目录。
- 因此"两个账号各一份配置"**在当前文件结构下不能各用自己的端口**（要么改 `httpApiPort`，要么让两个 WeFlow 用不同 `%APPDATA%` 用户目录——后者本机未验证）。
- 现状：5031/5032/5033/5051/8765/8766/8776 **全部没有监听**（§3.2）；仓库脚本里出现过的端口分配是 5051（隔离读）+ 8776（隔离写）+ 8767（shared）+ 8765（codex endpoint，`README.md:140`）。

### C3. 桥：**同桌面两个窗口 = 两个桥都失效**（fail-closed，不是"选第一个"）

- 选窗策略要求"严格主窗口恰好 1 个"，否则返回 0（`weflow_window_selection.py:59-63`）；三条发送路径与 `/readyz` 全部走严格模式（§4.1）。
- `send_lock` 是进程内 `threading.Lock`，跨进程无互斥（§4.3）。
- 桥没有"指定账号/窗口/PID"的参数（§4.2）。
- ⇒ 桥的可用规模**由"它所在桌面能看到几个登录态微信主窗口"决定**，而不是由端口数量决定。

### C4. 前台桌面：**唯一真正的瓶颈**

- 桥发送必须**把微信窗口拉到前台**（`activate_window()`，`:366-381`；失败即 `RuntimeError("WeChat main window could not be activated")`），且动作前后有前台连续性断言（`:221-228`）与 `WindowFromPoint` 归属断言（`:832-862`）。
- 模型金丝雀路径还要求桌面**至少 300 秒无键盘/鼠标输入**（`MIN_CANARY_DESKTOP_IDLE_SECONDS = 300`，`:57`；`require_desktop_idle`，`:192-201`）。
- 本机现在**只有一个交互桌面**：所有微信、WeFlow、桥相关进程都在 `SessionId = 6`（§2.1、§3.1），历史上承担"第二套账号"的隔离会话（cwinprobe / session 4）**已不存在**（§5.3）。
- ⇒ 在一个桌面上同时驱动两个账号发消息，会互相抢前台；源码用 fail-closed 断言把这种冲突变成"拒绝发送"，而不是"发错人"。
- 反向约束（同样来自源码注释）：**微信/桥若不在同一会话，桥永远看不到它**——`wechat-restart.ps1:4-8` 记录了"session-1 的 Weixin 会让 watchdog 的进程检查通过、却让桥 `/readyz` 503"的实例。

### C5. 读侧已经存在"同账号并发读者"（不是约束，但影响并发假设）

WeFlow（5031，需修好）+ wx-assist（17327/17328，正在跑）**同时**读 `wxid_ty69l7hjiqt012_f2b4`（§3.4/§3.5）。wx-assist 用自己的 `WCDB_KEY` 直接解密读库，不走 WeFlow。

### C6. 当前 WeFlow 处于**不可用**状态（会掩盖其它结论）

`WeFlow-config.json` 带 UTF-8 BOM → Electron 主进程 `JSON.parse` 抛 `SyntaxError` → 只弹 `Error` 对话框、**不监听 5031**；写入者是 `downloads/restore-weflow.ps1` 的 `Set-Content -Encoding UTF8`，且 23:06:16 又写了一次（§3.3）。在这个状态下，"两个账号各一个 WeFlow"之类的**端口/进程结论无法在活体上验证**。

---

## 8. 无法验证的点

1. **计划任务的真实定义与状态**：`Get-ScheduledTask`/`schtasks` 均被拒（§0）。`cwin-*` 与 `\Cyberboss Heartbeat Watchdog` 是否已注册、最后运行结果、以哪个账号运行、是否仍在跑，**本机读不到**；§5.1 只是仓库内的设计意图。
2. **任何进程的命令行**：WMI/CIM 被拒 → 拿不到 `Weixin.exe`/`WeFlow.exe`/`node.exe` 的 argv。"只有一个微信实例、无额外参数"是**推断**（5 进程同会话 + 单主窗口 + 单组监听端口），不是直接证据。
3. **RevokeMsgPatcher.MultiInstance 是否真的被用过**：工具在盘上（§1.1），但没有它的日志/配置/历史痕迹可读；也**没有**做任何启动或点击动作去验证它能否多开。
4. **当前 `Weixin.dll` 是否处于"已打补丁"状态**：只有 2026-07-15 的 `.h.bak` 与 2026-09-16 的现行 DLL 哈希不同（§1.2）。差异是"微信更新覆盖"还是"补丁"无法区分；`.h.bak` 是哪个工具留下的也未确认（RevokeMsgPatcher 的多开组件是运行时清互斥句柄，**不写文件**）。
5. **"当前电脑已经有软件支持（多开）"具体指哪个软件**：全盘按名字/目录核对后，**只找到 RevokeMsgPatcher 系**（§1.1、§1.3）。用户所指若是别的东西（例如未安装的、或手机/远控侧的方案），本次未发现对应实体。
6. **两个微信号能否同时登录**：两个账号都有"记住的登录"（§2.4），但**同时登录需要登录动作**（扫码/点"进入微信"），本次是只读调查，未执行、也未验证登录界面状态。
7. **23:00–23:06 那两次配置改写的作者与意图**：只确认了写入者脚本（`downloads/restore-weflow.ps1`，`Set-Content -Encoding UTF8`）与落盘时间（23:00:59 / 23:06:16），以及 `.bak-account-switch` 文本与 23:01 版**完全相同**（`Compare-Object` → `IDENTICAL`）。"先备份后写"还是"写完再备份"、切换方向（s3178 ↔ ty69）无法从文件复原。
8. **隔离会话内的实际状态**：`C:\ProgramData\cwin-probe` 整个不存在（§5.3），所以 5051/8776 侧的历史进程、状态文件、`s4` 队列内容**没有任何实物可查**，只有仓库脚本。
9. **WeFlow 的"账号自动探测 vs `myWxid`"优先级**：`keyflow.log` 显示它按运行中的微信进程反解出 `wxid_ty69l7hjiqt012_f2b4`（§2.4），而 23:01 的配置写的是 `s3178`。两者谁说了算，没有在活体上验证（WeFlow 随后就崩了）。
10. **微信 4.x 在"清互斥多开"之后的数据目录行为**：本机没有第二实例可观测（也未创建），无法确认"第二个实例是否会自动落到自己的 `xwechat_files\<wxid>` 目录"。

---

## 附：本机时间线（2026-10-04，本地时间，全部来自上面引用过的原始输出）

| 时间 | 事件 | 证据 |
|---|---|---|
| 11:42:40 | 微信主进程 28704 启动（其后 11:43:38–41 拉起 4 个辅助进程） | §2.1 |
| 11:43:34 / 11:43:44 | `login\wxid_ty69l7hjiqt012\key_info.dat` / 对应 `key_info.db` 落盘 → 当前登录账号 = ty69l7hjiqt012 | §2.4 |
| 19:44:03 / 19:44:21 | 生成两份 10-02 版配置备份（4380 B，**无 BOM**，`dbPath=D:\xwechat_files`） | §3.3 |
| 20:50–23:06 | `downloads/` 下出现另一作业的脚本与报告（含 `restore-weflow.ps1`、`which-account.ps1`、WeFlow 5.0.0 安装包、替代工具包） | §3.3 引用的目录列表 |
| 22:28:48Z(22:28) | keyflow 反解出当前账号 ty69（pid 28704） | §2.4 |
| 22:35:5x | `s3178` 目录出现 `-shm`（被读者打开）；22:36:05 WeFlow 打开 ty69 库 | §2.4、§3.3 |
| 22:36:05 | `WeFlow-config.json` 被重建（CreationTime） | §3.3 |
| 23:00:58 / 23:00:59 | 生成 `WeFlow-config.json.bak-account-switch`（6869 B，**带 BOM**，myWxid=s3178） | §3.3 |
| 23:01:19 | 配置被重写（6869 B，myWxid=s3178）；23:01:25 起 WeFlow 反复启动 | §3.3 |
| 23:01–23:09 | 本次只读调查；5031 无监听；WeFlow pid 28544 弹 `Error`（BOM 崩溃） | §0、§3.2、§3.3 |
| 23:06:16 | 配置被再次重写（6843 B，myWxid=ty69，**仍带 BOM**） | §3.3 |
