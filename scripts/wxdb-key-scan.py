#!/usr/bin/env python3
"""从运行中的微信进程内存里取出 SQLCipher 数据库密钥（Windows / WeChat 4.x）。

做法：扫描目标进程所有可读内存区，收集 64 位十六进制候选串，逐个用
scripts/wechat_db_reader/db_crypto.verify_key 验证，第一个通过的就是密钥。

用法：
    python scripts/wxdb-key-scan.py --db D:\\xwechat_files\\wxid_s3178hwvzsl922_9e02\\db_storage\\message\\message_0.db
    python scripts/wxdb-key-scan.py --db ... --save-env CYBERBOSS_WECHAT_DB_KEY_AZZY
"""
from __future__ import annotations

import argparse
import ctypes
import re
import sys
from ctypes import wintypes
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
from wechat_db_reader import db_crypto  # noqa: E402

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_VM_READ = 0x0010
MEM_COMMIT = 0x1000
PAGE_NOACCESS = 0x01
PAGE_GUARD = 0x100


class MEMORY_BASIC_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BaseAddress", ctypes.c_void_p),
        ("AllocationBase", ctypes.c_void_p),
        ("AllocationProtect", wintypes.DWORD),
        ("RegionSize", ctypes.c_size_t),
        ("State", wintypes.DWORD),
        ("Protect", wintypes.DWORD),
        ("Type", wintypes.DWORD),
    ]


kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel32.VirtualQueryEx.restype = ctypes.c_size_t
kernel32.VirtualQueryEx.argtypes = [wintypes.HANDLE, ctypes.c_void_p,
                                    ctypes.POINTER(MEMORY_BASIC_INFORMATION), ctypes.c_size_t]
kernel32.ReadProcessMemory.restype = wintypes.BOOL
kernel32.ReadProcessMemory.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p,
                                       ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

HEX64 = re.compile(rb"(?<![0-9a-fA-F])([0-9a-fA-F]{64})(?![0-9a-fA-F])")


def wechat_pid() -> int:
    import subprocess
    out = subprocess.run(["powershell", "-NoProfile", "-Command",
                          "(Get-Process Weixin,WeChat -ErrorAction SilentlyContinue | Sort-Object WorkingSet64 -Descending | Select-Object -First 1).Id"],
                         capture_output=True, text=True)
    text = out.stdout.strip()
    return int(text) if text.isdigit() else 0


def iter_regions(handle):
    address = 0
    mbi = MEMORY_BASIC_INFORMATION()
    while kernel32.VirtualQueryEx(handle, ctypes.c_void_p(address), ctypes.byref(mbi), ctypes.sizeof(mbi)):
        base = mbi.BaseAddress or 0
        size = int(mbi.RegionSize)
        private_only = int(mbi.Type) == 0x20000  # MEM_PRIVATE：密钥只会在堆/匿名页
        if (mbi.State == MEM_COMMIT and private_only and not (mbi.Protect & PAGE_NOACCESS)
                and not (mbi.Protect & PAGE_GUARD) and size):
            yield base, size
        address = base + size
        if address > 0x7FFFFFFFFFFF:
            break


def read_region(handle, base: int, size: int, budget: int) -> bytes:
    size = min(size, budget)
    buffer = ctypes.create_string_buffer(size)
    got = ctypes.c_size_t(0)
    if kernel32.ReadProcessMemory(handle, ctypes.c_void_p(base), buffer, size, ctypes.byref(got)):
        return buffer.raw[: got.value]
    chunk = 64 * 1024
    out = bytearray()
    for offset in range(0, size, chunk):
        piece = ctypes.create_string_buffer(min(chunk, size - offset))
        if kernel32.ReadProcessMemory(handle, ctypes.c_void_p(base + offset), piece,
                                      len(piece), ctypes.byref(got)):
            out.extend(piece.raw[: got.value])
    return bytes(out)


def scan(pid: int, db: Path, max_mb: int) -> str:
    handle = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not handle:
        raise SystemExit(f"无法打开进程 {pid}：{ctypes.get_last_error()}（需要管理员权限）")
    budget = max_mb * 1024 * 1024
    seen = set()
    scanned = 0
    try:
        for base, size in iter_regions(handle):
            if scanned > budget:
                break
            data = read_region(handle, base, size, budget - scanned)
            scanned += len(data)
            for match in HEX64.finditer(data):
                candidate = match.group(1).decode("ascii").lower()
                if candidate in seen:
                    continue
                seen.add(candidate)
                try:
                    if db_crypto.verify_key(db_crypto.parse_key(candidate), db):
                        print(f"找到密钥：{candidate}（已扫描 {scanned // (1024*1024)} MB，候选 {len(seen)} 个）",
                              file=sys.stderr)
                        return candidate
                except Exception:
                    continue
    finally:
        kernel32.CloseHandle(handle)
    raise SystemExit(f"未找到密钥：扫描 {scanned // (1024*1024)} MB，候选 {len(seen)} 个")


def scan_near_salt(pid: int, db: Path, max_mb: int) -> str:
    """SQLCipher 的 salt 是库文件前 16 字节；WCDB 把 salt 和 key 放在同一结构里，
    先在内存里搜 salt，再在命中点附近的窗口里试 32 字节密钥。"""
    salt = db.read_bytes()[:16]
    if salt == b"SQLite format 3\x00":
        raise SystemExit("这个库没有加密（明文 SQLite）")
    handle = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not handle:
        raise SystemExit(f"无法打开进程 {pid}：{ctypes.get_last_error()}")
    budget = max_mb * 1024 * 1024
    scanned = 0
    tried = 0
    try:
        for base, size in iter_regions(handle):
            if scanned > budget:
                break
            data = read_region(handle, base, size, budget - scanned)
            scanned += len(data)
            start = 0
            while True:
                pos = data.find(salt, start)
                if pos < 0:
                    break
                start = pos + 1
                low = max(0, pos - 96)
                high = min(len(data), pos + 128)
                window = data[low:high]
                for offset in range(0, len(window) - 32 + 1, 4):
                    candidate = window[offset: offset + 32]
                    tried += 1
                    try:
                        if db_crypto.verify_key(candidate, db):
                            key_hex = candidate.hex()
                            print(f"找到密钥：{key_hex}（salt 候选 {tried} 个，扫描 {scanned // (1024*1024)} MB）",
                                  file=sys.stderr)
                            return key_hex
                    except Exception:
                        continue
    finally:
        kernel32.CloseHandle(handle)
    raise SystemExit(f"未找到密钥：扫描 {scanned // (1024*1024)} MB，salt 附近候选 {tried} 个")


def save_env(name: str, key: str) -> None:
    env_path = ROOT / ".env"
    lines = env_path.read_text(encoding="utf-8").splitlines() if env_path.exists() else []
    lines = [line for line in lines if not line.startswith(name + "=")]
    lines.append(f"{name}={key}")
    env_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"已写入 .env：{name}")


def main(argv):
    parser = argparse.ArgumentParser(description="从微信进程内存提取 SQLCipher 密钥")
    parser.add_argument("--db", required=True, help="该账号任意一个加密 .db 文件")
    parser.add_argument("--pid", type=int, default=0)
    parser.add_argument("--max-mb", type=int, default=4096)
    parser.add_argument("--save-env", help="找到后写入 .env 的变量名")
    parser.add_argument("--mode", choices=("hex", "salt"), default="salt",
                        help="hex：内存里的 64 位十六进制串；salt：库头 salt 附近试 32 字节密钥")
    args = parser.parse_args(argv)
    db = Path(args.db)
    if not db.exists():
        raise SystemExit(f"数据库不存在：{db}")
    pid = args.pid or wechat_pid()
    if not pid:
        raise SystemExit("没有找到运行中的微信进程（Weixin.exe）")
    key = scan_near_salt(pid, db, args.max_mb) if args.mode == "salt" else scan(pid, db, args.max_mb)
    print(key)
    if args.save_env:
        save_env(args.save_env, key)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
