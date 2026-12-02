# coding=utf-8
"""One-shot 抖音 share-link fetch built on DouYin_Spider.

kukutool used an anonymous parsing service; this tool talks to Douyin itself and
therefore needs a logged-in cookie in .env (DY_COOKIES, must contain UIFID).

usage:
  python dy_fetch.py "<share text or https://v.douyin.com/...>" --out <dir> [--mode media|media-video|media-image|all] [--json <file>]

exit 0 prints a JSON summary on stdout.
"""
import argparse
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from dy_apis.douyin_api import DouyinAPI  # noqa: E402
from utils.common_util import init  # noqa: E402
from utils.data_util import handle_work_info, download_work  # noqa: E402


def extract_url(text: str) -> str:
    match = re.search(r"https?://[^\s]+", text or "")
    if not match:
        raise SystemExit("no URL found in the share text")
    return match.group(0).rstrip("，。,.）)")


def resolve_share_url(url: str) -> str:
    """v.douyin.com/xxxx is a redirect; upstream only parses /video/<id> forms."""
    if "v.douyin.com" not in url and "iesdouyin.com/share" not in url:
        return url
    try:
        from curl_cffi import requests as cffi_requests
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(f"curl_cffi is required to resolve short links: {exc}")
    response = cffi_requests.get(url, impersonate="chrome", allow_redirects=True, timeout=20)
    final = str(getattr(response, "url", "") or "")
    if not re.search(r"/(?:video|note|slides)/\d+", final):
        raise SystemExit(f"share link did not resolve to a work URL: {final[:160]}")
    return final


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("text", help="share text or URL")
    parser.add_argument("--out", required=True, help="output directory")
    parser.add_argument("--mode", default="media",
                        choices=["media", "media-video", "media-image", "all"])
    parser.add_argument("--json", default="", help="write the parsed work info here")
    args = parser.parse_args()

    url = resolve_share_url(extract_url(args.text))
    cookies, _ = init()
    api = DouyinAPI()
    payload = api.get_work_info(cookies, url)
    detail = payload.get("aweme_detail") if isinstance(payload, dict) else None
    if not detail:
        raise SystemExit("douyin returned no aweme_detail (cookie/login or risk control?)")

    work_info = handle_work_info(detail)
    os.makedirs(args.out, exist_ok=True)
    if args.json:
        with open(args.json, "w", encoding="utf-8") as handle:
            json.dump(work_info, handle, ensure_ascii=False, indent=2)
    download_work(work_info, args.out, args.mode)

    files = []
    for base, _dirs, names in os.walk(args.out):
        for name in names:
            files.append(os.path.join(base, name))
    summary = {
        "work_id": work_info.get("work_id"),
        "title": work_info.get("title"),
        "nickname": work_info.get("nickname"),
        "out": os.path.abspath(args.out),
        "files": files[:50],
        "file_count": len(files),
    }
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
