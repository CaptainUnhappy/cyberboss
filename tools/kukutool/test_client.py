"""Offline checks for upstream errors, persistent state and media downloads."""
import base64
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
import zipfile

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from client import FIELDS, KukuToolClient, KukuToolError, make_envelope, media_files


def response(data=None, *, status=200, headers=None, chunks=()):
    result = Mock()
    result.status_code = status
    result.ok = status < 400
    result.reason = "upstream error"
    result.headers = headers or {}
    result.json.return_value = data
    result.iter_content.return_value = iter(chunks)
    result.__enter__ = Mock(return_value=result)
    result.__exit__ = Mock(return_value=False)
    return result


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.client = KukuToolClient(self.root / "state.json")

    def test_encrypted_request_contains_the_original_share_text(self):
        # Decrypt with the server-side AES-GCM primitive to verify the wire
        # payload, including non-ASCII text, rather than checking implementation.
        ticket = {FIELDS["key"]: "test-ticket", FIELDS["seed"]: "test-seed"}
        params = {"requestURL": '看看【seo的作品】～ https://v.douyin.com/RiStCD3jvPw/',
                  "qualityTier": "standard", "captchaInput": ""}
        envelope = make_envelope(params, ticket)
        key = hashlib.sha256(b"test-ticket:test-seed").digest()
        plaintext = AESGCM(key).decrypt(base64.b64decode(envelope[FIELDS["iv"]]),
                                        base64.b64decode(envelope[FIELDS["payload"]]), None)
        self.assertEqual(json.loads(plaintext), params)

    def test_client_identity_cookie_and_usage_survive_reopening(self):
        self.client.state["successCount"] = 3
        self.client.state["totalSuccessCount"] = 7
        self.client.session.cookies.set("parse_sid", "test-cookie", domain="dy.kukutool.com", path="/")
        self.client._save()
        reopened = KukuToolClient(self.root / "state.json")
        self.assertEqual(reopened.state["uwx_id"], self.client.state["uwx_id"])
        self.assertEqual(reopened.state["successCount"], 3)
        self.assertEqual(reopened.state["totalSuccessCount"], 7)
        self.assertEqual(reopened.session.cookies.get("parse_sid"), "test-cookie")
        self.assertEqual((self.root / "state.json").stat().st_mode & 0o777, 0o600)

    def test_quota_and_captcha_errors_are_machine_readable_and_not_retried(self):
        for status, code in ((429, "rate_limited"), (511, "captcha_required")):
            with self.subTest(status=status):
                self.client.session.post = Mock(return_value=response(
                    {"message": "Request cannot proceed", "reason": code}, status=status))
                with self.assertRaises(KukuToolError) as caught:
                    self.client._post("/api/parse", {})
                self.assertEqual(caught.exception.status_code, status)
                self.assertEqual(caught.exception.code, code)
                self.client.session.post.assert_called_once()

    def test_paid_quote_stops_before_requesting_a_ticket(self):
        self.client.session.get = Mock(return_value=response())
        self.client.session.post = Mock(return_value=response({
            "success": True, "data": {"tiers": {"standard": {"chargeCost": 5}}}}))
        with self.assertRaisesRegex(KukuToolError, "paid points"):
            self.client.parse("https://v.douyin.com/example/")
        self.client.session.post.assert_called_once()
        self.assertTrue(self.client.session.post.call_args.args[0].endswith("/api/parse-entitlement-status"))

    def test_unexpected_json_format_is_reported_as_an_upstream_error(self):
        self.client.session.post = Mock(return_value=response(["unexpected", "array"]))
        with self.assertRaisesRegex(KukuToolError, "unexpected response format"):
            self.client._post("/api/parse", {})

    def test_failed_download_preserves_the_existing_file(self):
        output = self.root / "video.mp4"
        output.write_bytes(b"previous download")
        cases = [
            response(headers={"Content-Type": "text/html"}, chunks=[b"<html>error</html>"]),
            response(headers={"Content-Type": "video/mp4", "Content-Length": "20"}, chunks=[b"short"]),
        ]
        for upstream in cases:
            with self.subTest(headers=upstream.headers), patch("client.requests.get", return_value=upstream):
                with self.assertRaises(KukuToolError):
                    self.client.download("https://example.com/video", output)
                self.assertEqual(output.read_bytes(), b"previous download")
                self.assertFalse(output.with_name("video.mp4.part").exists())

    def test_complete_download_is_saved(self):
        output = self.root / "video.mp4"
        upstream = response(headers={"Content-Type": "video/mp4", "Content-Length": "12"},
                            chunks=[b"first ", b"second"])
        with patch("client.requests.get", return_value=upstream):
            self.assertEqual(self.client.download("https://example.com/video", output), 12)
        self.assertEqual(output.read_bytes(), b"first second")

    def test_album_collection_keeps_all_media_and_excludes_duplicates_and_covers(self):
        data = {"type": "videos", "url": "https://example.com/first.mp4",
                "cover": "https://example.com/cover.jpg",
                "videos": [{"url": "https://example.com/first.mp4", "video_fullinfo": [
                    {"url": "https://example.com/first-540p.mp4"}]},
                    {"url": "https://example.com/second.mp4"},
                    {"url": "https://example.com/first.mp4"}],
                "pics": ["https://example.com/photo.jpeg", "https://example.com/other.png"]}
        files = media_files(data)
        self.assertEqual([name for name, _ in files],
                         ["video-01.mp4", "video-02.mp4", "image-01.jpg", "image-02.png"])

    def test_zip_contains_all_downloaded_media(self):
        data = {"videos": [{"url": "https://example.com/one"}, {"url": "https://example.com/two"}],
                "pics": ["https://example.com/image.jpg"]}

        def download(url, output):
            Path(output).write_bytes(url.encode())

        output = self.root / "media.zip"
        with patch.object(KukuToolClient, "download", side_effect=download):
            summary = KukuToolClient.download_zip(data, output)
        self.assertEqual(summary["files"], 3)
        with zipfile.ZipFile(output) as package:
            self.assertIsNone(package.testzip())
            self.assertEqual(package.namelist(), ["video-01.mp4", "video-02.mp4", "image-01.jpg"])
            self.assertEqual(package.read("video-02.mp4"), b"https://example.com/two")

    def test_failed_album_download_does_not_replace_an_existing_zip(self):
        output = self.root / "media.zip"
        output.write_bytes(b"previous archive")
        with patch.object(KukuToolClient, "download", side_effect=KukuToolError("Download failed")):
            with self.assertRaises(KukuToolError):
                KukuToolClient.download_zip({"videos": [{"url": "https://example.com/video"}]}, output)
        self.assertEqual(output.read_bytes(), b"previous archive")
        self.assertFalse(list(self.root.glob(".kukutool-zip-*")))


if __name__ == "__main__":
    unittest.main()
