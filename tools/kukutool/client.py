#!/usr/bin/env python3
"""KuKuTool's current web protocol, verified on 2026-11-02.

Usage:
    python3 client.py 'https://v.douyin.com/RiStCD3jvPw/'
    python3 client.py 'share text containing a link' --download video.mp4

Public frontend references:
  https://dy.kukutool.com/
  /_next/static/chunks/7172-4f1c131146a8866c.js
  /_next/static/chunks/3052.d5d4d13b7c6289dd.js
"""
from __future__ import annotations

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
import time
from urllib.parse import urlsplit
import zipfile

import requests
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.padding import PKCS7


BASE_URL = "https://dy.kukutool.com"
AUTH_PATH = "/api/auth-970b03"
FIELDS = {"key": "k_970b03", "seed": "s_970b03", "payload": "p_970b03",
          "iv": "i_970b03", "version": "r_970b03"}
# This is the shared response decoding string published in the site's JS.
RESPONSE_KEY = b"12345678901234567890123456789013"
TRANSLATION = str.maketrans(
    "ZYXABCDEFGHIJKLMNOPQRSTUVWzyxabcdefghijklmnopqrstuvw9876543210-_",
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
)


class KukuToolError(RuntimeError):
    """An upstream rejection, including captcha, quota or protocol errors."""

    def __init__(self, message, *, status_code=None, code=None, details=None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.details = details


def make_envelope(params, ticket):
    key, seed = ticket[FIELDS["key"]], ticket[FIELDS["seed"]]
    aes_key = hashlib.sha256(f"{key}:{seed}".encode()).digest()
    iv = secrets.token_bytes(12)
    plaintext = json.dumps(params, ensure_ascii=False, separators=(",", ":")).encode()
    ciphertext = AESGCM(aes_key).encrypt(iv, plaintext, None)
    return {
        "version": 3,
        FIELDS["key"]: key,
        FIELDS["payload"]: base64.b64encode(ciphertext).decode(),
        FIELDS["iv"]: base64.b64encode(iv).decode(),
        FIELDS["version"]: 1,
    }


def _decode_wire(value):
    value = "".join(chr(ord(char) ^ 90) for char in value)
    value = "".join(value[index:index + 8][::-1] for index in range(0, len(value), 8))
    return base64.b64decode(value.translate(TRANSLATION), validate=True)


def decode_result(result):
    if result.get("status") != 0 or not result.get("data"):
        raise KukuToolError(result.get("message") or result.get("error") or
                            f"Parse returned status {result.get('status')!r}",
                            code=result.get("code") or result.get("reason"), details=result)
    if not result.get("encrypt"):
        return result["data"]
    key = hashlib.sha256(RESPONSE_KEY).digest()
    decryptor = Cipher(algorithms.AES(key), modes.CBC(_decode_wire(result["iv"]))).decryptor()
    padded = decryptor.update(_decode_wire(result["data"])) + decryptor.finalize()
    unpadder = PKCS7(128).unpadder()
    plaintext = unpadder.update(padded) + unpadder.finalize()
    return json.loads(plaintext)


def media_files(data):
    """Collect primary media once, excluding covers and alternate resolutions."""
    files, seen = [], set()
    counts = {"video": 0, "image": 0}

    def add(item, kind):
        url = item.get("url") if isinstance(item, dict) else item
        if not isinstance(url, str) or not url.startswith(("https://", "http://")) or url in seen:
            return
        seen.add(url)
        counts[kind] += 1
        suffix = ".mp4"
        if kind == "image":
            suffix = Path(urlsplit(url).path).suffix.lower()
            suffix = ".jpg" if suffix == ".jpeg" else suffix
            if suffix not in (".jpg", ".png", ".webp", ".gif", ".avif", ".heic", ".heif"):
                suffix = ".jpg"
        files.append((f"{kind}-{counts[kind]:02d}{suffix}", url))

    for item in data.get("videos") or []:
        add(item, "video")
    if not counts["video"] and data.get("type") in ("video", "videos"):
        add(data.get("url"), "video")
    for item in data.get("pics") or []:
        add(item, "image")
    if not files:
        kind = "image" if data.get("type") in ("image", "images", "pic", "pics") else "video"
        add(data.get("url"), kind)
    return files


class KukuToolClient:
    def __init__(self, state_path=None):
        self.state_path = Path(state_path or Path(__file__).with_name(".session.json"))
        if self.state_path.exists():
            self.state = json.loads(self.state_path.read_text())
        else:
            self.state = {"uwx_id": "uwx_" + str(int(time.time() * 1000))[-6:] + secrets.token_hex(2) + "PY",
                          "successCount": 0, "totalSuccessCount": 0, "firstSuccessDate": ""}
        self.session = requests.Session()
        self.session.headers.update({
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                          "(KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36",
            "Origin": BASE_URL, "Referer": BASE_URL + "/",
        })
        for cookie in self.state.get("cookies", []):
            self.session.cookies.set_cookie(requests.cookies.create_cookie(**cookie))
        self._save()

    def _save(self):
        self.state["cookies"] = [
            {key: getattr(cookie, key) for key in ("name", "value", "domain", "path", "secure", "expires")}
            for cookie in self.session.cookies
        ]
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.state_path.with_name(self.state_path.name + ".tmp")
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump(self.state, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        os.replace(temporary, self.state_path)
        self.state_path.chmod(0o600)

    def _post(self, path, payload, timeout=30):
        response = self.session.post(BASE_URL + path, json=payload, timeout=(10, timeout))
        self._save()
        try:
            result = response.json()
        except ValueError as error:
            raise KukuToolError(f"{path}: HTTP {response.status_code}, non-JSON response",
                                status_code=response.status_code) from error
        if not isinstance(result, dict):
            raise KukuToolError(f"{path}: unexpected response format",
                                status_code=response.status_code)
        if not response.ok:
            message = result.get("message") or result.get("error") or response.reason
            reason = result.get("reason") or result.get("code") or ""
            raise KukuToolError(f"{path}: HTTP {response.status_code}: {message} {reason}".strip(),
                                status_code=response.status_code, code=reason or None,
                                details=result)
        return result

    def parse(self, text, quality="standard", *, captcha_key="", captcha_input=""):
        if not text.strip():
            raise ValueError("Provide a link or share text")
        if quality not in ("standard", "hd"):
            raise ValueError("quality must be standard or hd")
        self.session.get(BASE_URL + "/", timeout=(10, 20)).raise_for_status()
        quote = self._post("/api/parse-entitlement-status", {
            "uwx_id": self.state["uwx_id"], "page_path": "/", "request_url": text,
        })
        if quote.get("success") is not True:
            raise KukuToolError(quote.get("message") or "Cannot confirm parsing entitlement")
        tier = quote.get("data", {}).get("tiers", {}).get(quality, {})
        if float(tier.get("chargeCost") or 0) > 0:
            raise KukuToolError("This request requires paid points; no purchase was made")

        ticket = self._post(AUTH_PATH, {"requestURL": text, "pagePath": "/", "mode": "single"})
        if FIELDS["key"] not in ticket or FIELDS["seed"] not in ticket:
            raise KukuToolError("Authorization fields changed; refresh the protocol from the website")
        today = datetime.now(timezone(timedelta(hours=8))).date().isoformat()
        if self.state.get("successCountDate") != today:
            self.state["successCountDate"] = today
            self.state["successCount"] = 0
        params = {
            "requestURL": text, "captchaKey": captcha_key, "captchaInput": captcha_input,
            "totalSuccessCount": str(self.state["totalSuccessCount"]),
            "successCount": str(self.state["successCount"]),
            "firstSuccessDate": self.state["firstSuccessDate"],
            "pagePath": "/", "uwx_id": self.state["uwx_id"], "isMobile": "false",
            "geoipIp": "", "country_code": None, "confirmPurchased": False,
            "qualityTier": quality, "quoteToken": quote.get("quoteToken"),
        }
        result = self._post("/api/parse", make_envelope(params, ticket), timeout=90)
        data = decode_result(result)
        self.state["successCount"] += 1
        self.state["totalSuccessCount"] += 1
        if not self.state["firstSuccessDate"]:
            self.state["firstSuccessDate"] = today
        self._save()
        return data

    @staticmethod
    def download(url, output):
        output = Path(output)
        partial = output.with_name(output.name + ".part")
        try:
            with requests.get(url, headers={"User-Agent": "Mozilla/5.0", "Referer": "https://www.douyin.com/"},
                              stream=True, timeout=(10, 90)) as response:
                response.raise_for_status()
                content_type = response.headers.get("Content-Type", "").lower()
                if "text/html" in content_type or "application/json" in content_type:
                    raise KukuToolError("The download URL returned a page instead of media")
                total = 0
                with partial.open("wb") as stream:
                    for chunk in response.iter_content(256 * 1024):
                        if chunk:
                            total += len(chunk)
                            stream.write(chunk)
                if not total:
                    raise KukuToolError("The downloaded media is empty")
                expected = response.headers.get("Content-Length")
                if expected and not response.headers.get("Content-Encoding") and total != int(expected):
                    raise KukuToolError("The download was incomplete")
            partial.replace(output)
            return total
        finally:
            partial.unlink(missing_ok=True)

    @staticmethod
    def download_zip(data, output):
        files = media_files(data)
        if not files:
            raise KukuToolError("No downloadable media in the parsed result")
        output = Path(output)
        output.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".kukutool-zip-", dir=output.parent) as temporary:
            directory = Path(temporary)

            def fetch(item):
                name, url = item
                KukuToolClient.download(url, directory / name)

            with ThreadPoolExecutor(max_workers=min(4, len(files))) as pool:
                list(pool.map(fetch, files))
            archive = directory / "media.zip"
            with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as package:
                for name, _ in files:
                    package.write(directory / name, name)
            with zipfile.ZipFile(archive) as package:
                if package.testzip() is not None:
                    raise KukuToolError("ZIP integrity check failed")
            archive.replace(output)
        return {"files": len(files), "bytes": output.stat().st_size}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("text", nargs="?", help="Video link or complete share text")
    parser.add_argument("--quality", choices=("standard", "hd"), default="standard")
    parser.add_argument("--state", type=Path, help="Persistent anonymous client state")
    parser.add_argument("--output", type=Path, help="Save decoded JSON")
    parser.add_argument("--download", type=Path, help="Download the returned video")
    parser.add_argument("--zip", type=Path, help="Download all videos and images into a ZIP")
    parser.add_argument("--from-json", type=Path, help="Reuse a saved parsed result instead of parsing again")
    parser.add_argument("--captcha-key", default="", help="Captcha key if supplied by the website")
    parser.add_argument("--captcha-input", default="", help="Manually entered captcha answer")
    args = parser.parse_args()
    if bool(args.text) == bool(args.from_json):
        parser.error("Provide either share text or --from-json, but not both")
    try:
        if args.from_json:
            data = json.loads(args.from_json.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("The saved parsed result must be a JSON object")
        else:
            client = KukuToolClient(args.state)
            data = client.parse(args.text, quality=args.quality,
                                captcha_key=args.captcha_key, captcha_input=args.captcha_input)
        rendered = json.dumps(data, ensure_ascii=False, indent=2)
        if args.output:
            args.output.write_text(rendered + "\n", encoding="utf-8")
            print(f"Saved parsed result: {args.output}", file=sys.stderr)
        else:
            print(rendered)
        if args.download:
            if not data.get("url"):
                raise KukuToolError("No primary video URL in the returned result")
            size = KukuToolClient.download(data["url"], args.download)
            print(f"Downloaded {size} bytes to {args.download}", file=sys.stderr)
        if args.zip:
            summary = KukuToolClient.download_zip(data, args.zip)
            print(f"Saved {summary['files']} media files ({summary['bytes']} bytes) to {args.zip}", file=sys.stderr)
    except (KukuToolError, requests.RequestException, ValueError, OSError) as error:
        parser.exit(1, f"Error: {error}\n")


if __name__ == "__main__":
    main()
