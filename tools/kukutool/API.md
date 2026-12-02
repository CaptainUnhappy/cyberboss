# KuKuTool 独立调用说明

当前是 Python 脚本和可导入的客户端，不运行网页或常驻服务。协议于 2026-11-02 使用给定抖音分享链接验证。

## 命令行

安装依赖：

```bash
python3 -m pip install -r /root/sp/kukutool-api/requirements.txt
```

解析链接，输出解密后的 JSON：

```bash
python3 /root/sp/kukutool-api/client.py 'https://v.douyin.com/RiStCD3jvPw/'
```

也可以把完整分享文案作为一个参数传入。保存解析结果并下载视频：

```bash
python3 /root/sp/kukutool-api/client.py \
  'https://v.douyin.com/RiStCD3jvPw/' \
  --output result.json \
  --download video.mp4
```

默认普通画质；`--quality hd` 请求高清画质。实际清晰度取决于上游返回结果。脚本遇到需要付费点数的请求会停止，不会确认购买。

多段视频或图集可以全部下载为 ZIP：

```bash
python3 /root/sp/kukutool-api/client.py \
  'https://v.douyin.com/7P1TipVUwZs/' \
  --zip media.zip
```

如果已保存解析结果，可跳过再次解析：

```bash
python3 /root/sp/kukutool-api/client.py \
  --from-json test-result-7P1TipVUwZs.json \
  --zip media.zip
```

ZIP 包含 `videos` 中的各段视频与 `pics` 中的图片，重复 URL 只下载一次，不额外下载封面或其他分辨率副本。任一文件失败时不会生成不完整的 ZIP，也不会覆盖已有压缩包。网站的批量 ZIP 同样是前端下载素材后打包生成，不是解析接口直接返回压缩包地址。

## Python 调用

在此目录下运行，或将此目录添加到 Python 模块路径：

```python
from client import KukuToolClient, KukuToolError

client = KukuToolClient()
try:
    result = client.parse("https://v.douyin.com/RiStCD3jvPw/")
    print(result["title"])
    print(result["url"])
    client.download(result["url"], "video.mp4")
except KukuToolError as error:
    print(error.status_code, error.code, str(error))
```

返回结果主要包含 `title`、`type`、`cover`、`url`、`videos` 和 `pics`。`videos[].video_fullinfo` 可能提供其他分辨率和文件大小。保留上游返回字段，不承诺所有平台都有相同字段。

## HTTP 调用顺序

域名：`https://dy.kukutool.com`。请求使用同一个 HTTP Session，并保留服务器设置的 `parse_sid` Cookie。

1. `GET /`：初始化网页会话。
2. `POST /api/parse-entitlement-status`：读取本次解析的权益和费用信息。
3. `POST /api/auth-970b03`：领取绑定本次输入内容和会话的临时凭证。
4. `POST /api/parse`：提交加密参数，再解密响应。

权益请求的 JSON：

```json
{"uwx_id":"持久化的匿名客户端标识","page_path":"/","request_url":"完整分享文案或链接"}
```

临时凭证请求的 JSON：

```json
{"requestURL":"完整分享文案或链接","pagePath":"/","mode":"single"}
```

该请求当前返回 `k_970b03` 和 `s_970b03`。两者用于本次请求，不能把示例凭证写死后长期复用。

解析请求的外层 JSON：

```json
{
  "version": 3,
  "k_970b03": "临时凭证中的 k_970b03",
  "p_970b03": "加密后的参数，Base64 编码",
  "i_970b03": "12 字节随机 IV，Base64 编码",
  "r_970b03": 1
}
```

参数加密方式为 AES-256-GCM，密钥为 `SHA256(k_970b03 + ":" + s_970b03)`。待加密 JSON 包括原始输入、`pagePath`、`uwx_id`、画质、权益令牌、验证码字段和使用计数；具体字段见 `client.py` 中的 `params`。

成功响应的 `status` 为 `0`。若 `encrypt` 为 `true`，`data` 与 `iv` 需依次进行 XOR、每 8 字符分组反转、字符表映射及 Base64 解码，再执行 AES-CBC 解密。客户端的 `decode_result()` 已实现完整流程。

因此，直接向 `/api/parse` 发送 `{"url":"..."}` 不能完成解析。

## 状态和错误

`.session.json` 保存匿名客户端标识、Cookie 和使用计数，权限为 `600`。重复调用应保留该文件；也可以通过 `--state` 指定文件。单个状态文件用于串行调用，多个进程同时写入同一文件不受支持。

上游返回验证码、额度限制、会话校验失败等错误时，客户端直接返回错误，不会轮换身份或自动重试。若网站提供了验证码信息，可用 `--captcha-key` 和 `--captcha-input` 传入人工填写结果；脚本不生成验证码。

视频 URL 可能带有效期，应及时下载。网页内部接口和字段可能随站点升级变化；当前协议与网站公开前端一致，并非官方承诺的稳定开放 API。

测试样本已下载为 `test-video.mp4`，共 `1,250,923` 字节；`test-result.json` 保存了当时的解析结果。
