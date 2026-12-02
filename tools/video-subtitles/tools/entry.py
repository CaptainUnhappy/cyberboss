import argparse
import hashlib
import json
import logging
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
UPSTREAM = ROOT / 'tools' / 'asrtools'
FFMPEG = ROOT / 'tools' / 'ffmpeg' / 'ffmpeg.exe'
sys.path.insert(0, str(UPSTREAM))
import requests
from bk_asr import BcutASR


def now():
    return datetime.now(timezone.utc).isoformat()


def save_json(path, data):
    with path.open('x', encoding='utf-8') as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        handle.write('\n')


def check():
    required = ['runtime/python/python.exe', 'runtime/python/python314._pth', 'tools/asrtools/LICENSE', 'tools/ffmpeg/ffmpeg.exe', 'tools/asrtools/bk_asr/BcutASR.py']
    for relative in required:
        if not (ROOT / relative).is_file():
            raise FileNotFoundError(relative)
    if sys.platform != 'win32':
        raise RuntimeError('此包面向 Windows x64')
    version = subprocess.run([str(FFMPEG), '-version'], capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=15, creationflags=subprocess.CREATE_NO_WINDOW)
    if version.returncode:
        raise RuntimeError(version.stderr)
    root_key = str(ROOT).casefold()
    outside = [path for path in sys.path if path and not str(Path(path).resolve()).casefold().startswith(root_key + '\\')]
    if outside:
        raise RuntimeError(f'解释器搜索路径越出工具包：{outside}')
    print(json.dumps({'ok': True, 'root': str(ROOT), 'python': sys.version.split()[0], 'executable': sys.executable, 'prefix': sys.prefix, 'requests': requests.__version__, 'requests_path': requests.__file__, 'ffmpeg': version.stdout.splitlines()[0], 'sys_path': sys.path, 'external_python_required': False, 'external_ffmpeg_required': False}, ensure_ascii=False, indent=2))


def transcribe(media, output, proxy=None):
    if not media.is_file():
        raise FileNotFoundError(media)
    if output.exists():
        raise FileExistsError(f'使用新的输出目录：{output}')
    records = output / 'records'
    records.mkdir(parents=True)
    audio = records / 'bcut-input.mp3'
    logging.info('提取音频：%s', media.name)
    converted = subprocess.run([str(FFMPEG), '-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-i', str(media), '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '64k', str(audio)], capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=300, creationflags=subprocess.CREATE_NO_WINDOW)
    save_json(records / 'conversion.json', {'status': converted.returncode, 'stderr': converted.stderr, 'ffmpeg': 'tools/ffmpeg/ffmpeg.exe', 'mono': True, 'sample_rate': 16000, 'bitrate': 64000})
    if converted.returncode:
        raise RuntimeError(f'FFmpeg 提音频失败：{converted.stderr}')
    started = time.monotonic()
    request_records = []
    original_request = requests.sessions.Session.request

    def observed(session, method, url, **kwargs):
        if time.monotonic() - started > 600:
            raise TimeoutError('识别运行超过600秒，已停止查询')
        session.trust_env = False
        if proxy:
            kwargs['proxies'] = {'http': proxy, 'https': proxy}
        kwargs.setdefault('timeout', (15, 60))
        record = {'method': method, 'host': urlsplit(url).hostname, 'path': urlsplit(url).path, 'at': now()}
        request_records.append(record)
        response = original_request(session, method, url, **kwargs)
        record['http_status'] = response.status_code
        if record['host'] == 'member.bilibili.com':
            body = response.json()
            filename = f'bcut-api-{len(request_records):03}.json'
            save_json(records / filename, body)
            record.update({'raw_file': filename, 'api_code': body.get('code')})
            if body.get('code', 0) != 0:
                raise RuntimeError(f"B接口返回 {body.get('code')}：{body.get('message')}")
        return response

    class CapturingBcutASR(BcutASR):
        def _make_segments(self, response):
            save_json(records / 'bcut-result.json', response)
            return super()._make_segments(response)

    receipt = {'started_at': now(), 'engine': 'BcutASR', 'input_name': media.name, 'audio_bytes': audio.stat().st_size, 'audio_sha256': hashlib.sha256(audio.read_bytes()).hexdigest(), 'status': 'running', 'requests': request_records, 'proxy': 'explicit' if proxy else 'direct'}
    requests.sessions.Session.request = observed
    try:
        engine = CapturingBcutASR(str(audio), use_cache=False)
        result = engine.run()
        if not len(result):
            raise RuntimeError('B接口返回空字幕')
        for extension, content in [('srt', result.to_srt()), ('txt', result.to_txt())]:
            with (output / f'video.{extension}').open('x', encoding='utf-8-sig') as handle:
                handle.write(content)
        save_json(output / 'video.json', [{'start_ms': item.start_time, 'end_ms': item.end_time, 'text': item.text} for item in result])
        receipt.update({'status': 'success', 'segments': len(result), 'task_id': engine.task_id})
        print(f'完成：{len(result)}条字幕，保存到 {output}')
    except Exception as error:
        receipt.update({'status': 'failed', 'error_type': type(error).__name__, 'error': str(error)})
        raise
    finally:
        requests.sessions.Session.request = original_request
        receipt.update({'finished_at': now(), 'elapsed_seconds': time.monotonic() - started})
        save_json(records / 'bcut-receipt.json', receipt)


def main():
    parser = argparse.ArgumentParser(description='视频转字幕：B接口（必剪）优先，随包Python和FFmpeg')
    parser.add_argument('input', nargs='?', help='视频或音频文件；支持拖到start.cmd')
    parser.add_argument('output', nargs='?', help='新输出目录；省略时存到本包output/年/月-日/')
    parser.add_argument('--check', action='store_true', help='只检查本地依赖，不上传音频')
    parser.add_argument('--proxy', help='可选HTTP代理URL；默认直连，不继承系统代理')
    args = parser.parse_args()
    if args.check:
        check()
        return
    value = args.input or input('视频或音频路径（可拖入窗口）：').strip().strip('"')
    media = Path(value).resolve()
    timestamp = datetime.now().strftime('%Y/%m-%d/%H%M%S-%f')
    output = Path(args.output).resolve() if args.output else ROOT / 'output' / timestamp
    transcribe(media, output, args.proxy)


if __name__ == '__main__':
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    try:
        main()
    except Exception as error:
        print(f'失败：{error}', file=sys.stderr)
        raise SystemExit(1)
