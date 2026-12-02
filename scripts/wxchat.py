#!/usr/bin/env python3
"""wxchat — 让任意 Agent（Claude Code / Codex / DSH）读取微信单聊/群聊的文字与图片。

用法示例：
    python scripts/wxchat.py --chat wxid_6r2qv9w2hgth22 --limit 50
    python scripts/wxchat.py --chat wxid_6r2qv9w2hgth22 --limit 50 --format md --images-dir tmp/wxchat
    python scripts/wxchat.py --chat wxid_6r2qv9w2hgth22 --format json

设计：数据库解密复用 scripts/wechat-db-inbox-read.py（子进程取 JSON），
图片用同一个文件的 MediaResolver 解密 .dat 到缓存并复制到 --images-dir。
所有默认值从仓库根 .env 读取：CYBERBOSS_WECHAT_DB_KEY / CYBERBOSS_WECHAT_DB_DATA_DIR /
CYBERBOSS_WECHAT_DB_WXID。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
READER = ROOT / "scripts" / "wechat-db-inbox-read.py"
IMAGE_UIN = Path(r"D:\cyberboss-data\wxchat-image-uin.json")


def load_env() -> dict:
    env = {}
    path = ROOT / ".env"
    if not path.exists():
        return env
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        env[key.strip()] = value.strip().strip('"').strip("'")
    return env


def find_account_dir(data_dir: Path, wxid: str) -> Path:
    for entry in data_dir.iterdir():
        if entry.is_dir() and entry.name.startswith(wxid + "_"):
            return entry
    raise SystemExit(f"找不到账号目录：{data_dir}/{wxid}_*")


def load_reader_module():
    spec = importlib.util.spec_from_file_location("wechat_dbi_reader", READER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_reader(chat: str, limit: int, key: str, data_dir: str, wxid: str, cache_dir: str) -> dict:
    cmd = [sys.executable, str(READER), "--chat", chat, "--limit", str(limit),
           "--key", key, "--data-dir", data_dir, "--wxid", wxid, "--cache-dir", cache_dir]
    aes_key, xor_key = image_key_for(wxid)
    if aes_key:
        cmd += ["--image-key", aes_key, "--image-xor-key", str(xor_key)]
    result = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if result.returncode != 0:
        raise SystemExit(f"读取失败：{result.stderr.strip()[-500:]}")
    payload = result.stdout.strip().splitlines()[-1]
    return json.loads(payload)


def image_md5(message: dict) -> str:
    """从 imageSource 里取出 32 位 md5：兼容 xxx.dat / xxx_h.dat / 已解密的 xxx.png。"""
    import re as _re
    source = (message.get("imageSource") or "").strip()
    match = _re.search(r"([0-9a-fA-F]{32})", source)
    return match.group(1).lower() if match else ""


def image_key_for(wxid: str) -> tuple:
    """(aes_key, xor_key)。uin 由 wxchat-image-key-recover.py 恢复；没有记录时返回 ("", -1)，
    读取器仍会尝试从 kvcomm 派生。"""
    import hashlib
    try:
        uin = int(json.loads(IMAGE_UIN.read_text(encoding="utf-8"))[wxid])
    except (OSError, ValueError, KeyError):
        return "", -1
    return hashlib.md5(f"{uin}{wxid}".encode("utf-8")).hexdigest()[:16], uin & 0xFF


def export_images(snapshot: dict, images_dir: Path, data_dir: Path, wxid: str,
                  cache_dir: Path, key: str) -> dict:
    module = load_reader_module()
    account_dir = find_account_dir(data_dir, wxid)
    resolver = module.MediaResolver(account_dir, cache_dir, *image_key_for(wxid))
    chat = snapshot.get("chatUsername") or snapshot.get("talker") or ""
    wanted = [m for m in snapshot.get("messages", []) if m.get("kind") == "image"]
    if not wanted:
        return {}
    images_dir.mkdir(parents=True, exist_ok=True)
    exported = {}
    for message in wanted:
        md5 = image_md5(message)
        if not md5:
            # 不猜图: 宁可缺失也不能配错。读取器把真实原因写在消息正文里。
            message["imageError"] = (message.get("text") or "读取器未能解出该图片") + \
                f"（若全部缺失，运行 scripts/wxchat-image-key-recover.py --wxid {wxid}）"
            continue
        path, reason = resolver.resolve_image(md5, chat, int(message.get("timestamp") or 0))
        if not path:
            message["imageError"] = reason or "无法解密"
            continue
        source = Path(path)
        stamp = (message.get("receivedAt") or "").replace(":", "").replace("+", "_").replace("T", "_")
        target = images_dir / f"{stamp}_{md5}{source.suffix.lower() or '.jpg'}"
        if source.resolve() != target.resolve():
            shutil.copy2(source, target)
        exported[md5] = {"path": str(target), "quality": message.get("imageQuality", "")}
        message["imageFile"] = str(target)
    return exported


def render_markdown(snapshot: dict) -> str:
    title = snapshot.get("displayName") or snapshot.get("chat") or ""
    lines = [f"# {title} ({snapshot.get('chatUsername', '')})", ""]
    for message in snapshot.get("messages", []):
        when = (message.get("receivedAt") or "").replace("T", " ")[:19]
        who = "我" if message.get("direction") == "outgoing" else "对方"
        kind = message.get("kind")
        if kind == "image":
            path = message.get("imageFile") or ""
            body = f"![图片]({path})" if path else f"[图片缺失: {message.get('imageError', '')}]"
        elif kind == "text":
            body = (message.get("text") or "").strip()
        else:
            raw = (message.get("text") or message.get("title") or kind or "").strip()
            if raw.startswith("<?xml") or raw.startswith("<msg") or raw.startswith("<sysmsg"):
                import re as _re
                found = _re.search(r"<content>(.*?)</content>", raw, _re.S)
                label = _re.search(r"<sysmsg type=\"(\w+)\"", raw)
                raw = (found.group(1) if found else "") or (label.group(1) if label else "系统消息")
            body = raw
        body = body.replace("\n", "\n  ")
        lines.append(f"- **{when}** {who}: {body}")
    return "\n".join(lines) + "\n"


def main(argv: list[str]) -> int:
    env = load_env()
    parser = argparse.ArgumentParser(description="读取微信会话（文字 + 图片）供 Agent 使用")
    parser.add_argument("--chat", required=True, help="wxid 或群 ID，例如 wxid_6r2qv9w2hgth22")
    parser.add_argument("--limit", type=int, default=50, help="条数，1-500，默认 50")
    parser.add_argument("--format", choices=("md", "json"), default="md")
    parser.add_argument("--images-dir", help="导出解密后的图片目录")
    parser.add_argument("--since", help="只保留该时间之后的消息（ISO 或 YYYY-MM-DD）")
    parser.add_argument("--account", choices=("ally", "azzy"), default="ally",
                        help="读取哪个账号的库：ally（默认）或 azzy")
    parser.add_argument("--key", help="覆盖账号密钥")
    parser.add_argument("--data-dir", default=env.get("CYBERBOSS_WECHAT_DB_DATA_DIR", r"D:\\xwechat_files"))
    parser.add_argument("--wxid", help="覆盖账号 wxid")
    parser.add_argument("--cache-dir", help="覆盖解密缓存目录")
    args = parser.parse_args(argv)
    presets = {
        "ally": {"wxid": env.get("CYBERBOSS_WECHAT_DB_WXID", "wxid_ty69l7hjiqt012"),
                 "key": env.get("CYBERBOSS_WECHAT_DB_KEY", ""),
                 "cache": env.get("CYBERBOSS_WECHAT_DB_CACHE_DIR", r"D:\\cyberboss-data\\wechat-db-cache-wxchat")},
        "azzy": {"wxid": env.get("CYBERBOSS_WECHAT_DB_WXID_AZZY", "wxid_s3178hwvzsl922"),
                 "key": env.get("CYBERBOSS_WECHAT_DB_KEY_AZZY", ""),
                 "cache": env.get("CYBERBOSS_WECHAT_DB_CACHE_DIR_AZZY", r"D:\\cyberboss-data\\wechat-db-cache-wxchat-azzy")},
    }
    preset = presets[args.account]
    args.wxid = args.wxid or preset["wxid"]
    args.key = args.key or preset["key"]
    args.cache_dir = args.cache_dir or preset["cache"]
    if not args.key:
        raise SystemExit(f"缺少 {args.account} 账号的数据库密钥：在 .env 设置 "
                         f"{'CYBERBOSS_WECHAT_DB_KEY' if args.account == 'ally' else 'CYBERBOSS_WECHAT_DB_KEY_AZZY'}，"
                         "或用 scripts/wxdb-key-scan.py 提取后传 --key")
    if not args.images_dir:
        args.images_dir = str(ROOT / "tmp" / "wxchat-images" / args.chat.replace("@", "_").replace("/", "_"))
    limit = max(1, min(500, args.limit))
    snapshot = run_reader(args.chat, limit, args.key, args.data_dir, args.wxid, args.cache_dir)
    if args.since:
        snapshot["messages"] = [m for m in snapshot.get("messages", [])
                                if (m.get("receivedAt") or "") >= args.since]
    exported = export_images(snapshot, Path(args.images_dir), Path(args.data_dir), args.wxid,
                             Path(args.cache_dir), args.key)
    if args.format == "json":
        snapshot["mediaFiles"] = exported
        print(json.dumps(snapshot, ensure_ascii=False, indent=2))
    else:
        print(render_markdown(snapshot))
        if exported:
            print(f"\n图片目录：{args.images_dir}（{len(exported)} 张）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
