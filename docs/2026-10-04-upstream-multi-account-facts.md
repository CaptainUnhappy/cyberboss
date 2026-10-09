# 上游能力事实：WeFlow / 微信 Windows 4.x / iLink bot 的多账号与多实例 — 2026-10-04

> **只读调查。** 本次没有启动/停止任何进程或服务，没有改任何源码、配置或服务，没有登录动作。
> 调查时点：**2026-10-04 23:0x–23:5x (+08:00)**。
> 本文件只给事实与硬约束，**不含方案建议、不做架构决策**。
> 姊妹篇（本机侧事实，非上游）：[2026-10-04-local-multitenant-facts.md](2026-10-04-local-multitenant-facts.md)。

## 0. 阅读须知：证据分级与引用约定

每条结论后面跟来源。分级含义：

| 标记 | 含义 |
|---|---|
| **【一手已验证】** | 官方一手来源，或本机受版本管理的文件/安装产物的直接读取结果，本次亲自核对过 |
| **【仅有旁证】** | 第三方博客/社区逆向/SDK 文档/搜索摘要，未取得一手确认 |
| **【无法验证】** | 本次取不到。**不代表"不存在"** —— 见 §5 逐条列出试过的路径 |

引用约定：

- 普通文本文件用 `文件:行号`。
- `analysis/weflow620/asar-src/dist-electron/*.js` 与 `dist/assets/*.js` 是**压缩成单行的 bundle**，行号无意义（整个文件是一行），因此改用 `文件 @字节偏移` 标注，并给出文件总长度以便复核。
- 路径 `%APPDATA%` = `C:\Users\79388\AppData\Roaming`。**该目录在磁盘上的真实大小写是 `weflow`（小写）**，不是 `WeFlow`（本次 `Get-ChildItem $env:APPDATA` 实测）。

---

# 1. WeFlow 能否多实例并存？

## 1.1 决定性事实：WeFlow 6.2.0 自己上了 Electron 单实例锁，第二个实例会直接退出

**【一手已验证】** 本机安装的 WeFlow 6.2.0 主进程 bundle 里存在 `app.requestSingleInstanceLock()`，并且**拿不到锁就 `app.quit()`**：

```js
// analysis/weflow620/asar-src/dist-electron/main.js @字节 2669222（文件总长 2672258）
var U0=null, W0=r.app.requestSingleInstanceLock();
W0||r.app.quit(),
r.app.on(`second-instance`,()=>{
  !U0||U0.isDestroyed()||(U0.isMinimized()&&U0.restore(),U0.isVisible()||U0.show(),U0.focus())
});
```

同一文件在 `whenReady` 里还有第二道闸：`if(!W0)return;`（同一字节窗口内可读到）。

即：**同一"应用标识"下，第二个 WeFlow 进程不会变成第二个可用实例，它会退出，并把已有窗口置顶**。这是"多实例"路径上最硬的一堵墙。

## 1.2 这把锁的作用域：不是全局，是**按 Windows 用户**隔离的

**【一手已验证】** Electron 官方 `app` 文档在 `second-instance` 事件下写明：

> "If the second instance is started by a different user than the first, the `argv` array will not include the arguments."
> — <https://www.electronjs.org/docs/latest/api/app>（本次 fetch，2026-10-04）

**【仅有旁证】** Electron issue #24447 标题为 "requestSingleInstanceLock does not report a running instance for a different user"（<https://github.com/electron/electron/issues/24447>）。**注意**：该页本次 fetch 只取回导航外壳、正文被截断，标题来自搜索结果列表，未见正文。

**【仅有旁证】** "单实例锁按 userData 目录派生 / 换 userData 即换锁"这一机制，本次**没有**读到 Electron 的 `ProcessSingleton` 源码，故只算旁证。本次读到的相关一手线索只有上面那条"不同用户不投递 argv"的官方注解。

**【一手已验证】** 本仓库的生产部署本身已经证明"跨 Windows 用户 → 两个 WeFlow 并存"是可行的：`.agents/notes/implemented/process/2026-09-18-rdpwrap-isolated-session-deployment.md:20-23` 记录——机器人号在隔离会话（用户 `cwinprobe`）用 **HTTP 5051** 的 WeFlow 读 Azzy 的库；而 `%APPDATA%\weflow\WeFlow-config.json` 属于用户 `79388`，端口 **5031**。两者同时在跑。

> **结论（事实层面）**：WeFlow **没有**多实例开关或文档；跨实例并存目前在本机是靠**不同 Windows 用户**（因而不同 `%APPDATA%`）实现的，不是靠 WeFlow 的任何 per-instance 配置能力。

## 1.3 配置是不是 per-instance？

### 1.3.1 配置文件的物理事实

**【一手已验证】** 配置文件路径 `%APPDATA%\weflow\WeFlow-config.json`（真实大小写 `weflow`）。同目录另有 `WeFlow-cache-maps.json`，以及**三个备份**，其中一个是 `WeFlow-config.json.bak-account-switch`（mtime 2026-10-04 23:00:59）——**文件名本身就说明"切换账号"是一个会重写整份配置的动作**（【仅有旁证】：命名是文件名推断，未见代码里生成该名字的位置）。

该文件当时有 **98 个顶层键**、6869 字节。

### 1.3.2 配置是"每个 Windows 用户一份"，账号维度只覆盖**密钥**

**【一手已验证】** 与账号强相关的键全部是**单数**（=当前选中账号）：

| 键 | 实测值/类型 | 说明 |
|---|---|---|
| `dbPath` | `D:\xwechat_files\wxid_s3178hwvzsl922_9e02` | 指向**被选中那一个**账号目录的完整路径 |
| `myWxid` | `wxid_s3178hwvzsl922_9e02` | 被选中的账号 ID |
| `decryptKey` / `imageXorKey` / `imageAesKey` | 加密串 | 当前账号的密钥（单数） |
| `httpApiEnabled` | `True` | HTTP API 开关 |
| `httpApiPort` | `5031` | **全局单值** |
| `httpApiHost` | `127.0.0.1` | 全局单值 |
| `httpApiToken` | `safe:<...>`（safeStorage 加密） | 全局单值 |

账号维度的**唯一**多值结构是键缓存：

```
wxidConfigs = {
  "wxid_s3178hwvzsl922_9e02": { decryptKey, imageXorKey, imageAesKey, updatedAt: 1786594654739 },
  "wxid_ty69l7hjiqt012_f2b4": { decryptKey, imageXorKey, imageAesKey, updatedAt: 1791124150815 }
}
```

**【一手已验证】** 删除账号的 IPC 处理器把这一点写得最直白（`main.js @字节 2643012`）：

```js
i.set(`myWxid`,``), i.set(`decryptKey`,``), i.set(`imageXorKey`,0), i.set(`imageAesKey`,``),
i.set(`dbPath`,``), i.set(`lastOpenedDb`,``), i.set(`onboardingDone`,!1), i.set(`lastSession`,``)
```

——删掉当前账号后，这些**单数键被清空**、`onboardingDone` 被重置回 `false`（=要重走引导）。这证明 `myWxid/dbPath/密钥` 就是"当前账号"这一个槽位。

**【一手已验证】**（上游主分支，用于对照命名演进）上游同名概念已改名为 `myAccountId` / `accountConfigs`，并有一个 `getImageKeysForCurrentAccountId()` 显式实现"全局键 + 按账号覆盖"；`config.ts` 里 `interface ConfigSchema` 是唯一权威清单（**没有** JSON Schema 文件、**没有**配置文档页；上游 `docs/` 只有 `HTTP-API.md` 与 `third-party-components.md`）。来源：`https://raw.githubusercontent.com/hicccc77/WeFlow/main/electron/services/config.ts`、`https://api.github.com/repos/hicccc77/WeFlow/contents/docs?ref=main`。

### 1.3.3 定向重定位配置目录的环境变量：**只对 worker 生效**

**【一手已验证】** 6.2.0 里存在 `WEFLOW_CONFIG_CWD` / `WEFLOW_USER_DATA_PATH`，但配置存储的 `cwd` 覆盖**被 `WEFLOW_WORKER === '1'` 门控**（`config-B74rkuX_.js @字节 191223`）：

```js
projectName: String(process.env.WEFLOW_PROJECT_NAME||`WeFlow`).trim()||`WeFlow`
}, n = process.env.WEFLOW_WORKER === `1`;
if (n) {
  let e = String(process.env.WEFLOW_CONFIG_CWD||process.env.WEFLOW_USER_DATA_PATH||``).trim();
  e && (t.cwd = e)
}
```

主进程 fork worker 时把两者都设成主进程的 `userData`（`main.js @字节 2618924`）：

```js
v={env:{...process.env, WEFLOW_WORKER:`1`, WEFLOW_CONFIG_CWD:m, WEFLOW_USER_DATA_PATH:m}, ...}
// 其中 m = r.app.getPath(`userData`)
```

**【一手已验证】** 主进程的**其它**落盘位置确实会读这两个变量，例如：

```js
// config-B74rkuX_.js @字节 207100
getUserDataPath(){ return String(process.env.WEFLOW_USER_DATA_PATH||process.env.WEFLOW_CONFIG_CWD||``).trim()
                      || Sa?.getPath?.(`userData`) || process.cwd() }
getCacheBasePath(){ return (0,f.join)(this.getUserDataPath(),`cache`) }
```

（同类写法还出现在 `main.js @字节 756167`（导出）、`2134058`（insight 记录）、`2426841`（群总结）、`2249054`（agent 图片根 `agent-images`）等。）

**【一手已验证】** 本次在 6.2.0 的 bundle 里**没有**找到 `app.setPath('userData', ...)`（对 `setPath('userData')` / `setPath("userData")` 的全量搜索均 0 命中）。所以：`app.getPath('userData')` 的取值在 6.2.0 里是**只读的**，改它只能靠 Electron/Chromium 自己的命令行开关，而不是 WeFlow 的配置。

## 1.4 HTTP 端口：默认 5031，占用即**明确失败**，不递增

**【一手已验证】** `main.js @字节 1723626`：

```js
uM = new class n {
  server=null; port=5031; host=`127.0.0.1`; running=!1;
  async start(e=5031, t=`127.0.0.1`){
    return this.running&&this.server ? {success:!0,port:this.port} : (this.port=e, this.host=t, new Promise(e=>{
      this.server = _.createServer((e,t)=>this.handleRequest(e,t)),
      this.server.on(`error`, t=>{
        t.code===`EADDRINUSE`
          ? (console.error(`[HttpService] Port ${this.port} is already in use`),
             e({success:!1, error:`Port ${this.port} is already in use`}))
          : (console.error(`[HttpService] Server error:`,t), e({success:!1,error:t.message}))
      }),
      this.server.listen(this.port, this.host, ()=>{ this.running=!0; ... e({success:!0,port:this.port}) })
    }))
  }
}
```

- 端口来自渲染进程传入：`r.ipcMain.handle('http:start', async(e,t,n)=>{ ... return uM.start(t||5031, r) })`（`main.js @字节 2669222` 同一窗口）。
- **没有任何 `port+1` / 重试 / 扫空闲端口**的逻辑；占用就是 `{success:false, error:"Port N is already in use"}`。
- 已经在跑时再次 `start` 是 no-op，回原有端口。
- **【一手已验证】** 上游 `electron/services/httpService.ts` 是同一套逻辑、同一个默认值 5031（`https://raw.githubusercontent.com/hicccc77/WeFlow/main/electron/services/httpService.ts`）。

**【一手已验证】** 另有一个**内部**握手服务器用的是**临时端口**，不构成冲突源：`i.listen(0, '127.0.0.1', ...)`，即 xkey 鉴权服务器（`main.js @字节 226690`，`xkey auth server failed to bind` 是它的报错）。它以 `WEFLOW_XKEY_AUTH_PORT/TOKEN/MODE/TS` 传给子进程。

## 1.5 WeFlow 的"多账号"到底是什么：**一个进程内切账号**，不是多实例

**【一手已验证】** 6.2.0 带一个账号管理页（`analysis/weflow620/asar-src/dist/assets/AccountManagementPage-DCRvavbX.js`，12796 字节）。把其中被 CP936 误解码的中文按 UTF-8 还原后，界面文案是：

| 还原后文案 | 位置（字节偏移） |
|---|---|
| 账号管理 / 账号概览 / 可用账号 / 账号列表 | 全文 |
| **当前使用** / **切换账号** / 正在切换 | @12085 附近 |
| 添加账号 / 本地数据缺失 / 数据不可用 | @12085 附近 |
| 删除配置 / 撤回删除 / 「删除配置不会影响微信原始数据。」 | @5028 附近 |
| 「还没有可管理的账号」「添加账号后即可在这里切换。」 | @12085 附近 |

**核心逻辑**（同一文件）：

```js
// @3907  W = 拆连接 + 清缓存 + 重置 store
W = useCallback(async () => {
  e && await window.electronAPI.chat.close(),
  window.localStorage.removeItem(v), b(), f()
}, [b,e,f])

// @4030  G = 把"目标账号"写进当前槽位（账号ID + 三个密钥）
G = useCallback(async (e,t) => {
  await l(e),                                                  // setMyWxid
  await c(t?.decryptKey||``),                                  // setDecryptKey
  await a(typeof t?.imageXorKey===`number`?t.imageXorKey:0),   // setImageXorKey
  await o(t?.imageAesKey||``)                                  // setImageAesKey
}, [])

// @4191  K = 切换账号 = 写槽位 → 拆连接；有"不能切到当前账号"的前置守卫
K = useCallback(async e => {
  ... if(!(t && n && t===n)) {
    let n = await p();                       // 取 wxidConfigs
    await G(e, Object.entries(n||{}).find(...)?.[1] || null),
    await W(),                               // ← 关键：关掉当前库连接并重置
    window.dispatchEvent(new CustomEvent(`wxid-changed`,{detail:{wxid:e}})), ...
  }
}, [G,W,j,U,L])

// @4674  q = 添加账号 → 打开"引导窗口"
q = useCallback(async () => { await window.electronAPI.window.openOnboardingWindow({mode:`add-account`}) ... })
```

**【一手已验证】** 该页对外的 API 触面只有三个（全文正则枚举）：`dbpath.scanWxids`、`chat.close`、`window.openOnboardingWindow`。

**【一手已验证】** 账号目录扫描逻辑在 `main.js @字节 225956`：

- 账号目录判定：目录名**含 `_`** 且**不等于 `all_users`**；
- `getDefaultPath()` 在 Windows 上是 `path.join(homedir(), 'Documents', 'xwechat_files')`（macOS 走容器路径）；
- 有 `dedupeAccountDirs` 去重、按 mtime 排序、以及 `parseGlobalConfig(root)` 给单个/匹配到的账号补昵称头像。

**【一手已验证】** 上游把这段抽成了独立模块 `electron/services/accountDirResolver.ts`，注释写明"所有服务都应通过本方法获取账号目录，而不要自行拼接 `join(dbPath, accountId)`"，匹配规则为：精确匹配 `entry == accountId` 或**后缀匹配** `entry.startsWith(accountId + '_')`，并要求目录里存在 `db_storage` 或 `FileStorage/Image`，排序优先级 = 有 `session.db` > 无、后缀匹配 > 精确匹配、mtime 新 > 旧。（`https://raw.githubusercontent.com/hicccc77/WeFlow/main/electron/services/accountDirResolver.ts`）

## 1.6 上游对"多开/多实例"的公开立场

**【一手已验证】** 上游 `docs/` 只有两个文件（`HTTP-API.md`、`third-party-components.md`），**没有任何**多开/多实例文档；README 里"多账号/多开/多实例"零出现；仓库 `has_discussions: false`（**没有** Discussions 可查）；**没有任何一条 issue 的主题是多实例**（搜索 `多实例` 12 条、`多账号` 24 条均为误命中；`multiple accounts` 0 条）。来源：`https://api.github.com/repos/hicccc77/WeFlow`、`https://api.github.com/repos/hicccc77/WeFlow/contents/docs?ref=main`。

**【一手已验证】** 唯一直接相关的两条 issue：

| issue | 标题 | 状态 | 关键内容 |
|---|---|---|---|
| **#51** | 检测到多个微信账号时无法在设置里切换 | **closed**（2026-01-31「修复了」） | 协作者 `xunchahaha`：「weflow我们主要想支持的是实时 **后面也许会砍掉应用内切换wxid**」；维护者另说「确实有双开的需求 我看还有人开十多个的🤦🏻‍♂️我想一下方案吧」 |
| **#1046** | 希望打开 WeFlow 时就选择微信号（有多个微信） | **closed / `not_planned`**，**0 条评论** | 想多微信切换，被判 not planned |

来源：<https://github.com/hicccc77/WeFlow/issues/51>、<https://github.com/hicccc77/WeFlow/issues/1046>。

**【一手已验证】** 仓库现状与许可（影响可用性，非技术能力）：仓库**公开、未归档、全量源码在**（`size` ≈ 26 MB、`pushed_at` 2026-09-28）；但 **Releases 为空**（`https://api.github.com/repos/hicccc77/WeFlow/releases` → `[]`）；License 是 **CC BY-NC-SA 4.0（非商用）**，不是 OSI 开源（`https://raw.githubusercontent.com/hicccc77/WeFlow/main/LICENSE`）。

**【仅有旁证】** DMCA 下架（约 2026-07-08，腾讯委托 MSK 律所）只见第三方报道与社区帖（蓝点网、V2EX 1225729）；**DMCA 通知原文本次未取到**。本机侧另有证据链见 `downloads/WeFlow-诊断与修复路线.md:67-74`。

## 1.7 本仓库现在怎么跑的（现状事实，不是建议）

**【一手已验证】** `scripts/isolated-session/` 里的脚本显示机器上**已经有两个并存的 WeFlow**，靠的是"不同 Windows 用户 + 不同安装目录 + 不同端口"：

| 项 | 值 | 来源 |
|---|---|---|
| 用户 `79388` 的 WeFlow | `%APPDATA%\weflow\WeFlow-config.json`，端口 **5031** | 本机配置文件实测 |
| 用户 `cwinprobe` 的 WeFlow | `C:\ProgramData\cwin-probe\WeFlow\WeFlow.exe`，端口 **5051** | `scripts/isolated-session/weflow-restart.ps1:28,30` |
| 该实例读的库 | Azzy 的库（隔离会话内） | `.agents/notes/implemented/process/2026-09-18-rdpwrap-isolated-session-deployment.md:20-22` |
| 脚本按 **SessionId** 过滤进程 | `Where-Object { $_.SessionId -eq $sessionId }` | `weflow-restart.ps1:41` |
| 会话号**不得硬编码**（实测从 4 变 3） | 改为按进程名/路径/端口定位 | 同上笔记 `:126` |

**注意一个已记录的坑**：`weflow-restart.ps1:59-63` 指出该脚本从 `.env` 读 `CYBERBOSS_WEFLOW_TOKEN`，因为"worker 不继承项目环境"。

---

# 2. 微信 Windows 4.x 是否原生支持多开/多账号？

## 2.1 官方能力边界：**不支持并发**，只支持"登录页切换账号"

**【一手已验证】** 腾讯官方帮助中心（Tencent 自建 Zendesk 实例 `tencent604`）：

> "WeChat supports simultaneous login on a phone and the WeChat website for Windows/iPad. However, **if you want to log in on another device, ensure you log out from the previous device.**"
> — <https://cs.help.wechat.com/hc/en-us/articles/11917231641103-I-received-a-prompt-saying-I-am-already-logged-in-to-another-device-but-I-didn-t>

> "3. Switching Accounts — **On the login page** of WeChat for Windows/Mac, select「Switch Account」to log in with a different account."
> "Note: Currently, **you cannot log in to Web WeChat and WeChat for Windows/Mac with the same account simultaneously.**"
> — <https://cs.help.wechat.com/hc/en-us/articles/11981054492687-How-to-Use-WeChat-for-Windows-or-Mac>

**【一手已验证】** 官方下载页（<https://pc.weixin.qq.com/> ＝ <https://windows.weixin.qq.com/>，本次实测当前 4.1.15 64 位）**没有**任何多开功能；官方更新日志 <https://weixin.qq.com/updates?platform=windows&version=4.1.15> 从 4.0.3(2025-03-31) 到 4.1.15(2026-09-15) **没有一条**多开功能。

**【仅有旁证】** 媒体转述腾讯客服原话（2025-11-07）：「微信目前支持**一部手机、一台电脑和平板**同时登录同一微信号…**请勿使用分身、多开软件或其他第三方插件**…**若需切换不同账号，可通过手机微信的切换登录功能实现。**」——<https://m.gmw.cn/2025-11/08/content_1304216506.htm>。**未在 `kf.qq.com` 找到同文原文**，故只算旁证。

**【无法验证】** 大陆官方帮助站（`kf.qq.com`）关于"一台电脑只能登录一个微信"的**明文条款**：该站产品页本次抓回空壳（JS 渲染），无正文。

## 2.2 官方是否文档化了多开机制？

**【一手已验证】/【无法验证】** 逐条：

| 候选机制 | 官方文档？ |
|---|---|
| 客户端内"多开开关/setting" | **腾讯官方未文档化**（官方下载页 + 全部 Windows 更新日志均无） |
| 登录页「切换账号」流程 | **【一手已验证】** 见 §2.1 两条 help 链接 |
| 每账号独立数据目录 | **腾讯官方未文档化**（见 §2.3） |
| 沙箱 / 独立 Windows 用户 / RDP 会话 | **腾讯官方未文档化** |
| 手机端「切换登录」 | **【仅有旁证】**（客服口述，gmw 转载） |

## 2.3 `xwechat_files` 布局：per-account 子目录存在，但**无官方文档**

**【仅有旁证】** 社区逆向给出的树（含微信账号目录 `db_storage`、`msg\attach`）：

```
C:\Users\<USER>\Documents\xwechat_files\
├── <wxid>_<number>\          # 微信账号目录
│   ├── db_storage\           # 加密数据库
│   └── msg\attach\ ...
```

来源：<https://raw.githubusercontent.com/ZedeX/weixin-decrypte-script/main/WEIXIN_DECRYPT_GUIDE.md>。升级实测（`F:\MISC\WeChat Files\wxid_xx\` → `F:\xwechat_files\wxid_xx\`，且两者非符号链接）：<https://gitcode.csdn.net/6aa0dfa21a35784c84209156.html>。

**【无法验证】** **腾讯官方对 `xwechat_files` 布局零文档。** 本次试过的检索：`site:weixin.qq.com xwechat_files`、`微信 Windows 版 文件管理 存储位置 xwechat_files 设置 官方`、`微信4.0 数据目录 迁移 官方`，以及官方帮助中心搜索 API `cs.help.wechat.com/api/v2/help_center/articles/search.json?query=folder` 与 `?query=storage location`（均无相关条目）。

> 交叉印证：WeFlow 自己在 Windows 上把数据根默认当作 `%USERPROFILE%\Documents\xwechat_files`（§1.5），这与上表一致——但这是 WeFlow 的默认值，不是腾讯的文档。

## 2.4 第三方"微信多开"工具靠什么

**【仅有旁证】**（除非另注，全部来自第三方可审源码/社区逆向，腾讯未文档化）：

1. **干掉命名互斥体（Mutant）** —— 有可审源码，机制最清楚。
   `anyiblog/WeixinUnlockMutex` 源码 `WeChatPC/WeChatPC.cpp`：枚举全系统句柄 → 定位 `Weixin.exe` 持有的 **`XWeChat_App_Instance_Identity_Mutex_Name`**（type `Mutant`）→ `DuplicateHandle(..., DUPLICATE_CLOSE_SOURCE)` 关闭 → 再 `CreateProcess` 起新 `Weixin.exe`；安装路径读 `HKCU\Software\Tencent\Weixin\InstallPath`；需 `SeDebugPrivilege`。
   <https://github.com/anyiblog/WeixinUnlockMutex>、<https://raw.githubusercontent.com/anyiblog/WeixinUnlockMutex/master/ReadMe.md>（ReadMe 自述"2个句柄关闭后，即可继续启动微信"；并提到改名后"互斥锁的名称也有变化"）
2. **复制/改名安装目录为"共存版"** —— `zetaloop/BetterWX` 的 `coexist.py`：创建编号 0~9 的共存版，"**隔离其互斥锁、窗口名、设置、登录端口**"；其 `legacy/unmutex.py`（仅移互斥锁检测）已**弃用**，README 明确"不适用于登录多个账号，配置冲突会导致闪退"。
   <https://github.com/zetaloop/BetterWX>、<https://raw.githubusercontent.com/zetaloop/BetterWX/main/README.md>
3. **只跑第二份 exe / 竞态触发** —— 轩辕之风《微信PC端多开的秘密》（腾讯云开发者社区**自媒体同步，非官方文档**）：批处理 `start WeChat.exe` 两次即可；伪代码 `if (CreateMutex()==SUCCESS) 启动 else { if (FindWindow()==SUCCESS) 置顶 else 启动 }`，靠"两个进程几乎同时启动、窗口还没创建出来"走进第二个分支。
   <https://cloud.tencent.cn/developer/article/1667758>
4. **复制/重定向数据目录（`WeChat Files` / `xwechat_files`）** —— 见 2（coexist 与原版**共享**消息记录、隔离设置）与 §2.3 的新旧目录并存实测。**无腾讯官方支持文档。**
5. **沙箱 / 独立 Windows 用户 / Sandboxie** —— **【无法验证】**：搜到第三方教程标题（如 <https://m.php.cn/faq/1875278.html>），但该页 fetch 返回 **HTTP 200 且正文为空**，无法引述机制。未找到可核验的技术写实。
6. **`CreateProcessAsUser` / token 复制 / job object** —— **【无法验证】**。注意第 1 条用的是**句柄复制 + CreateProcess**，**不是** token 复制；本次没有找到任何针对微信的 token 复制写实。
7. **"多开启动器" = 再跑一份 exe** —— 见 3。

## 2.5 客户端如何拒绝二次运行

**【仅有旁证】**（腾讯未文档化）：

- **4.x**：进程名 `Weixin.exe`，全局命名互斥体 **`XWeChat_App_Instance_Identity_Mutex_Name`**（type `Mutant`），安装路径注册表 `HKCU\Software\Tencent\Weixin\InstallPath`。来源同上 `WeixinUnlockMutex/blob/master/WeChatPC/WeChatPC.cpp`。
- **3.x（完整逆向）**：互斥体 `_WeChat_App_Instance_Identity_Mutex_Name`；`CreateMutex` 后 `GetLastError` 返回 `0x000000b7`（已存在）；调用来自 `WeChatWin.dll` 偏移 `0x8e271b`；随后依次 `FindWindow` 检查窗口类 **`WeChatMainWndForPC`** 与 **`WeChatLoginWndForPC`**，命中则 `BringWindowToTop` 置顶后自身退出。来源同上轩辕之风。

**【一手已验证】**（本仓库侧，与上面机制一致而与版本无关的一点）：`scripts/isolated-session/wechat-restart.ps1:38-42` 用 `Get-Process Weixin | Where SessionId -eq $isolatedSessionId` 过滤——**说明 `Get-Process Weixin` 会返回多个会话里的 Weixin**，即本机同时存在多个微信客户端进程（分属不同 Windows 会话/用户）。同文件 `:23` 给出 exe 路径 `C:\Program Files\Tencent\Weixin\Weixin.exe`，`:25` 给出登录窗口类 `mmui::LoginWindow`，`:26-29` 说明会点"进入微信"（记住会话的恢复按钮）。

## 2.6 官方是允许还是禁止？

**【一手已验证】** **明确禁止，且把"微信多开"直接列为外挂类违规**，处罚可到永久封号。

《微信个人账号使用规范》（2025-03-28 生效）——<https://webgrab.wechat.com/cgi-bin/readtemplate?&t=page/agreement/personal_account&lang=zh_CN&head=true>：

> **1.2.8 常见的违规行为包括但不限于**：…**使用微信多开插件、外挂、软件或系统**；…
> 1.2.6 通过非腾讯开发、授权的第三方软件、插件、外挂、系统，登录或使用腾讯软件及服务…
> 2.3 …不得采取各种技术手段恶意绕开或者对抗平台规则。
> 五、处理规则：…限制或禁止使用部分或全部功能**直至永久封号、回收账号**…

微信安全中心《针对在微信使用"外挂"行为的打击公告》(2024-03-26)：原文 <https://mp.weixin.qq.com/s?__biz=MzA5MzEzNDg3MQ==&mid=2652782898&idx=1&sn=e50babc0e8a361940cfb05117fb532db> —— ⚠️ **本次 fetch 被微信"环境异常"验证码拦截，未读到原文**；内容经光明网转载（注明"转自微信安全中心"）核验：「● **微信多开：在一台设备上使用多个微信号。**」「**不要使用具有多开**…功能的"李鬼"微信」「**阶梯式处理**；对于多次违规者，将加重处罚」——<https://m.gmw.cn/2024-03/28/content_1303697554.htm>（**仅有旁证**）。

**【一手已验证】** 官方帮助（国际版）列出的封号原因包含「使用非官方途径下载 WeChat 应用程式」与「其他非官方插件来操作 WeChat」：<https://cs.help.wechat.com/hc/zh-cn/articles/11916802064143>。

**【一手已验证】** 腾讯的实际执法力度（**但注意归因**）：2026-01-08 腾讯向 GitHub 递交 DMCA，一次性下架 **4,195** 个仓库，逐条引用 Weixin 服务协议 §8.2.1.2/4/5/7 与 WeChat AUP 7.2(p)(q)：<https://raw.githubusercontent.com/github/dmca/master/2026/01/2026-01-08-tencent.md>（生效旁证：`api.github.com/repos/0xlane/wechat-dump-rs/readme` → **HTTP 451** `{"reason":"dmca"}`）。
> ⚠️ **该 DMCA 针对的是聊天记录解密，不是多开工具**——不能当作"腾讯已专门打击多开"的证据。

---

# 3. iLink 官方 bot 通道的租户模型

## 3.1 先纠正一个前提：`wechatbot.dev` **不是腾讯的**

**【一手已验证】**（在"该站点自己没有官方身份"这个意义上）`wechatbot.dev` 是**第三方 SDK 站点**，证据：

1. 每页外链的 GitHub 都是 `https://github.com/corespeed-io/wechatbot`（个人/组织仓库，非腾讯组织）；
2. 该仓库 README 自述「**网站已移至独立仓库**：jiweiyuan/wechatbot-landing」——文档站是个人仓库；
3. npm 包 `@wechatbot/wechatbot` 发布者是 `~jiwei-corespeed`（<https://www.npmjs.com/~jiwei-corespeed>）；
4. 站点自述是 SDK 厂商口吻（「灵感来自 openclaw-weixin」「遵循 Telegraf…Discord.js…python-telegram-bot 的设计模式」）；
5. **无 about 页**（`/zh/about` → **HTTP 404**）、**无页脚、无 ICP 备案号、无条款、无联系方式**；
6. **与任何 `tencent.com` / `qq.com` / `weixin.qq.com` 页面无互链**；唯一腾讯相邻外链是它引用 `github.com/Tencent/openclaw-weixin` 作为"灵感来源"，单向。

> 本次成功 fetch：`/zh/protocol`(200)、`/protocol`(302→同内容)、`/en/protocol`(200)、`/`(200)、`/zh`(200)、`/en/nodejs`(200)、`/zh/about`(404)。
> 因此下文把 `wechatbot.dev` 一律标 **【仅有旁证】**。

**【一手已验证】** 真正的一手来源有两个：

| 代号 | 来源 | 性质 |
|---|---|---|
| **T-A** | <https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md>（另有 `_zh_CN` 版） | **腾讯 GitHub 组织**下，npm `@tencent-weixin/openclaw-weixin`，MIT。最完整的协议描述。**但它自我限定**：「本文依据当前仓库的**客户端代码**编写」/「客户端类型和行为**不能代表完整的服务端契约**」 |
| **T-B** | <https://developers.weixin.qq.com/doc/aispeech/knowledge/openapi/Clawbotrelated.html> | 微信开放文档，页脚「Copyright © 2012-2026 Tencent. All Rights Reserved.」。**很薄，只有扫码登录相关** |

**【一手已验证】** T-A 同时一手确认了主机与 CDN：默认 API 地址 `https://ilinkai.weixin.qq.com`（`weixin.qq.com` 子域 ⇒ 腾讯运营），CDN `https://novac2c.cdn.weixin.qq.com/c2c`。本仓库脚本用的是同一个 host：`scripts/weixin-ilink-probe.mjs:19-20`。

> **配额陷阱（务必别引用错）**：T-B 的兄弟页 <https://developers.weixin.qq.com/doc/aispeech/knowledge/openapi/throttling_quota.html> **确实**规定了每日限流（`quotas[interface_name].limit`，默认 `1000`），但它的接口清单是 `chat/completions`、`doc/reader`、`embeddings`、`rerank`、`knowledge-chat`、`agent-chat`、`knowledge-search`，服务在 `https://weknora.weixin.qq.com` —— **那是另一个产品（WeKnoraGateway），不是 ilinkai 的 bot 接口**。

## 3.2 一个 bot 能否服务多个用户？

**【一手已验证】按字段作用域可断言"能"，但没有任何一句文档直说。**

- T-A `getUpdates` 响应里 `msgs` 是**数组**（`WeixinMessage[]`），每个元素各自携带 `from_user_id` 与 `context_token`；
- T-A `getConfig` 请求带 `ilink_user_id`（**按用户参数化**）；
- T-A `getUploadUrl` 请求带 `to_user_id`（**按用户参数化**）；
- T-A：`context_token` 的字段说明是 "Conversation context for replies"。

**【一手已验证】** 会话身份用的是 `context_token`；T-A 里还有一个 `session_id` 字段，但**没有文档说明它怎么生成、由谁生成** → 「文档未规定」。

**【无法验证】** **`openid` 在 T-A / T-B / wechatbot.dev 里都不存在。** 文档里的用户标识是 `ilink_user_id`（T-B：「用户标识符」；T-A 扫码响应 `"ilink_user_id": "<scanning user id>"`）。旁证里出现过 `...@im.wechat`（用户）与 `...@im.bot`（bot）两种形态。

**【仅有旁证】** `wechatbot.dev` 的 `context_token` 缓存规则是**按用户**：「按 `(userId)` 缓存 —— 每个用户保留最新的 token」，英文版多一句「Don't forge or reuse across users」。**但它自己的仓库 `corespeed-io/wechatbot/docs/protocol.md` 写的是按 `(accountId, userId)` 对**——站点与自家仓库**不一致**，属于未收敛点。

**【无法验证】** **`context_token` 的有效期（TTL）三份文档都没写。** 唯一相关的失效描述是 `wechatbot.dev`（旁证）：「会话过期（`-14`）或重新登录时清除」。**不要推断 TTL。**（只有 `typing_ticket` 有旁证的约 24 小时。）

### 3.2.1 本仓库实测到的证据（与上面一致，且更细）

**【一手已验证】** 仓库的落盘结构本身就是"**按账号分文件、账号内按用户分键**"：

```js
// src/adapters/channel/weixin/context-token-store.js:9-12
function resolveContextTokenPath(config, accountId) {
  ensureAccountsDir(config);
  return path.join(config.accountsDir, `${normalizeAccountId(accountId)}.context-tokens.json`);
}
// :25-29  文件内容 = { [userId]: token }
// :51     persistContextToken(config, accountId, userId, token)
```

调用侧一律是"先按账号取整张表，再按用户取那一个 token"：

```js
// src/services/reminder-service.js:55-56
const contextTokens = loadPersistedContextTokens(this.config, account.accountId);
const contextToken = String(contextTokens[senderId] || "").trim();
```

同样模式见 `src/services/sticker-service.js:229-230`、`src/services/channel-file-service.js:28-29`、`src/core/default-targets.js:17`。

**【一手已验证】** 探针脚本里 `TO_USER` 是**单个常量**，token 从 `state.contextTokens.users[<user>].token` 取：

```js
// scripts/weixin-ilink-probe.mjs:21
const TO_USER = 'o9cq801fW13sRZ4HDX4FqKb3lHDs@im.wechat';
// :189-190
contextToken = state?.contextTokens?.users?.[TO_USER]?.token ?? '';
```

**【一手已验证】** `getupdates` 的三条性质（本仓库 2026-09-30 真机实测，`.agents/notes/implemented/architecture/2026-09-30-ilink-bot-api-observed-contract.md:42-44`）：

1. 是**真长轮询**（约挂起 19.5 秒）；
2. 传**空 `get_updates_buf` 不回放历史**——监听必须在消息到达前就在跑，错过即永久丢失；
3. **并发轮询同一个 bot 会互相干扰**（游标是服务端同步状态；实测监听期间并发 `sendmessage` 会改变其返回码）。

> 第 3 条与**旁证**里 SDK 的工程建议一致（「**One live instance per account** — only one poller per account across your whole fleet, or message cursors overwrite each other…use a Postgres advisory lock or a lease table to elect a single owner per account」，`wechatbot.dev/en/nodejs`）——但**服务端是否强制、如何强制，文档未规定**。

## 3.3 一个微信号/一台机器能否注册多个 bot？

**【一手已验证】** **可以，有官方来源。**

- T-C（`https://github.com/Tencent/openclaw-weixin` README）Highlights 明列「**Multiple Weixin accounts on one OpenClaw Gateway**」，Configuration → Multiple accounts：「Run the login command again for each account: `openclaw channels login --channel openclaw-weixin`」；隔离建议 `openclaw config set session.dmScope per-account-channel-peer`。
- T-A：`local_token_list`「客户端最多发送本地保存的最近 **10** 个 Bot token」。
  ⚠️ 这是**客户端本地列表长度**（用于让服务端回答 `binded_redirect`，避免重复发会话），**不是注册配额**。

**【一手已验证】** bot 的身份与凭据（T-A + T-B）：

| 字段 | 含义 |
|---|---|
| `ilink_bot_id` | Bot 标识符（T-A 扫码响应 `"ilink_bot_id": "<bot account id>"`） |
| `ilink_user_id` | **扫码的那个用户**的标识符 |
| `bot_token` | Bearer token，后续调用用 |

鉴权头：`AuthorizationType: ilink_bot_token`、`Authorization: Bearer <bot_token>`、`iLink-App-Id: bot`、`iLink-App-ClientVersion`、可选 `SKRouteTag`、`X-WECHAT-UIN`；扫码请求带 query `bot_type=3`。

**【无法验证】** **`appid` 在这个产品里不存在**（T-A/T-B 都没有）；`appid` 只出现在 T-B 那个**无关的** WeKnora 网关配额接口里，别混用。

**T-A 明确警告**：`bot_agent` 「**not** used for authentication or routing」/「仅用于日志和监控归因，不参与鉴权或路由」——**别把它当凭据**。（本仓库探针把它当 `base_info.bot_agent` 发：`scripts/weixin-ilink-probe.mjs:48`，行为正确。）

**【无法验证】** **没有注册控制台。** 三份文档里都没有控制台 URL；唯一文档化的纳管流程是**扫码**：`POST /ilink/bot/get_bot_qrcode?bot_type=3` → `GET /ilink/bot/get_qrcode_status` → `confirmed`（T-A 状态机另有 `need_verifycode` / `verify_code_blocked` / `scaned_but_redirect`）。T-B 只暴露 agent 侧包装：`POST /api/v1/wechat/qrcode`、`POST /api/v1/wechat/qrcode/status`、`POST /api/v1/wechat/channel_reset`。

**【仅有旁证】** 一个腾讯云社区提问（**非官方文档**、0 回答）提到微信内页面 微信 → 我 → 设置 → 插件 → 微信 ClawBot → 详情 有「我的 ClawBot」，以及报错「**暂不支持连接多个 OpenClaw。**」——<https://cloud.tencent.cn/developer/ask/2213133>。它**暗示**存在服务端绑定上限，但**不是文档**。

### 3.3.1 本仓库侧的租户模型（**关键**：repo 已经是"多账号落盘 + 单账号激活"）

**【一手已验证】** `accountId` 就是 `ilink_bot_id`：

```js
// src/adapters/channel/weixin/login.js:135
accountId: statusResponse.ilink_bot_id,
```

**【一手已验证】** 一个 bot 一个文件，含一个**单数** `userId`：

```js
// src/adapters/channel/weixin/account-store.js:43-50
const next = { accountId, rawAccountId, token, baseUrl, userId, savedAt };
// :17-19  路径 = ${accountsDir}/${accountId}.json
```

**【一手已验证】** 多个 bot 可以**同时存在于磁盘**，但运行时**必须显式选一个**，否则拒绝启动：

```js
// src/adapters/channel/weixin/account-store.js:105-112
const accounts = listWeixinAccounts(config);
if (!accounts.length) throw new Error("No saved WeChat account was found. Run `npm run login` first.");
if (accounts.length > 1) {
  const accountIds = accounts.map((account) => account.accountId).join(", ");
  throw new Error(`Multiple WeChat accounts were detected. Set CYBERBOSS_ACCOUNT_ID. Available values: ${accountIds}`);
}
```

**【一手已验证】** 选择来源是环境变量，且 `app` 里只保留**一个** active：

```js
// src/core/config.js:34,40
accountId: readTextEnv("CYBERBOSS_ACCOUNT_ID"),
accountsDir: path.join(stateDir, "accounts"),
// src/core/app.js:280
this.activeAccountId = account.accountId;
```

**【一手已验证】** **一个微信号（userId）只允许一个 bot**：登录时会主动删掉"同一 userId 的其它 bot"及其 context token：

```js
// src/adapters/channel/weixin/login.js:66-81
function cleanupStaleAccountsForUserId(config, activeAccount) {
  const activeUserId = ...activeAccount?.userId...;
  if (!activeUserId) return [];
  const staleAccounts = listWeixinAccounts(config).filter((account) => (
    account.accountId !== activeAccount.accountId
    && String(account.userId || "").trim() === activeUserId
  ));
  for (const staleAccount of staleAccounts) {
    deleteWeixinAccount(config, staleAccount.accountId);
    clearPersistedContextTokens(config, staleAccount.accountId);
    console.log(`[cyberboss] removed stale account ${staleAccount.accountId} for userId ${activeUserId}`);
  }
  return staleAccounts;
}
```

**【一手已验证】** 还有一份 per-account 的游标文件：`src/adapters/channel/weixin/sync-buffer-store.js:9-11`（`${syncBufferDir}/${accountId}.txt`）。

## 3.4 有没有 per-bot 速率限制 / 并发约束？

**【无法验证】＝ 文档未规定。**

- `wechatbot.dev/zh/protocol`（旁证）：**零**条速率/配额陈述。全页仅有的数字是长轮询「服务器挂起连接约 35 秒」与 `typing_ticket`「有效期约 24 小时」。
- T-A：**零**条速率限制。`"longpolling_timeout_ms": 35000` 是**服务端建议的客户端超时**，不是限流。
- T-B：clawbot 相关端点**零**限制。
- **并发长轮询上限**：T-A/T-B **文档未规定**。只有旁证（SDK 工程建议，见 §3.2.1）。

**两个必须避开的陷阱**（都在 §3.1 与这里提过，此处汇总）：

1. T-B 的 `throttling_quota` 页（每日 1000 次等）属于 **WeKnoraGateway**（`weknora.weixin.qq.com`），**不是** `ilinkai.weixin.qq.com` 的 bot 接口；
2. `wechatbot.dev/en/nodejs` 里的 `rateLimitMiddleware({ maxMessages: 10, windowMs: 60_000 })` 是**客户端 SDK 示例中间件**，不是服务端配额。

## 3.5 文档化的端点与 `context_token` 要求

**【一手已验证】**（T-A 原文表，逐条）：

| 操作 | Method + path | 请求关键字段 | 需要 `context_token`？ |
|---|---|---|---|
| `getUpdates` | `POST /ilink/bot/getupdates` | `{ get_updates_buf, base_info }` → `{ ret, msgs[], get_updates_buf, longpolling_timeout_ms }` | **请求里没有**；token 在**每条 `msgs[]` 元素里返回** |
| `sendMessage` | `POST /ilink/bot/sendmessage` | `msg{ from_user_id, to_user_id, client_id, message_type, message_state, context_token, item_list[] }` | **必需** |
| `getConfig` | `POST /ilink/bot/getconfig` | `{ ilink_user_id, context_token?, base_info }` → `{ ret, typing_ticket }` | **可选** |
| `sendTyping` | `POST /ilink/bot/sendtyping` | `{ ilink_user_id, typing_ticket, status, base_info }`（1=typing, 2=cancel） | 不需要 |
| `getUploadUrl` | `POST /ilink/bot/getuploadurl` | `{ filekey, media_type, to_user_id, rawsize, rawfilemd5, filesize, no_need_thumb, aeskey, base_info }` → `{ upload_param, thumb_upload_param, upload_full_url? }` | **不需要**（按 `to_user_id`） |
| `notifyStart` / `notifyStop` | `POST /ilink/bot/msg/notifystart` `.../notifystop` | `{ base_info }` | 不需要 |
| 登录 | `POST /ilink/bot/get_bot_qrcode?bot_type=3`、`GET /ilink/bot/get_qrcode_status?qrcode=…[&verify_code=…]` | — | — |
| CDN | `POST <cdn>/upload`、`GET <cdn>/download` | — | — |

**【一手已验证】** 字段名逐一确认：`get_updates_buf` ✅（`sync_buf` 在 TS 类型里保留但**已废弃，别发**）、`upload_full_url` ✅（「客户端优先使用 `upload_full_url`」，回退用 `upload_param` + `filekey` 拼）、`item_list` ✅、`text_item` ✅、`ret`/`errcode`/`errmsg` ✅、`typing_ticket` ✅、`status` ✅、`media_type`（1 图/2 视频/3 文件/4 语音）✅、`x-encrypted-param` 响应头 ✅。
`MessageItem.type`：1 `text_item`、2 `image_item`、3 `voice_item`、4 `file_item`、5 `video_item`、11 `tool_call_start_item`、12 `tool_call_result_item`。`message_type`：1 用户 / 2 bot。`message_state`：0 new / 1 generating / 2 finished。

**【一手已验证】** **`notifyStart` / `notifyStop` 在 `wechatbot.dev/zh/protocol` 的端点表里完全不存在**（它列 9 个端点，无 notifystart），且它省略了 `/ilink/bot/` 前缀。**T-A 在这里更完整。**

**【一手已验证】** 本仓库探针与之一致：`ilink/bot/getuploadurl`（`scripts/weixin-ilink-probe.mjs:132`）、`ilink/bot/sendmessage`（:158）、`ilink/bot/msg/notifystart`（:194）、`ilink/bot/getupdates`（:208），请求头 `AuthorizationType: ilink_bot_token` / `Authorization: Bearer`（:41-42）。

## 3.6 错误码

**【一手已验证】** T-A 自己承认文档不完整：

> 「响应类型中包含 `ret`、`errcode`、`errmsg` 等字段，但**并非每个接口都包含这些字段**。使用 `ret` 的响应以 `ret: 0` 表示成功。」
> 「客户端类型和行为不能代表完整的服务端契约。」

**【一手已验证】** **T-A 只文档化了 `-14` 一个码**：`getUpdates` 行——「monitor 检查非零 `ret` 或 `errcode`。任一字段为 `-14` 时触发**一小时的账号会话暂停**；其他失败按照 monitor 的重试和退避逻辑处理。」

**【无法验证】** **`ret: -2` 在一手来源里没有。** 它只来自第三方：

**【仅有旁证】** `wechatbot.dev/zh/protocol` 的「已知错误码」表：

| 错误码 | 含义 | SDK 处理 |
|---|---|---|
| `ret: 0` | 成功 | — |
| `errcode: -14` | 会话过期 | 清除状态 → 重新登录 |
| `ret: -2` | 参数错误 | 检查请求体 |
| `HTTP 4xx` | 请求错误 / 认证失败 | 检查 token |
| `HTTP 5xx` | 服务端错误 | 指数退避重试 |

⚠️ **该站自相矛盾**：正文消息循环写「`ret: -14` = 会话过期」，它自己的表格写 `errcode: -14`；英文版同样前后不一。

**【一手已验证】**（本仓库真机实测，与文档**不一致**，`2026-09-30-ilink-bot-api-observed-contract.md:20-28`）：

| 实测响应 | 实测含义 |
|---|---|
| `ret: 0` | 成功 |
| `ret: -2, errmsg: "prepare failed"` | **缺少/无效 `context_token`**（请求体合法，服务端读懂了才拒绝） |
| `errcode: -14, errmsg: "session timeout"` | **请求体畸形**（`item_list` 缺失 / `text_item.text` 为空 / item 缺字段）。同一时刻合法请求体返回 `ret: -2`；`notifystart` 返回 `ret: 0` 证明**会话本身健康** |

→ **不能用 `-14` 判断"需要重新登录"**；校验顺序是"先结构后 token"。

**【无法验证】** **没有官方错误码字典**（旁证 `epiral` 亦直言「腾讯目前没有公开完整错误码字典」）。

---

# 4. What this means for multi-tenant — 硬约束清单

> 本节只做**翻译**：把上面已定级的事实换成"多租户接入时哪些是硬的"。**不含方案、不含取舍建议。**

## 4.1 WeFlow 侧

| # | 硬约束 | 依据 | 硬度 |
|---|---|---|---|
| W1 | **同一"应用标识"下不能跑第二个 WeFlow 进程**：拿不到单实例锁就 `app.quit()`，第二个实例只会把已有窗口置顶 | §1.1 `main.js @2669222` | **硬**（代码级，无开关、无配置） |
| W2 | 绕开 W1 的必要条件是把实例放到**不同的 Windows 用户**下（不同 `%APPDATA%`）。本机现役方案正是如此（`79388`/5031 与 `cwinprobe`/5051 并存） | §1.2 Electron 官方注解 + 本仓库现役部署 | **硬**（有现役实证）。⚠️ "换 userData 目录即换锁"仅【仅有旁证】，未读 `ProcessSingleton` 源码 |
| W3 | **HTTP 端口是全局单值且独占**：默认 5031，`EADDRINUSE` 时**明确失败、不递增**。同一配置前提下第二个实例必然撞 5031 | §1.4 `main.js @1723626`、上游 `httpService.ts` | **硬** |
| W4 | **配置是"每个 Windows 用户一份全局文件"**，账号维度**只覆盖密钥**。`myWxid`/`dbPath`/`decryptKey`/`httpApiPort`/`httpApiToken` 都是**单数槽位** | §1.3 `%APPDATA%\weflow\WeFlow-config.json` 实测 + `main.js @2643012` | **硬** |
| W5 | **同一用户下"换账号"= 服务中断式切换**：切换会 `chat.close()` 拆掉当前库连接并重置 store（`onboardingDone` 也可能被重置）。**不是**并发 | §1.5 `AccountManagementPage @3907/4030/4191` | **硬** |
| W6 | **数据目录按账号互斥地"被选中"**：`dbPath` 指向单个账号目录；账号目录靠"名字含 `_`、非 `all_users`、且必须有 `db_storage` 或 `FileStorage/Image`"来识别 | §1.5 `main.js @225956`、上游 `accountDirResolver.ts` | **硬**（识别规则是硬编码的） |
| W7 | WeFlow **自己不提供** per-instance 配置目录能力：`WEFLOW_CONFIG_CWD`/`WEFLOW_USER_DATA_PATH` 对配置存储**只在 `WEFLOW_WORKER==='1'` 时生效**；6.2.0 里**没有** `app.setPath('userData')` | §1.3.3 `config-B74rkuX_.js @191223`、`main.js @2618924` | **硬** |
| W8 | 媒体/能力上限与账号无关：视频**只能导出本地已落地的文件**（本账号磁盘 0 个视频 ⇒ API 取不出）；HTTP **不支持 Range** | `downloads/WeFlow-媒体能力验证报告.md:80-145` | **硬**（能力边界） |
| W9 | 上游**没有任何多实例支持承诺**，且"启动时选账号"的诉求被判 `not_planned`；许可为 **CC BY-NC-SA 4.0（非商用）** | §1.6 issue #51 / #1046 / LICENSE | **硬**（授权与路线风险） |
| W10 | WeFlow 6.2.0 本机**当前处于失效状态**（原生组件 `-101`），且官方 Releases 为空、分发只剩 Telegram 频道 | `downloads/WeFlow-诊断与修复路线.md:5-19,71-87` | **硬**（现状，非能力） |

## 4.2 微信 Windows 客户端侧

| # | 硬约束 | 依据 | 硬度 |
|---|---|---|---|
| C1 | 官方**不支持**同机同账号并发；跨设备只允许"手机 + 一个桌面端"，换设备必须先在旧设备退出 | §2.1 help.wechat.com 两条 | **硬**（官方文本） |
| C2 | 官方唯一文档化的"换账号"是**登录页切换**（需先退出当前账号），不是并行 | §2.1 | **硬** |
| C3 | **一个 Windows 会话/桌面只能有一个可交互的微信主窗口**，UI 自动化只能驱动**它所在会话**的那个窗口 | `scripts/isolated-session/wechat-restart.ps1:1-11`、`.agents/notes/implemented/architecture/2026-09-18-desktop-input-dispatch-center.md:7` | **硬**（本仓库实测，且是 UIA 桥的物理边界） |
| C4 | 客户端拒绝二次运行靠**命名互斥体**（4.x：`XWeChat_App_Instance_Identity_Mutex_Name`）+ 窗口查找；跨 Windows 用户/会话不受影响 | §2.5（旁证）+ 本机多会话实证 | **工具机制为旁证；多会话并存有本机实证** |
| C5 | **"多开"被官方明列为外挂类违规**，处罚阶梯可到**永久封号、回收账号** | §2.6《微信个人账号使用规范》1.2.8 + 打击公告 | **硬**（合规风险，非技术） |
| C6 | `xwechat_files` 的 per-account 布局**无任何腾讯官方文档**，全部依赖社区逆向 | §2.3 | **硬**（不可依赖官方保证；上游改版即可能失效） |
| C7 | 沙箱/独立用户与 `CreateProcessAsUser`/token 复制两条机制**本次无法核验** | §2.4 第 5、6 条 | **未知** |

## 4.3 iLink bot 侧

| # | 硬约束 | 依据 | 硬度 |
|---|---|---|---|
| I1 | **`context_token` 与"会话"绑定，且 `sendmessage` 强制要求**；它在**入站 `getupdates` 消息里下发**，不是独立端点换来的 | §3.5 T-A | **硬** |
| I2 | **repo 已有的落盘模型是 `accountId → userId → token`**：一个账号一个 token 文件、文件内按用户分键 | §3.2.1 `context-token-store.js:9-12,51` | **硬**（现役代码） |
| I3 | **多个 bot 可以同时落盘，但运行时只激活一个**：`>1` 且未设 `CYBERBOSS_ACCOUNT_ID` 时**抛错拒绝启动** | §3.3.1 `account-store.js:105-112`、`core/config.js:34`、`core/app.js:280` | **硬**（现役代码） |
| I4 | **一个微信号（`userId`）只允许一个 bot**：登录时**主动删除**同 userId 的其它 bot 及其 token 文件 | §3.3.1 `login.js:66-81` | **硬**（现役代码） |
| I5 | **同一 bot 不能并发轮询**：游标是服务端同步状态，并发会互相干扰（实测监听期间并发 `sendmessage` 会改变返回码） | §3.2.1 实测笔记 `:44` | **硬**（真机实测） |
| I6 | **错过即丢**：空 `get_updates_buf` 不回放历史，监听必须**先于**消息到达 | §3.2.1 实测笔记 `:43` | **硬** |
| I7 | **`context_token` 无文档化 TTL**；`-14` 的语义在一手文档与第三方文档之间**不一致**，本仓库实测另有第三种解释（请求体畸形） | §3.2、§3.6 | **硬**（不确定性本身是约束：不能假设 token 长效，也不能用 `-14` 判断登录态） |
| I8 | **无注册控制台**，纳管只能扫码；`bot` 与 `userId` 的绑定以 `ilink_bot_id` + `bot_token` 表达，**没有 `appid`** | §3.3 | **硬** |
| I9 | **速率限制/配额/并发上限：文档未规定**（不是"宽松"，是"不可知"）。别引用 WeKnora 的 `throttling_quota`，也别引用 SDK 的 `rateLimitMiddleware` | §3.4 | **未知** |
| I10 | 一手机器上跑多个 bot 是**官方支持**的（"Multiple Weixin accounts on one OpenClaw Gateway"），`local_token_list` ≤ 10 只是客户端列表长度 | §3.3 T-C + T-A | **硬**（这是本清单里少见的"官方明确支持"项） |

## 4.4 跨通道的交叉约束

| # | 约束 | 依据 |
|---|---|---|
| X1 | **"一个租户"的粒度在两条通道里不一样**：WeFlow/微信通道的隔离单位是 **Windows 用户+会话+安装目录+端口**；iLink 通道的隔离单位是 **bot（`ilink_bot_id`）+ 落盘账号目录**，且强制"一个微信号一个 bot" | §1.2、§1.7 vs §3.3.1 I3/I4 |
| X2 | **UIA 写侧是全局单点**：桥只能驱动它所在会话的**唯一**前台窗口，因此"每租户一个可写通道"在物理上要求**每租户一个会话** | `wechat-restart.ps1:1-11`、`bridge-restart.ps1:3-6`、`.agents/notes/proposed/architecture/2026-09-18-desktop-input-dispatch-center.md:7` |
| X3 | **端口是三条通道共用的稀缺资源**：WeFlow 5031/5051（读）、UIA 桥 8776（写）都是**独占监听 + 固定端口**，且 `weflow-anchor-rebuild.ps1:80` 与 `rdp-keepalive.py:24` 都把端口写死用于健康判据 | §1.4、`bridge-restart.ps1:23`、`weflow-restart.ps1:30` |
| X4 | **跨 Windows 用户的文件 ACL 是真实故障源**，不是理论风险：bot（`79388`）读不到 `cwinprobe` 导出的媒体（`fs.statSync` 被拒 → 事件空等 300s → 死信），出站图片也会 `WinError 5` | `.agents/notes/implemented/bug-fix/2026-09-30-cross-user-media-paths.md:12-18`、`bridge-restart.ps1:53-60` |
| X5 | **跨会话读不到命令行**：session 1 的非管理员进程读不到 session 4 进程的 `CommandLine`/`ExecutablePath`，导致"按命令行认身份"的判据永久失效，只能退回**端点归属**判据 | `.agents/notes/implemented/process/2026-09-18-rdpwrap-isolated-session-deployment.md:38-39` |
| X6 | **隔离会话依赖一个活着的 RDP 客户端**：客户端一断/一最小化，会话就失去输入桌面（`GetForegroundWindow()=0`），写侧静默失效 | 同上 `:30`、`:110` |

---

# 5. 查不到 / 无法验证的点（不要当成"不存在"）

## 5.1 上游 WeFlow 源码层

| # | 未验证项 | 为什么 / 试过什么 |
|---|---|---|
| U1 | 上游 `main.ts` 里**是否有** `requestSingleInstanceLock()` —— **本次未能验证上游** | `electron/main.ts` 共 208,823 字节，只取到**前 73,641 字节（约 35%）**。在这 35% 内 `requestSingleInstanceLock`/`second-instance`/`makeSingleInstance`/`app.whenReady(` **0 命中**——但 `whenReady` 必然存在，说明命中区落在**取不到的后 65%**。试过并失败的通道：`raw.githubusercontent.com`（截断）、GitHub blob HTML（只回导航壳）、`api.github.com/git/blobs/<sha>`（base64 被响应上限截断）、`data.jsdelivr.com`（403，包 >50 MB）、`cdn.statically.io`（403 File type not allowed）、`raw.githack.com`（跨域重定向不跟随）、`sourcegraph.com`/`uithub.com`（需登录）、`grep.app`（429）、`api.github.com/search/code`（401 需认证）。<br>**⚠️ 但这条对结论无影响**：本机安装的 **6.2.0 是拿得到全量 bundle 的**，§1.1 已一手确认主进程确实调用了该 API。 |
| U2 | 上游**数据目录是否有独占/文件锁** | `dbPath` 只是一个普通配置字符串，本次未找到任何"独占/加锁/exclusive"逻辑；但要定论需读 `wcdbCore.ts`（216 KB）与 `main.ts` 尾部——同样超过抓取上限，未能读取 |
| U3 | 上游 `docs/third-party-components.md` 正文 | fetch 报 `TypeError: fetch failed`，未读到内容 |
| U4 | Telegram 频道 `@weflow_cc` 的实际帖子内容 | 未能抓到 `t.me` 正文；只找到第三方统计站 |
| U5 | 2026-07-08 DMCA 通知**原文** | 只见第三方报道与社区帖；GitHub 官方 DMCA 仓库本次未逐条检索到该通知 |

## 5.2 微信客户端层

| # | 未验证项 | 为什么 / 试过什么 |
|---|---|---|
| U6 | 大陆官方（`kf.qq.com`）关于"一台电脑只能登录一个微信"的明文条款 | 该站产品页抓回**空壳（JS 渲染）**，无正文。桌面端单实例的官方文本只在国际版 `cs.help.wechat.com` 上 |
| U7 | 腾讯官方对 `xwechat_files` 目录布局的**任何**文档 | 试过 `site:weixin.qq.com xwechat_files`、多条中文检索、官方帮助中心搜索 API（`?query=folder`、`?query=storage location`）——均无相关条目 |
| U8 | 沙箱 / 独立 Windows 用户 / Sandboxie 方案的**机制** | 搜到第三方教程，但 <https://m.php.cn/faq/1875278.html> fetch 返回 **HTTP 200 且正文为空**；无可核验的技术写实 |
| U9 | `CreateProcessAsUser` / token 复制 / job object 方案 | 未找到任何**针对微信**的写实。已确认 `WeixinUnlockMutex` 用的是**句柄复制 + CreateProcess**，不是 token 复制 |
| U10 | 微信 4.x 互斥体的**官方**说明与**当前版本**是否仍适用 | 互斥体名来自第三方可审源码（`WeixinUnlockMutex`），腾讯未文档化；且第三方自述"互斥锁的名称也有变化"，版本相关性未独立复核 |
| U11 | 微信原文公告（`mp.weixin.qq.com`） | fetch 被微信**"环境异常"验证码墙**拦截，未读到原文；内容靠光明网转载核验 |
| U12 | `52pojie.cn/thread-2021009-1-1.html`、`bbs.deepin.org.cn/phone/zh/post/286012` | fetch 直接失败 |

## 5.3 iLink 层

| # | 未验证项 | 说明 |
|---|---|---|
| U13 | `context_token` 的 **TTL / 失效语义** | **三份文档都没写**。唯一相关描述是第三方「会话过期（-14）或重新登录时清除」。**不要推断 TTL** |
| U14 | `session_id` 如何生成、由服务端还是客户端派生 | T-A 只给了字段名"Session ID"，未说明构成 |
| U15 | `openid` | **在 T-A / T-B / wechatbot.dev 里都不存在**。文档化的用户标识是 `ilink_user_id` |
| U16 | **per-bot 速率限制 / 每日配额 / 并发 `getupdates` 上限** | **所有一手来源均未规定**。⚠️ 别引用 WeKnora 的 `throttling_quota`（另一个产品），别引用 SDK 的 `rateLimitMiddleware`（客户端示例代码） |
| U17 | **一个微信号能否注册 >1 个 bot** | 文档未规定。已确认的是"一机器/一网关可以多个账号"，以及客户端 `local_token_list` ≤ 10（**非**注册配额） |
| U18 | 是否存在 **bot 注册控制台** | 文档里**没有**控制台 URL；只有扫码流程 |
| U19 | `ret: -2` 的**一手**语义 | T-A 完全没提 `-2`；只来自 `wechatbot.dev`。本仓库实测把它读作"缺/无效 `context_token`"（`prepare failed`），与第三方"参数错误"**不完全一致** |
| U20 | `wechatbot.dev` 站点与自家仓库对 `context_token` 缓存键的**分歧**（per-`userId` vs per-`(accountId,userId)`） | 两处都是第三方；无一手来源可裁决 |
| U21 | 腾讯云社区那条「暂不支持连接多个 OpenClaw」是否代表服务端硬限制 | 该帖是**用户提问、0 回答**，非文档 |
| U22 | 一个 bot 能否被两个客户端同时登录 | 文档未规定。唯一相邻的一手信号是 `binded_redirect`（"Bot 已经绑定到当前 OpenClaw 实例"） |

## 5.4 方法学限制（影响本次全部联网结论）

- 本次联网只经 `web_fetch` / `web_search`；**PowerShell 在本会话无出网权限**（`curl.exe` 静默失败、`Invoke-WebRequest` 拒绝 Range 头），因此**无法用分段抓取绕过 50–100 KB 的正文截断上限**（U1 的直接原因）。
- `web_fetch` 对 GitHub 页面多次只返回**导航外壳**；对 JS 渲染站点返回空正文。
- 因此 §2、§3 的"官方"判断依赖**能 fetch 到的**官方页；抓不到的官方页一律标【无法验证】，**没有**用第三方内容顶替。

---

# 附：本次一手核对过的本机证据清单

| 证据 | 位置 |
|---|---|
| WeFlow 安装产物的反编译源码 | `analysis/weflow620/asar-src/dist-electron/{main.js,config-B74rkuX_.js,preload.pretty.js}`、`.../dist/assets/AccountManagementPage-DCRvavbX.js` |
| WeFlow 应用元数据（name/version/author/repo） | `analysis/weflow620/asar-src/package.json:2-13`（`name: weflow`、`version: 6.2.0`、`repository: github.com/hicccc77/WeFlow`；**注意没有 `productName`**） |
| 本机配置实测 | `%APPDATA%\weflow\WeFlow-config.json`（98 键；含 `wxidConfigs` 两个账号；`httpApiPort=5031`） |
| 媒体能力实测 | `downloads/WeFlow-媒体能力验证报告.md` |
| 失效现状与路线 | `downloads/WeFlow-诊断与修复路线.md` |
| iLink 实测契约 | `.agents/notes/implemented/architecture/2026-09-30-ilink-bot-api-observed-contract.md` |
| iLink 探针（真实调用形态） | `scripts/weixin-ilink-probe.mjs`（:19-21 常量、:41-42 鉴权头、:132/:158/:194/:208 端点、:189 token 来源） |
| iLink 账号与 token 落盘 | `src/adapters/channel/weixin/{account-store.js,context-token-store.js,sync-buffer-store.js,login.js,index.js}`、`src/core/config.js:34,40`、`src/core/app.js:280` |
| 隔离会话部署契约 | `.agents/notes/implemented/process/2026-09-18-rdpwrap-isolated-session-deployment.md` |
| 跨用户媒体故障（实测） | `.agents/notes/implemented/bug-fix/2026-09-30-cross-user-media-paths.md` |
| 隔离会话启动/重启脚本 | `scripts/isolated-session/{weflow-restart.ps1,bridge-restart.ps1,wechat-restart.ps1,weflow-guard.ps1,weflow-anchor-rebuild.ps1}` |

**取证边界声明**：本文件只记录事实与由事实直接推出的硬约束。哪些约束可接受、用哪条路线接入多租户，属于主 agent 与用户的决策范围，本文件不做判断。

---

## 附录 A：实装 6.3.2 核对（2026-10-04）

> **只读复核。** 本次没有启动/停止任何进程或服务，没有改任何源码、配置或服务，没有登录动作。
> 仅用 `Get-Process` / `netstat` / `Get-Date` **读取**了复核时点的进程与端口状态（见 A.5.3）。
> 复核时点：**2026-10-04 23:2x–23:5x (+08:00)**（`Get-Date` 实测 `2026-10-04 23:30:43 +08:00`）。
> 唯一写入：本附录。取证脚本与抽取产物落在 `tmp/factcheck632/`（`.gitignore` 已忽略 `tmp/`，未提交）。
> 沿用本文件 §0 的分级约定（【一手已验证】/【仅有旁证】/【无法验证】）。
> ⚠️ **本附录存在的理由**：正文 §1 的全部结论来自 **6.2.0** 的反编译产物，而本机**实装的是 6.3.2**。下面逐条核对 6.3.2，并给出与正文 §1 的差异。

### A.0 被核对的对象（先确认路径与版本）

| 项 | 实测值 | 取证方式 |
|---|---|---|
| 安装 exe | `D:\Tools\WeFlow\WeFlow.exe`，236,042,240 B，`FileVersion 6.3.2`、`ProductVersion 6.3.2.0`，mtime 2026-10-01 03:08:04 | `Get-Item ... \| Select VersionInfo` |
| 应用包 | `D:\Tools\WeFlow\resources\app.asar`，**497,272,852 B**，mtime 2026-10-01 03:08:04 | `Get-ChildItem resources` |
| asar 头 | **54,977** 个目录项；顶层只有 `node_modules/`、`dist-electron/`、`dist/`、`package.json`；asar **数据区起点 = 偏移 14,309,995** | 自写 asar 解析器读 16 B 头 + header JSON |
| `package.json`（asar 内） | `name: weflow`、`version: **6.3.2**`、`main: dist-electron/main.js`、`repository: github.com/hicccc77/WeFlow`（**仍无 `productName`**） | 抽出后直读 |
| 运行时内核 | **Electron 43.0.0**（`WeFlow.exe` 内 ASCII 正则 `Electron/\d+\.\d+\.\d+` → `Electron/43.0.0`，2 处命中） | 分块流式扫描 exe |
| 被核对的主进程 bundle | `tmp/factcheck632/extract632/main.js`，**2,874,503 B**，sha256 前 16 位 `60382b2bfaef0bc6`（从 asar 的 `dist-electron/main.js` 原样抽出） | 同上 |
| 同版本对照文件 | `config-B74rkuX_.js`（208,176 B，sha256 `42dcd754273cb4c3`）、`preload.js`（23,962 B，`666b5c0880324223`）、`package.json`（2,500 B，`8d032900a605c90b`） | 同上 |

**方法**：自写最小 asar 解析器（读 16 B 头 → header JSON → 按 `offset`/`size` 抽单文件），抽出后**直接在原始字节上**做 ASCII / UTF-16LE `indexOf` 定位并打印 ±N 字节上下文；`WeFlow.exe` 用 8 MiB 分块 + 512 B 重叠的流式扫描。脚本全部在 `tmp/factcheck632/`（`asar-lib.js`、`extract632.js`、`compare.js`、`ctx.js`、`dump.js`、`deep.js`、`envscan.js`、`defaults.js`、`sim.js`、`lockdiff.js`、`exelock.js`、`hex.js`、`biz.js`、`acctdiff.js`、`livecfg.js`、`anchors.js`）。

⚠️ **本附录的引用约定**：`tmp/factcheck632/extract632/main.js` 与 `analysis/weflow620/asar-src/dist-electron/main.js` 都是**压成单行的 bundle**，行号无意义，一律用 `文件 @字节`（**0 基、文件内绝对偏移**）标注，并给出文件总长以便复核。**不要**依赖"看起来差不多"的旧偏移 —— 见 A.6.4。

---

### A.1 问题 1：6.3.2 还调用 `app.requestSingleInstanceLock()` 吗？

**答：是。调用点、拿不到锁就退出的行为、`whenReady` 里的第二道守卫，三者都在，且与 6.2.0 逐字符同构（只差压缩后的标识符名）。没有任何开关能关掉它。**

**【一手已验证】** 6.3.2 `tmp/factcheck632/extract632/main.js @字节 2871407`（文件总长 2,874,503）：

```js
var P3=null,F3=r.app.requestSingleInstanceLock();
F3||r.app.quit(),
r.app.on(`second-instance`,()=>{
  !P3||P3.isDestroyed()||(P3.isMinimized()&&P3.restore(),P3.isVisible()||P3.show(),P3.focus())
});
```

**【一手已验证】** 第二道守卫在 `@字节 2872045`：

```js
r.app.whenReady().then(async()=>{ if(!F3)return; ...
```

**【一手已验证】** 同一段落的 6.2.0 对照（本次亲自复测，`analysis/weflow620/asar-src/dist-electron/main.js @字节 2775215`，文件总长 2,778,312）：

```js
var U0=null,W0=r.app.requestSingleInstanceLock();
W0||r.app.quit(),
r.app.on(`second-instance`,()=>{
  !U0||U0.isDestroyed()||(U0.isMinimized()&&U0.restore(),U0.isVisible()||U0.show(),U0.focus())
});
```

→ **只有标识符名不同**（`U0/W0` → `P3/F3`），语句序列、操作符、参数完全一致。第二道守卫 6.2.0 在 `@字节 2775853`，同样是 `if(!W0)return;`。二者与正文 §1.1 引用的 6.2.0 片段也一致。

**有没有开关能关掉它？【一手已验证】没有。** 逐项否证：

| 否证项 | 6.3.2 实测 | 6.2.0 实测 |
|---|---|---|
| `requestSingleInstanceLock` 出现次数 | **1** | 1 |
| `second-instance` 出现次数 | **1** | 1 |
| `releaseSingleInstanceLock` / `hasSingleInstanceLock` | **0 / 0** | 0 / 0 |
| `main.js` 内全部 `WEFLOW_*` 环境变量名 | **25 个**；比 6.2.0 只多 `WEFLOW_DOCUMENTS_PATH`、`WEFLOW_TRANSCRIBE_CONCURRENCY`（**都不是实例/端口开关**） | 23 个 |
| 含 `INSTANCE`/`SINGLE`/`MULTI`/`PORT`/`PROFILE`/`CWD` 的 `process.env.*` 读取 | 只有 `WEFLOW_CONFIG_CWD`、`WEFLOW_USER_DATA_PATH`（+ 无关的 `WEFLOW_MY_FOOTPRINT_SINGLE_GROUP_THRESHOLD`、`npm_config_arch/platform`） | 同左，**完全一致** |
| `app.commandLine.appendSwitch` | **1 处**，参数是 `webrtc-max-cpu-consumption-percentage` | 同，1 处，同参数 |
| `app.commandLine.appendArgument` | **0** | 0 |
| 应用代码读 `process.argv` | **仅 1 处**，位于打包进来的 `supports-color`/`debug` 依赖内（`@字节 41488`）——**主进程自己不解析任何命令行参数** | 同 |
| 配置项里有没有"单实例开关" | 配置默认值 **94 个键**，与 6.2.0 **同名同序**，无 instance/single/multi 相关键（见 A.4.1） | 同 |
| 渲染进程（390 个 `dist/assets/*.js`）里有没有开关 | `requestSingleInstanceLock` **0 命中**、`多开`/`多实例`/`实例` **0 命中** | — |

> 结论：`F3||r.app.quit()` 是**模块顶层无条件执行**的，前后没有任何 `if (env...)` 包裹。6.3.2 与 6.2.0 在这一点的行为**没有变化**。

---

### A.2 问题 2：用户数据/配置目录能不能覆盖？能不能让两个实例各用一份配置与数据目录？

**答：6.3.2 与 6.2.0 在这一块上几乎逐字节相同。WeFlow 仍不提供任何 per-instance 的配置/数据目录能力（没有 `app.setPath`，`WEFLOW_*` 两个变量对配置存储仍被 `WEFLOW_WORKER==='1'` 门控）。**

#### A.2.1 `app.setPath('userData')`：仍然**没有**

**【一手已验证】** 6.3.2 `main.js` 里 `setPath` 字样共 **5 次**，逐一定位后**全部**是 WeFlow 自己的 WCDB 运行时方法 `setPaths(resourcesPath, userDataPath)`（注意是复数 `setPaths`），与 Electron 的 `app.setPath` 无关：

| # | 6.3.2 偏移 | 6.2.0 偏移 | 片段 |
|---|---|---|---|
| 1 | `@229724` | `@229683` | `...this.setPaths(this.resourcesPath,this.userDataPath),this.setLogEnabled(...)` |
| 2 | `@230132` | `@230091` | `setPaths(e,t){this.resourcesPath=e,this.userDataPath=t,...}` |
| 3 | `@230204` | `@230163` | `this.callWorker('setPaths',{resourcesPath:e,userDataPath:t})` |
| 4 | `@2738320` | `@2646328` | `ensureConnected(...){...this.wcdbService.setPaths(this.wcdbRuntime.resourcesPath,this.wcdbRuntime.userDataPath)...}` |
| 5 | `@2872514` | `@2776322` | 启动块：`l=r.app.getPath('userData'); B.setPaths(s,l), ... p0.configureRuntime(s,l,...)` |

正则复核（两个版本**结果相同**）：`/app\.setPath/` = **0**，`/\.setPath\(/` = **0**，`/setPath\(/` = **0**。

→ 6.3.2 里 `app.getPath('userData')` 的取值仍是**只读**的：WeFlow 把 `userData` 当输入用（`B.setPaths(s,l)`、`configureRuntime(s,l,...)`、fork worker 时塞进环境变量），但从不改写它。

#### A.2.2 `WEFLOW_CONFIG_CWD` / `WEFLOW_USER_DATA_PATH`：语义**逐字节未变**

**【一手已验证】** 6.3.2 的配置模块 `tmp/factcheck632/extract632/config-B74rkuX_.js` 与 6.2.0 的同名文件 **除了开头多 1 个字节 `;` 之外逐字节相同**：

- 两者长度都是 **208,176 B**；sha256 不同只是因为 6.3.2 的文件以 `;var e=Object.create,...` 开头（6.2.0 以 `var e=...` 开头）。
- **错位 1 字节比较（`b[i+1]` vs `a[i]`）：208,175 字节中相异 **0** 字节（0.00%）**。
- 抽样 209 个 64 字节窗口，**209/209 在对方文件中原样命中**。

因此以下三处语义**都不变**（6.3.2 `config-B74rkuX_.js` 引用偏移：`@191374`、`@191596`、`@207206`）：

```js
// ① 配置存储的 cwd 覆盖仍被 WEFLOW_WORKER 门控
projectName: String(process.env.WEFLOW_PROJECT_NAME||`WeFlow`).trim()||`WeFlow`},
n = process.env.WEFLOW_WORKER === `1`;
if (n) {
  let e = String(process.env.WEFLOW_CONFIG_CWD||process.env.WEFLOW_USER_DATA_PATH||``).trim();
  e && (t.cwd = e)
}
try { this.store = new va(t) } catch(e){ ... }
```

```js
// ② 其它落盘位置仍"环境变量优先"
getUserDataPath(){ return String(process.env.WEFLOW_USER_DATA_PATH||process.env.WEFLOW_CONFIG_CWD||``).trim()
                     || Sa?.getPath?.(`userData`) || process.cwd() }
getCacheBasePath(){ return (0,f.join)(this.getUserDataPath(),`cache`) }
```

- 主进程 fork worker 时仍是同一套（6.3.2 `main.js @2817925`，6.2.0 `@2588722`），**只多一个新变量**：

```js
// 6.3.2 main.js @2817925
m = r.app.getPath(`userData`),
v = { env: { ...process.env, WEFLOW_WORKER:`1`, WEFLOW_CONFIG_CWD:m, WEFLOW_USER_DATA_PATH:m,
             WEFLOW_DOCUMENTS_PATH: r.app.getPath(`documents`) },   // ← 6.3.2 新增项
      serialization:`advanced`, stdio:[`ignore`,`ignore`,`ignore`,`ipc`], windowsHide:!0 }
y = (0,a.fork)(h,[],v)   // h = join(__dirname, 'agentRunWorker.js')
```

**【一手已验证】新变量 `WEFLOW_DOCUMENTS_PATH` 与实例无关**：它只出现在 6.3.2，配套的是新增的 `getDocumentsPath()`：

```js
// 6.3.2 main.js @759633 附近（与 A.2.2 ① 同一窗口）
getDocumentsPath(){ return this.getElectronPath(`documents`) || (0,t.join)((0,m.homedir)(),`Documents`) }
```

**含义（事实层面）**：在主进程环境里设 `WEFLOW_USER_DATA_PATH` / `WEFLOW_CONFIG_CWD`，**不会**移动权威配置文件 `WeFlow-config.json`（它的 cwd 仍取 `app.getPath('userData')`），只会移动一部分附属文件（`WeFlow-cache-maps.json`、`cache/`、`weflow-export-records.json`、`weflow-insight-records.json`、`weflow-group-summary-records.json`、`agent-images/` 等）。**因此这条路做不出"两个实例各一份配置"。**

#### A.2.3 `--user-data-dir`：应用侧 0 命中；运行时二进制里存在

**【一手已验证】** 在整个 6.3.2 应用包（`dist-electron/*.js` + `dist/assets/*.js`，共 **407** 个 JS 文件）里搜 ASCII `user-data-dir`：**0 命中**。→ WeFlow 自己既不解析、也不转发这个开关。

**【一手已验证】** 但**运行时二进制**里有它（`D:\Tools\WeFlow\WeFlow.exe`，逐字节扫描）：

| 字符串 | 偏移 | 上下文（去不可打印字符后） |
|---|---|---|
| `user-data-dir` | `@217484843` | Chromium 开关名表，邻居是 `apps-gallery-update-url`、`force-app-mode`、`no-proxy-server`、`proxy-server`、`tls1.2`、`source-app-id` |
| `--user-data-dir=` | `@215549493` | crashpad handler 命令行（`--type=`、`--user-data-dir=`、`crashpad_handler.exe`、`--no-rate-limit`） |
| `user-data-dir` | `@190071316` | Electron 专有字符簇，邻居是 `ELECTRON_NO_ATTACH_CONSOLE`、`type`、`initial-client-data`、`ELECTRON_RUN_AS_NODE`、`enable-sandbox` |

⚠️ **分级**：这是"该字符串存在于随包分发的运行时里"，**不等于**"WeFlow 用它"。而且 **Electron 官方文档未收录该开关**（本次 fetch `https://www.electronjs.org/docs/latest/api/command-line-switches`，Electron CLI Flags 清单里没有它；该页只说 Chromium 开关没有完整文档，见 `about://flags`）。**是否真能把 `app.getPath('userData')` 移走，本次未实测** → 见 A.6.1。

#### A.2.4 决定性的一手物证：单实例锁的落点**就在 userData 目录里**

**【一手已验证】** 复核时点的 `%APPDATA%\weflow`（= `C:\Users\79388\AppData\Roaming\weflow`，真实大小写仍为小写 `weflow`）目录里有一个 **0 字节的 `lockfile`**，mtime **2026-10-04T15:27:26.132Z = 23:27:26.132 (+08:00)**：

```
F lockfile                0   2026-10-04T15:27:26.132Z
F WeFlow-config.json   4796   2026-10-04T15:27:30.622Z
F Preferences           121   2026-10-04T15:27:40.056Z
D Session Storage      <dir>  2026-10-04T15:27:27.015Z
```

同一秒，`D:\Tools\WeFlow\WeFlow.exe` 起了 **4 个进程**（Electron 的多进程结构，非 4 个实例）：PID 36284（23:27:25）、12872 / 17932 / 23592（23:27:26），全在 SessionId 6。

**【一手已验证】** 运行时二进制里正是 Chromium 的 Windows 单实例实现（`WeFlow.exe` 偏移 `217478880..217479400`，**本次十六进制逐字节核对过**，字符串之间以 `00` 分隔）：

```
Chrome.ProcessSingleton.TimeToCreate \0 Chrome.ProcessSingleton.TimeToNotify \0
ProcessSingletonStartup \0 Local\ \0 lockfile \0
..\..\chrome\browser\process_singleton_win.cc \0
Lock file exists but is writable. \0 Lock file can not be created! Error code:  \0
ProcessSingleton:EscapeVirtualization \0 ProcessSingleton::NotifyOtherProcess \0
ProcessSingleton::NotifyOtherProcess:EnumThreadWindows \0
Chrome.ProcessSingleton.TerminateProcessTime \0 ...
```

（注意：`Local\` 与 `lockfile` 是**两个独立的 NUL 结尾字面量**，不是我先前读成的 `Local\.lockfile`。另外 `requestSingleInstanceLock` / `hasSingleInstanceLock` / `releaseSingleInstanceLock` 在 exe 的 Electron API 名表里各 1 处，`@190077427..190077519`。）

→ **合成事实**：Electron 的 `requestSingleInstanceLock()` 在 Windows 上落到 Chromium 的 `ProcessSingleton`（`process_singleton_win.cc`），其锁文件叫 `lockfile`、位于**配置文件目录**；而本机 `%APPDATA%\weflow\lockfile` 的存在时刻与 WeFlow 启动时刻**同秒**。这解释了"跨 Windows 用户 → 两个 WeFlow 并存"为什么成立：它们的 `lockfile` 在不同用户的 `%APPDATA%` 下。

> 这**升级**了正文 §1.2 里标为【仅有旁证】的那一条（"单实例锁按 userData 目录派生"）：现在它是"运行时机制字符串 + 磁盘物证 + 时序一致"，但**仍不是**"我起了第二个实例看它退不退"的直接实测 —— 见 A.6.1。

#### A.2.5 小结（问题 2）

| 候选手段 | 6.3.2 里能不能做到"两个实例各一份配置 + 各一份数据目录" |
|---|---|
| WeFlow 配置项 | **不能**。94 个配置键与 6.2.0 同名同序，无实例/目录类键（A.4.1） |
| `WEFLOW_CONFIG_CWD` / `WEFLOW_USER_DATA_PATH`（主进程环境） | **不能**。配置存储的 cwd 覆盖被 `WEFLOW_WORKER==='1'` 门控，`WeFlow-config.json` 仍在 `app.getPath('userData')`（A.2.2） |
| 上述两变量（worker 环境） | 只影响 worker（6.3.2 里被 fork 的 `agentRunWorker.js`），不改变主进程的配置槽位 |
| `app.setPath('userData')` | **WeFlow 不调用**（0 命中，A.2.1） |
| CLI 参数 | **应用不解析任何命令行参数**（唯一 `process.argv` 在依赖里，A.1） |
| `--user-data-dir` | 应用侧 0 命中；运行时二进制含该开关字符串；**未实测**（A.6.1） |
| 不同 Windows 用户 | **能**（不同 `%APPDATA%` → 不同 `lockfile` + 不同 `WeFlow-config.json`）。本仓库现役部署已证（正文 §1.2/§1.7） |

---

### A.3 问题 3：HTTP API 端口的来源与冲突行为

**答：`httpApiPort` 仍是配置单值（默认 5031）；`EADDRINUSE` 时**明确失败**，既不递增也不重试；区别只在"谁看得见这个失败"：开机自动启动时被吞进日志，手动点"启动"时弹到界面。**

#### A.3.1 端口来源：配置单值 + IPC 入参，默认 5031

**【一手已验证】** 配置默认值（6.3.2 `config-B74rkuX_.js @189749`，与 6.2.0 **逐字节相同**）：

```js
httpApiToken:``, httpApiEnabled:!1, httpApiPort:5031, httpApiHost:`127.0.0.1`, messagePushEnabled:!1, ...
```

**【一手已验证】** 开机自启读的就是这三个单值（6.3.2 `main.js @1802669`）：

```js
async autoStart(){
  if (this.configService.get(`httpApiEnabled`)) {
    let e = Number(this.configService.get(`httpApiPort`)) || 5031,
        t = String(this.configService.get(`httpApiHost`) || `127.0.0.1`).trim() || `127.0.0.1`;
    try { await this.start(e,t), console.log(`[HttpService] Auto-started on port ${e}`) }
    catch(e){ console.error(`[HttpService] Auto-start failed:`, e) }
  }
}
```

调用点（6.3.2 `main.js @2721733`，启动流程尾部）：`..., I3(), await hM.autoStart(), r.app.on('activate', ...)`。→ **端口冲突会在开机时发生，且不需要用户操作。**

**【一手已验证】** 手动路径（6.3.2 `main.js @2870808`，与锁代码同一窗口）：

```js
r.ipcMain.handle(`http:start`, async(e,t,n)=>{
  let r = typeof n===`string` && n.trim() ? n.trim() : `127.0.0.1`;
  return hM.start(t||5031, r)
})
```

#### A.3.2 `EADDRINUSE`：失败，不递增

**【一手已验证】** 6.3.2 `main.js @1799307`（`hM` 就是 HttpService 单例）：

```js
hM = new class n {
  server=null; configService; port=5031; host=`127.0.0.1`; running=!1; dbWarmed=!1; ...
  async start(e=5031, t=`127.0.0.1`){
    return this.running && this.server ? {success:!0,port:this.port}
      : (this.port=e, this.host=t, new Promise(e=>{
          this.server = _.createServer((e,t)=>this.handleRequest(e,t)),
          this.server.on(`connection`, e=>{...}),
          this.server.on(`error`, t=>{
            t.code===`EADDRINUSE`
              ? (console.error(`[HttpService] Port ${this.port} is already in use`),
                 e({success:!1, error:`Port ${this.port} is already in use`}))
              : (console.error(`[HttpService] Server error:`, t), e({success:!1, error:t.message}))
          }),
          this.server.listen(this.port, this.host, ()=>{ this.running=!0, ... e({success:!0,port:this.port}) })
        }))
  }
}
```

- **`EADDRINUSE` 在整个 6.3.2 应用包里只出现 1 次**（就是上面这行，407 个 JS 文件全扫）；6.2.0 也是 1 次。
- 已经在跑时再 `start` 是 no-op，回原端口（`running && server` 分支）。
- **没有任何"递增/重试/找空端口"逻辑**【一手已验证】：对全部 407 个 JS 文件跑 `/port\s*\+\s*1/`、`/port\s*\+=\s*1/`、`/port\+\+/`、`/\+\+this\.port/`、`/getFreePort|findFreePort|findAvailablePort|pickFreePort/`、`/retryListen|listenWithRetry|listenRetry/` **全部 0 命中**。
- 内部握手服务器仍是**临时端口**（`listen(0` 出现 3 次，与 6.2.0 同数）：xkey 鉴权服务器不构成冲突源。

#### A.3.3 失败之后用户看到什么（两条路径不同）

**【一手已验证】** 手动路径：渲染进程 `dist/assets/SettingsPage-s8K9GW0b.js`（180,368 B）里只有 **1 处** `http.start(`（`@104595`，6.2.0 里也是 1 处）：

```js
zu = async()=>{ bo(!1), vo(!0);
  try {
    let e = await window.electronAPI.http.start(co, uo);
    e.success ? (mo(!0), e.port&&lo(e.port), await _t(!0), await Le(e.port||co), Z(`API 服务已启动，端口 ${e.port}`,!0))
              : Z(`启动失败: ${e.error}`,!1)     // ← 只提示，不换端口重试
  } catch(e){ Z(`操作失败: ${e}`,!1) } finally { vo(!1) } }
```

preload 侧（`extract632/preload.js`）：`http:{start:(t,n)=>e.ipcRenderer.invoke('http:start',t,n), stop:()=>invoke('http:stop'), status:()=>invoke('http:status')}`。

**【一手已验证】** 界面里端口是**单个数字输入框**（`SettingsPage-s8K9GW0b.js @153296`）：

```js
label:`服务端口`, form-hint:`API 服务监听的端口号（1024-65535）`,
input:{ type:`number`, value:co, min:1024, max:65535,
        onChange:e=>{ let t=parseInt(e.target.value,10)||5031; lo(t), Q(`httpApiPort`,()=>Le(t)) } }
```

同页 host 输入框的说明写着默认 `127.0.0.1`、Docker/N8N 场景可改 `0.0.0.0`（与 6.2.0 的 `httpApiHost` 单值一致）。

**【一手已验证】** 自动路径：`autoStart()` 里 `this.start(...)` **resolve 的是 `{success:false}` 而不是 reject**，所以那个 `catch` 基本是死代码，失败只会留下两行 `console.error`（`[HttpService] Port N is already in use` + `[HttpService] Auto-start failed:`）——**开机时端口被占，界面不会主动报错**。

**【一手已验证】复核时点的实况**（只读）：`netstat -ano` 显示 `TCP 127.0.0.1:5031 LISTENING 36284`，即端口当前被本机 WeFlow 主进程持有；配置里 `httpApiEnabled=true`、`httpApiPort=5031`。

---

### A.4 问题 4：`wxidConfigs` 仍是"缓存"吗？`myWxid`/`dbPath` 仍是单值吗？

**答：都是。而且配置模式（schema）在 6.3.2 里一个键都没变：94 个默认键与 6.2.0 同名同序，两份 bundle 的长度也只差开头那 1 个 `;`。**

#### A.4.1 配置默认键集合：**完全相同**（94 键、同序）

**【一手已验证】** 用括号配对从两份 bundle 里抽出 `defaults:{...}` 对象的**顶层键序列**：

| 版本 | `defaults:` 出现偏移 | 顶层键数 |
|---|---|---|
| 6.2.0 `config-B74rkuX_.js` | `@188903` | **94** |
| 6.3.2 `config-B74rkuX_.js` | `@188904`（偏移 +1 就是那个多出来的 `;`） | **94** |

- 差集：**only-in-6.2.0 = 0 个；only-in-6.3.2 = 0 个**（顺序也一致）。
- 与账号/端口相关的槽位（两版本一致）：

```js
defaults:{ dbPath:``, decryptKey:``, myWxid:``, onboardingDone:!1, imageXorKey:0, imageAesKey:``,
           wxidConfigs:{}, cachePath:``, lastOpenedDb:``, lastSession:``, ...,
           httpApiToken:``, httpApiEnabled:!1, httpApiPort:5031, httpApiHost:`127.0.0.1`, ... }
```

→ `dbPath` / `myWxid` / `decryptKey` / `imageXorKey` / `imageAesKey` / `httpApiPort` / `httpApiHost` / `httpApiToken` **全部仍是单值槽位**；`wxidConfigs` 是**唯一**的账号维度多值结构。

#### A.4.2 `wxidConfigs` 仍是"按 wxid 的密钥缓存"

**【一手已验证】** 6.3.2 `config-B74rkuX_.js @205382`（与 6.2.0 同字节）：

```js
getMyWxidCleaned(){ let e=this.get(`myWxid`); return e ? this.cleanAccountDirName(e) : `` }
getImageKeysForCurrentWxid(){
  let e = this.get(`myWxid`);
  if (e) { let t = this.get(`wxidConfigs`)?.[e];
           if (t && (t.imageXorKey!==void 0 || t.imageAesKey))
             return { xorKey: t.imageXorKey ?? this.get(`imageXorKey`), aesKey: t.imageAesKey ?? this.get(`imageAesKey`) } }
  return { xorKey:this.get(`imageXorKey`), aesKey:this.get(`imageAesKey`) }     // ← 全局兜底
}
```

即：**全局键 + 按当前 `myWxid` 覆盖**——这就是"缓存"的定义。（删账号、加锁/解锁加密时对 `wxidConfigs` 的处理，13 处引用全部与 6.2.0 同字节，见 `config-B74rkuX_.js @189043/…/205382`。）

**【一手已验证】** 6.3.2 删账号 IPC（`main.js @2844726`）：

```js
let e=i.get(`wxidConfigs`);
if (e && typeof e==`object`) { let t={...e}; for (let e of Object.keys(t)) (u(e)||C3(e)===c) && delete t[e]; i.set(`wxidConfigs`,t) }
i.set(`myWxid`,``), i.set(`decryptKey`,``), i.set(`imageXorKey`,0), i.set(`imageAesKey`,``),
i.set(`dbPath`,``), i.set(`lastOpenedDb`,``), i.set(`onboardingDone`,!1), i.set(`lastSession`,``)
```

与正文 §1.3.2 引用的 6.2.0 片段（`analysis/.../main.js @2748671` 附近）**逐字一致**。

**【一手已验证】本机 6.3.2 的活配置**（`%APPDATA%\weflow\WeFlow-config.json`，4,796 B，98 个顶层键，mtime 2026-10-04T15:27:30Z；下面**只列结构，密钥/Token 一律掩码**）：

| 键 | 类型 | 值（掩码后） |
|---|---|---|
| `myWxid` | string（单值） | `wxid_ty69l7hjiqt012_f2b4` |
| `dbPath` | string（单值） | `D:\xwechat_files`（注意：这是**数据根**，不是某个账号子目录） |
| `decryptKey` | string（单值） | `<len=133, prefix="safe:">` |
| `httpApiPort` | number | **5031** |
| `httpApiHost` | string | `127.0.0.1` |
| `httpApiToken` | string | `<len=89, prefix="safe:">` |
| `httpApiEnabled` | boolean | `true` |
| `onboardingDone` | boolean | `true` |

```
wxidConfigs = {
  "wxid_s3178hwvzsl922_9e02": [decryptKey, imageXorKey, imageAesKey, updatedAt]   updatedAt=1786594654739 (2026-08-13T04:17:34.739Z)
  "wxid_ty69l7hjiqt012_f2b4": [decryptKey, imageXorKey, imageAesKey, updatedAt]   updatedAt=1791124150815 (2026-10-04T14:29:10.815Z)
}
entryCount = 2
```

→ 结构、字段名、`updatedAt` 语义与正文 §1.3.2 记录的 6.2.0 完全一致（只是当前选中的账号换成了 `wxid_ty69l7hjiqt012_f2b4`）。

#### A.4.3 "多账号 = 进程内切换"在 6.3.2 里仍是唯一形态

**【一手已验证】** 6.3.2 的账号页是 `dist/assets/AccountManagementPage-CDobttfc.js`（12,622 B；6.2.0 是 `AccountManagementPage-DCRvavbX.js`，12,796 B），文案与逻辑同构：

| 语义 | 6.3.2 代码（`AccountManagementPage-CDobttfc.js`，内层反引号已换成单引号以便阅读） |
|---|---|
| 写"当前账号"槽位 | `G=(0,g.useCallback)(async(e,t)=>{ await l(e), await c(t?.decryptKey||''), await a(typeof t?.imageXorKey=='number'?t.imageXorKey:0), await o(t?.imageAesKey||'') },[])`（`@3953` 附近） |
| 拆连接（切换=中断） | `W=...=>{ e&&await window.electronAPI.chat.close(), window.localStorage.removeItem(v), b(), f() }` |
| 切换账号 | `K=... if(!e||L)return; let t=E(e)||e, n=E(j)||j; if(!(t&&n&&t===n)){ R('switch:'+e), ... await G(e, ...), await W(), window.dispatchEvent(new CustomEvent('wxid-changed',...)) }` （`@4570`） |
| 添加账号 | `q=... await window.electronAPI.window.openOnboardingWindow({mode:'add-account'})` （`@4739`） |
| 界面文案 | `当前使用` / `切换账号` / `正在切换` / `数据不可用` / 「已切换到账号「…」」 |

**【一手已验证】"没有引入多账号并发机制"的更硬证据**：把两份 `main.js` 里所有含 `account` / `wxid` 的标识符做全量计数比对，结果是**逐个相同**：

- 含 `[Aa]ccount` 的标识符 **52 个**（`getAccountDir`、`resolveAccountDir`、`getCurrentAccountScope`、`getCacheAccountScope`、`isAccountCacheContextCurrent`、`cleanAccountDirName`、`listAccountHealth` …）——**每一个的出现次数在 6.2.0 与 6.3.2 里都一样**，仅 `accounts` 这个裸词 38 → 41（功能增删引起）。
- 含 `[Ww]xid` 的标识符 **28 个**——同样逐个相同，唯一差异是裸串 `myWxid` 65 → 67。
- 正文 §1.3.2 提到的上游主分支改名（`myAccountId` / `accountConfigs`）**在 6.3.2 里 0 命中**：`accountConfigs`=0、`myAccountId`=0、`switchAccount`=0。

**【一手已验证】一个需要排除的误命中（免得后来者追错线索）**：6.3.2 的 preload 暴露了 `biz:{listAccounts, listAccountHealth, listMessages, listPayRecords}`，看名字很像"多账号"。实际是**公众号**功能，而且 **6.2.0 就已经存在**（preload 与 main.js 都在）：

```js
// main.js（6.3.2 @2494452 / 6.2.0 @2417634，逐字相同）
async listAccounts(e){ ... let n = t.contacts.filter(e=>e.type===`official`), ... }
```

---

### A.5 与 6.2.0 结论的差异

#### A.5.1 结构性差异（一次性看全）

| 维度 | 6.2.0 | 6.3.2 | 差异判定 |
|---|---|---|---|
| `dist-electron/main.js` | 2,778,312 B（sha `b6333c396dd8e7c8`） | 2,874,503 B（sha `60382b2bfaef0bc6`），**+96,191 B / +3.5%** | 有真实功能增长 |
| 抽样 64 B 窗口在对方文件中原样命中率 | — | **78.9%**（2,787 个窗口）；尾部 400 KB 区域 48 B 窗口命中率 **62.0%** | 大部分代码未变，局部被重排/新增 |
| `config-B74rkuX_.js` | 208,176 B | 208,176 B，**仅开头多 1 个 `;`；错位 1 字节后相异 0 字节 / 209/209 抽样窗口命中** | **功能上逐字节相同** |
| `preload.js` | 23,143 B | 23,962 B（+819 B），24/24 抽样窗口命中、错位比较 10.56% 相异 | 同一源码 + 新增 IPC 面 |
| `package.json` | `version 6.2.0` | `version 6.3.2`（依赖与 overrides 也整体抬版） | — |
| 实例锁代码 | `var U0=null,W0=r.app.requestSingleInstanceLock();W0\|\|r.app.quit(), ...` + `if(!W0)return;` | `var P3=null,F3=r.app.requestSingleInstanceLock();F3\|\|r.app.quit(), ...` + `if(!F3)return;` | **仅压缩标识符改名** |
| `app.setPath` | 0 命中（`setPath` 5 次全是自己的 `setPaths`） | **0 命中**（同上，5 次全是 `setPaths`） | **无变化** |
| 配置 cwd 门控 `WEFLOW_WORKER==='1'` | 有 | **同字节** | **无变化** |
| `EADDRINUSE` 处理 | 明确失败、不递增 | **同一段逻辑**（新增 messagePush/连接数统计等无关字段） | **无变化** |
| 配置默认键 | 94 键 | **94 键、同名同序** | **无变化** |
| `WEFLOW_*` 环境变量 | 23 个（main.js）+ `WEFLOW_PROJECT_NAME`（config） | 25 个（main.js，**新增 `WEFLOW_DOCUMENTS_PATH`、`WEFLOW_TRANSCRIBE_CONCURRENCY`**）+ 同一个 `WEFLOW_PROJECT_NAME` | 新增项**均与实例/端口/目录无关** |
| 账号/密钥标识符集合（`*account*` 52 个、`*wxid*` 28 个） | — | **逐个计数相同** | 未引入多账号机制 |
| 上游改名（`myAccountId`/`accountConfigs`） | 0 命中 | **0 命中**（未能落地到 6.3.2） | — |
| 内部握手服务器 | `listen(0` ×3 | `listen(0` ×3 | **无变化** |

#### A.5.2 对正文 §4.1 硬约束清单的影响

| # | 6.2.0 的结论 | 6.3.2 复核结果 |
|---|---|---|
| W1 | 同一"应用标识"下不能跑第二个进程（拿不到锁就 `quit`，无开关） | **仍成立**（A.1；`F3\|\|r.app.quit()` 无条件执行） |
| W2 | 绕开 W1 需换 Windows 用户（不同 `%APPDATA%`） | **仍成立**，且新增两条物证：`%APPDATA%\weflow\lockfile` 与运行时里的 ProcessSingleton/`lockfile` 机制（A.2.4） |
| W3 | HTTP 端口全局单值且独占，`EADDRINUSE` 明确失败、不递增 | **仍成立**（A.3；`httpApiPort` 单值 + 全包 0 处递增/重试逻辑） |
| W4 | 配置是"每 Windows 用户一份全局文件"，账号维度只覆盖密钥 | **仍成立**（A.4.1/A.4.2；94 键同序，`myWxid`/`dbPath`/`httpApiPort`/`httpApiToken` 仍是单值） |
| W5 | 同一用户下"换账号"= 服务中断式切换 | **仍成立**（A.4.3；`chat.close()` + 重置 store + 写槽位） |
| W6 | 数据目录按账号互斥地"被选中" | **仍成立**；另注：本机 6.3.2 的活配置里 `dbPath` 是**数据根** `D:\xwechat_files`（不是账号子目录），与"根目录 + 账号目录解析"的既有实现一致（解析代码两版本同字节） |
| W7 | WeFlow 不提供 per-instance 配置目录能力；6.2.0 无 `app.setPath('userData')` | **仍成立**；6.3.2 同样 **无** `app.setPath`（A.2.1），`WEFLOW_CONFIG_CWD`/`WEFLOW_USER_DATA_PATH` 对配置存储仍只在 `WEFLOW_WORKER==='1'` 时生效（A.2.2） |

> **一句话**：正文 §1 关于"多实例"的四条硬约束（W1/W2/W3/W4/W5/W7）**在 6.3.2 上一条都没有松动**；6.3.2 相对 6.2.0 的变化集中在功能层（转录并发、documents 路径、messagePush 等），**不在实例/配置/端口/账号模型上**。

#### A.5.3 复核时点的只读实况（供后来者对齐）

| 观测 | 值 | 命令 |
|---|---|---|
| 时点 | `2026-10-04 23:30:43 +08:00` | `Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'` |
| WeFlow 进程 | 4 个，全部 `D:\Tools\WeFlow\WeFlow.exe`，SessionId **6**，启动时刻 23:27:25–26；PID **36284**（+ 12872/17932/23592） | `Get-Process -Name WeFlow` |
| 监听 | `TCP 127.0.0.1:5031 LISTENING 36284` | `netstat -ano` |
| 锁文件 | `%APPDATA%\weflow\lockfile` 0 B，mtime 23:27:26.132 | `Get-ChildItem $env:APPDATA\weflow` |

（4 个进程 = 1 个 Electron 实例的多进程结构，**不是** 4 个实例；判据是它们同时刻启动、同路径、且只有 1 个持有 5031 监听。）

---

### A.6 无法验证 / 本次没做的事

#### A.6.1 运行态验证（最关键的一条）

- **没有启动第二个 WeFlow 实例**（按要求"不启动/停止任何进程"），因此**没有直接实测**：
  1. 第二个实例是否真的退出、已有窗口是否被置顶；
  2. 带 `--user-data-dir=<X>` 启动的第二个实例能否拿到锁；
  3. Electron 43 是否把 `--user-data-dir` 映射到 `app.getPath('userData')`。
- 现在能说的只有：**运行时二进制里含该开关字符串**、**Chromium 的 ProcessSingleton/`lockfile` 机制在同一个二进制里**、**userData 目录里实测存在 `lockfile` 且时刻与启动同秒**。**因果链是推断的，不是观测到的。** Electron 官方文档**未收录** `--user-data-dir`（本次 fetch `.../api/command-line-switches`，该页只声明"Chromium 开关没有完整文档"）。

#### A.6.2 未读的运行时代码

- 没有读 Chromium `process_singleton_win.cc` 的源码（本机无源码；exe 里只有字符串表），所以"`lockfile` 就是 `requestSingleInstanceLock()` 落在 Windows 上的那把锁"仍是**机制层面的合理推断**。
- exe 里没有找到 "Failed to create a ProcessSingleton for your profile directory" 这类完整告警句（ASCII 与 UTF-16LE 两种编码都搜过，0 命中）——**不能说它不存在**，只能说本次没在 `WeFlow.exe` / `resources.pak` 的字符串里找到。

#### A.6.3 审计覆盖面的边界

- 6.3.2 的 asar 有 **54,977** 个条目，本次**完整抽出并精读的只有 6 个**（`main.js`、`config-B74rkuX_.js`、`preload.js`、`package.json`、两个小模块），另对 **390 个 `dist/assets/*.js` + 17 个 `dist-electron/*.js`** 做了全量**子串扫描**。`node_modules/` 下的原生模块、字体、wasm（如 `jieba_rs_wasm_bg.wasm` 4 MB）**未审计**。
- 字符串扫描的天然盲区：**动态拼接的键名/开关名搜不出来**（例如把变量拼成 `WEFLOW_` + `X`）。本次结论建立在"6.2.0 的已知写法在 6.3.2 里逐条复现/否证"之上，而不是"穷尽所有可能写法"。

#### A.6.4 ⚠️ 一个方法学发现：正文里 6.2.0 的字节偏移**不可复现**

本次复核顺手验证了正文引用的 6.2.0 偏移，结果**对不上本机现存的那份 bundle**（本次亲自复测，以下均为 0 基绝对偏移）：

| 正文引用 | 正文声称的内容 | 本机该偏移处**实际**是什么 |
|---|---|---|
| `main.js @字节 2669222`，文件总长 2672258 | `requestSingleInstanceLock()` + `second-instance` | 一段 provider 排序逻辑（`...e.providerType!=='custom'...`）；**真正的锁在 `@2775215`** |
| `main.js @字节 1723626` | HttpService 的 `EADDRINUSE` 分支 | 一段 bigint/PRNG（`this.aa^this.aa>>33n`）；**真正的 `EADDRINUSE` 在 `@1797389`** |
| `main.js @字节 2643012` | 删账号 IPC（`set('myWxid','')`） | `resolveDbStoragePath(...)`；**真正的删账号 IPC 在 `@2748671` 附近** |
| `main.js @字节 2618924` | fork worker 的 env | zip 解包代码（`Cannot pipe without source`）；**真正的 worker fork 在 `@2588722`** |

- 本机 `analysis/weflow620/asar-src/dist-electron/main.js` 只有一份，长度 **2,778,312 B**，与正文自述的 **2,672,258 B** 不符；全库也找不到 2.67 MB 的那份（`analysis/` + `tmp/` 全扫，2.5–3.0 MB 的 `.js` 只有 4 个）。→ 正文的偏移大概来自**当时另一份抽取产物**（或不同的偏移基准）。
- **好消息**：偏移对不上，但**正文引用的代码内容全部复现**（锁的三行、删账号的 8 个 `set`、`WEFLOW_WORKER` 门控、`EADDRINUSE` 分支都与本机现存 bundle 逐字一致）。所以**结论不受影响，受影响的只是"按偏移回查"这条复核路径**。
- **本附录的偏移全部是本次实测、可复现的**，且同时给出了待搜字符串——建议以字符串为准，别用偏移。

#### A.6.5 未做的其它事

- 没有从 GitHub 取 6.3.2 的上游源码做对照（只用本机实装产物）；上游 `main` 分支与随包发布的 6.3.2 **不保证一致**。
- 没有用反编译器的 AST 归一化做"语义级 diff"；6.2.0↔6.3.2 的等价性判断依据是"关键代码段逐字比对 + 关键字计数表 + 标识符计数表 + 抽样窗口命中率"，属**结构性证据**，不是形式化证明。
- 没有把活配置文件的写入**归因到具体进程**（只能确定：6.3.2 于 2026-10-04 22:28 安装，配置文件 mtime 为同日 23:27:30，之后没有再动过）。
- 没有审计 `WeFlow-cache-maps.json`（100,443 B）的内容；没有核对 `%APPDATA%\weflow` 之外的落盘位置（如 `D:\xwechat_files` 的 ACL）。
