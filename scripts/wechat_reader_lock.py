#!/usr/bin/env python3
"""谁在服务这份明文快照缓存：单实例登记，以及陈旧兄弟进程的回收。

为什么需要它
------------
明文快照缓存（``<cache_dir>/session.db``、``message_0.db`` …）是**一次一个
进程的独占资源**：Windows 下被打开的文件无法被覆盖，所以
``DecryptCache.ensure()`` 只能先关掉自己的连接再 ``os.replace``。同一个缓存
目录上只要出现两个服务进程，双方都会在 replace 上撞 ``WinError 5``，然后各自
按兜底降级沿用**旧快照**——谁都不再变新。实测（2026-10-13）：缓存文件的
mtime 停在 00:48，而源库 17:29 还在写；机器人读的是一份冻结的库，于是
``delivered`` 不再上涨——"不回复"就是这么来的。

worker（``src/integrations/wechat-db/worker.js``）只认得它自己 spawn 的那一个
子进程；更早启动、后来失去跟踪的兄弟它看不见。所以"同一缓存目录同时只有一个
服务进程"这条不变量由读库进程自己守：

* 每个 ``--serve`` 进程启动时把自己的 pid / 父 pid / 可执行文件 / 脚本名 /
  启动时刻写进 ``<cache_dir>/.reader-lock.json``（临时文件 + 原子替换）；
* 启动时按登记处置上一个持有者：
    - 登记读不出来、持有者已消失、pid 被复用到别的程序上、登记的是别的脚本
      → **接管**（不杀任何进程，只把登记改写成本进程）；
    - 持有者活着，且**与本进程同一个父进程**（同一个机器人的上一代 reader），
      或它的**父进程已经不在了**（没人再要它）→ **回收**它再接管；
    - 持有者活着且父进程也活着、但不是我们的父（另一个检出的机器人、正在跑的
      探针进程）→ **不杀**，记一行告警后照常服务。互杀会让两边来回重启，
      比共享缓存更糟。登记仍然刷新成本进程：下一代 spawn 才看得见我们。

只有 ``--serve`` 参与登记与回收：一次性调用（``--chat``，探针与计时脚本）
保持今天的行为——不写登记，也不杀任何进程。

登记文件是**建议性**的：它记录"最近一个服务进程是谁"，不是互斥量。进程被
TerminateProcess 杀掉时不会留下清理机会，所以陈旧登记是常态而不是异常；上面
的判定规则就是为它准备的。
"""

from __future__ import annotations

import json
import os
import signal
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional

LOCK_VERSION = 1
LOCK_NAME = ".reader-lock.json"
REAP_ENV = "CYBERBOSS_WECHAT_DB_READER_REAP"
REAP_ATTEMPTS = 3
REAP_WAIT_SECONDS = 2.0


@dataclass(frozen=True)
class ProcessInfo:
    """toolhelp / procfs 里的一行：pid、可执行文件名（小写）、父 pid。"""

    pid: int
    exe: str
    parent_pid: int


# ── 进程表 ───────────────────────────────────────────────────────────

def snapshot_processes() -> dict[int, ProcessInfo]:
    """当前进程表；拿不到就返回空（调用方按"未知"降级，不猜）。"""
    try:
        if os.name == "nt":
            return _snapshot_windows()
        return _snapshot_posix()
    except Exception:  # noqa: BLE001 —— 枚举失败只应降级，不应拖垮读库
        return {}


def _snapshot_windows() -> dict[int, ProcessInfo]:
    import ctypes
    from ctypes import wintypes

    TH32CS_SNAPPROCESS = 0x00000002
    MAX_PATH_W = 260
    INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", ctypes.c_wchar * MAX_PATH_W),
        ]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.Process32FirstW.argtypes = [
        wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)
    ]
    kernel32.Process32NextW.argtypes = [
        wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)
    ]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

    snapshot = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snapshot or snapshot == INVALID_HANDLE_VALUE:
        return {}
    table: dict[int, ProcessInfo] = {}
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        ok = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
        while ok:
            pid = int(entry.th32ProcessID)
            table[pid] = ProcessInfo(
                pid=pid,
                exe=str(entry.szExeFile).lower(),
                parent_pid=int(entry.th32ParentProcessID),
            )
            ok = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snapshot)
    return table


def _snapshot_posix() -> dict[int, ProcessInfo]:
    table: dict[int, ProcessInfo] = {}
    proc = Path("/proc")
    if not proc.is_dir():
        return table
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat = (entry / "stat").read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        # comm 里可能有空格和括号，最后一个 ')' 之后才是状态与父 pid。
        tail = stat.rsplit(")", 1)[-1].split()
        if len(tail) < 2:
            continue
        try:
            exe = Path(os.readlink(entry / "exe")).name
        except OSError:
            exe = ""
        pid = int(entry.name)
        table[pid] = ProcessInfo(pid=pid, exe=exe.lower(), parent_pid=int(tail[1]))
    return table


def terminate(pid: int, *, wait_seconds: float = REAP_WAIT_SECONDS) -> bool:
    """尽力结束一个**已被 plan 判定过**的进程，并等它真的离开进程表。"""
    if pid <= 0 or pid == os.getpid():
        return False
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        PROCESS_TERMINATE = 0x0001
        SYNCHRONIZE = 0x00100000
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel32.OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, False, pid)
        if not handle:
            return False
        try:
            ok = bool(kernel32.TerminateProcess(handle, 1))
            kernel32.WaitForSingleObject(handle, int(max(0.0, wait_seconds) * 1000))
            return ok
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        return False
    deadline = time.monotonic() + max(0.0, wait_seconds)
    while time.monotonic() < deadline:
        if pid not in snapshot_processes():
            return True
        time.sleep(0.05)
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass
    return True


# ── 登记文件 ─────────────────────────────────────────────────────────

def lock_path(cache_dir: Path) -> Path:
    return Path(cache_dir) / LOCK_NAME


def read_lock(cache_dir: Path) -> Optional[dict]:
    """登记内容；读不出来/不是 JSON/结构不对都当作"没有登记"。"""
    try:
        raw = lock_path(cache_dir).read_text(encoding="utf-8")
    except OSError:
        return None
    try:
        payload = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(payload, dict):
        return None
    try:
        payload["pid"] = int(payload.get("pid"))
    except (TypeError, ValueError):
        return None
    return payload


def write_lock(cache_dir: Path, payload: dict) -> bool:
    """原子写出登记（同目录临时文件 + os.replace）。"""
    path = lock_path(cache_dir)
    temporary = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        temporary.write_text(
            json.dumps(payload, ensure_ascii=False), encoding="utf-8"
        )
        os.replace(temporary, path)
        return True
    except OSError:
        try:
            temporary.unlink()
        except OSError:
            pass
        return False


def is_our_python(info: ProcessInfo, self_exe: str) -> bool:
    """这个 pid 现在还是不是一个 python 解释器？

    pid 会被复用，所以"登记里的 pid 还活着"不等于"那个 reader 还活着"。这一
    条是回收的安全闸：只有它过了，才允许对那个 pid 动杀心。
    """
    name = info.exe.lower()
    return bool(name) and (name == self_exe.lower() or name.startswith("python"))


def plan_for(
    holder: Optional[dict],
    *,
    self_pid: int,
    self_parent_pid: int,
    procs: dict[int, ProcessInfo],
    self_exe: str,
    script: str,
) -> dict:
    """纯函数：上一个持有者该怎么处置。返回 ``{"action", "reason"}``。

    action ∈ {none, takeover, reap, cooperate}；只有 ``reap`` 会杀进程。
    """
    if not holder:
        return {"action": "takeover", "reason": "no-holder"}
    pid = int(holder["pid"])
    if pid == self_pid:
        return {"action": "none", "reason": "self"}
    info = procs.get(pid)
    if info is None:
        return {"action": "takeover", "reason": f"holder-gone(pid={pid})"}
    if not is_our_python(info, self_exe):
        return {"action": "takeover", "reason": f"pid-reused-by({info.exe})"}
    recorded = str(holder.get("script") or "")
    if recorded and Path(recorded).name != Path(script).name:
        return {"action": "takeover", "reason": f"other-script({recorded})"}
    parent = int(info.parent_pid)
    if parent and parent == self_parent_pid:
        return {"action": "reap", "reason": f"sibling-same-owner(parent={parent})"}
    if parent == 0 or parent not in procs:
        return {"action": "reap", "reason": f"owner-gone(parent={parent})"}
    return {"action": "cooperate", "reason": f"live-other-owner(parent={parent})"}


def _reap_enabled_from_env() -> bool:
    raw = str(os.environ.get(REAP_ENV, "")).strip().lower()
    return raw not in {"0", "false", "off", "no"}


class ReaderLock:
    """本进程的登记句柄。``touch()`` 是心跳（更新 mtime），``release()`` 摘牌。"""

    def __init__(self, cache_dir: Path, info: Optional[dict], action: str,
                 reason: str, reaped_pid: Optional[int] = None):
        self.cache_dir = Path(cache_dir)
        self.info = info or {}
        self.action = action
        self.reason = reason
        self.reaped_pid = reaped_pid

    def touch(self) -> None:
        if self.action == "unavailable":
            return
        try:
            os.utime(lock_path(self.cache_dir), None)
        except OSError:
            pass

    def release(self) -> None:
        """摘牌——但只摘自己那块。别人接过去了就让它留着。"""
        if self.action == "unavailable" or not self.info:
            return
        current = read_lock(self.cache_dir)
        if current and current.get("pid") != self.info.get("pid"):
            return
        try:
            lock_path(self.cache_dir).unlink()
        except OSError:
            pass


def acquire(
    cache_dir: Path,
    *,
    script: str,
    log: Optional[Callable[[str], None]] = None,
    self_pid: Optional[int] = None,
    self_parent_pid: Optional[int] = None,
    procs: Optional[dict[int, ProcessInfo]] = None,
    reap_enabled: Optional[bool] = None,
    attempts: int = REAP_ATTEMPTS,
) -> ReaderLock:
    """登记本进程；必要时先按 ``plan_for`` 回收上一个持有者。

    这个函数**不抛异常**：登记出问题只降级成"没有登记"，读库照常服务。
    """
    say = log or (lambda message: None)
    cache_dir = Path(cache_dir)
    self_pid = int(self_pid if self_pid is not None else os.getpid())
    self_parent_pid = int(
        self_parent_pid if self_parent_pid is not None else os.getppid()
    )
    self_exe = Path(sys.executable or "python").name.lower()
    if reap_enabled is None:
        reap_enabled = _reap_enabled_from_env()

    def table() -> dict[int, ProcessInfo]:
        return procs if procs is not None else snapshot_processes()

    action = "takeover"
    reason = "no-holder"
    reaped_pid: Optional[int] = None
    for attempt in range(max(1, attempts)):
        holder = read_lock(cache_dir)
        plan = plan_for(
            holder,
            self_pid=self_pid,
            self_parent_pid=self_parent_pid,
            procs=table(),
            self_exe=self_exe,
            script=script,
        )
        action, reason = plan["action"], plan["reason"]
        if action == "none":
            break
        if action == "reap" and not reap_enabled:
            action = "takeover"
            reason = f"{plan['reason']}; reap disabled by {REAP_ENV}"
        elif action == "reap":
            target = int(holder["pid"])
            # 杀之前再看一眼：目标必须仍然是"一个 python 进程"。
            info = table().get(target)
            if info is None:
                action, reason = "takeover", "holder-gone-while-deciding"
            elif not is_our_python(info, self_exe):
                action, reason = "takeover", f"holder-changed({info.exe})"
            elif terminate(target):
                reaped_pid = target
                say(f"reaped leftover reader pid={target} ({reason})")
                # 句柄释放有个瞬间：等它离开进程表再改写登记。
                deadline = time.monotonic() + REAP_WAIT_SECONDS
                while time.monotonic() < deadline:
                    if target not in table():
                        break
                    time.sleep(0.05)
            else:
                # 收不掉就如实说"在共享"，并把登记写成自己的：下一代再收它。
                action = "cooperate"
                reason = f"leftover-would-not-stop(pid={target})"
                say(
                    f"leftover reader pid={target} would not stop ({plan['reason']}); "
                    "sharing the cache with it"
                )
        # takeover / reap / cooperate 都刷新登记：谁是"最近一个服务进程"。
        info = {
            "version": LOCK_VERSION,
            "pid": self_pid,
            "parentPid": self_parent_pid,
            "exe": self_exe,
            "script": Path(script).name,
            "cacheDir": str(cache_dir),
            "startedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        if not write_lock(cache_dir, info):
            return ReaderLock(
                cache_dir, None, "unavailable",
                "cache dir is not writable", reaped_pid,
            )
        # 竞态收尾：写出后又有人抢先登记？再判一轮（最多 attempts 次）。
        confirmed = read_lock(cache_dir)
        if confirmed and confirmed.get("pid") == self_pid:
            break
        if attempt >= attempts - 1:
            action, reason = "cooperate", "lost-the-registry-race"
            break
    if reaped_pid is not None:
        say(f"reader lock taken over after reaping (pid={self_pid})")
    if action == "cooperate":
        say(
            "another live reader owns this cache dir "
            f"({reason}); serving alongside it — two readers on one snapshot cache "
            "degrade into stale copies"
        )
    return ReaderLock(cache_dir, read_lock(cache_dir) or {}, action, reason, reaped_pid)
