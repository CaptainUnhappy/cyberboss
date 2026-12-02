#!/usr/bin/env python3
"""从本账号自己的 .dat 图片反推图片密钥所需的 uin（离线计算，只读微信目录）。

原理（见 wechat-db-inbox-read.py）: aes_key = md5(f"{uin}{wxid}")[:16], xor_key = uin & 0xFF。
JPEG 以 FF D9 结尾 -> 先得到 xor_key，再穷举 uin 的高 24 位，用 AES 首块的图片文件头验证。
结果写到仓库外的 D:\\cyberboss-data\\wxchat-image-uin.json，供 wxchat.py 使用。

    python scripts/wxchat-image-key-recover.py --wxid wxid_xxx
"""
import argparse, collections, hashlib, json, sys, time
from pathlib import Path
from Crypto.Cipher import AES

STORE = Path(r"D:\cyberboss-data\wxchat-image-uin.json")
HEADS = (b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--wxid", required=True)
    ap.add_argument("--data-dir", default=r"D:\xwechat_files")
    a = ap.parse_args()
    acc = next(p for p in Path(a.data_dir).iterdir() if p.is_dir() and p.name.startswith(a.wxid + "_"))
    files = sorted((acc / "msg" / "attach").glob("*/*/Img/*_t.dat"),
                   key=lambda p: p.stat().st_mtime, reverse=True)[:200]
    votes, blocks = collections.Counter(), []
    for f in files:
        d = f.read_bytes()
        if d[:6] != b"\x07\x08V2\x08\x07" or len(d) < 40:
            continue
        x = d[-2] ^ 0xFF
        if d[-1] ^ 0xD9 == x:
            votes[x] += 1
        blocks.append(d[15:31])
    if not votes:
        sys.exit("无法从缩略图推断 xor 字节")
    low, n = votes.most_common(1)[0]
    print(f"样本 {len(blocks)} 个缩略图, xor 字节一致 {n} 个", flush=True)
    block, others = blocks[0], blocks[1:6]
    wx, t0 = a.wxid.encode(), time.time()
    for high in range(1 << 24):
        uin = (high << 8) | low
        key = hashlib.md5(str(uin).encode() + wx).hexdigest()[:16].encode()
        c = AES.new(key, AES.MODE_ECB)
        if c.decrypt(block).startswith(HEADS):
            ok = sum(c.decrypt(b).startswith(HEADS) for b in others)
            if ok >= max(1, len(others) - 1):
                data = json.loads(STORE.read_text(encoding="utf-8")) if STORE.exists() else {}
                data[a.wxid] = uin
                STORE.parent.mkdir(parents=True, exist_ok=True)
                STORE.write_text(json.dumps(data), encoding="utf-8")
                print(f"找到, 复核 {ok}/{len(others)} 通过, 用时 {time.time() - t0:.0f}s, 已保存到 {STORE}")
                return
        if high and high % 2_000_000 == 0:
            print(f"  已试 {high:,} / {1 << 24:,}", flush=True)
    sys.exit("穷举完毕未找到: 密钥派生方式可能已改变")


if __name__ == "__main__":
    main()
