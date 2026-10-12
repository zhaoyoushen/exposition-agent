"""百炼 Fun-ASR-Realtime 的一次性 HTTP 适配器。

输入是已鉴权、已校验的录音字节；输出仅为待人工核对的原文。
与 .NET 的 HttpClient 适配器类似，网络调用只发生在此处，不写录音文件或数据库。
云端请求失败时仅返回安全错误码；不记录密钥、音频或供应商响应，也不自动重试付费请求。
"""

import base64
import json
from collections.abc import AsyncIterator

import httpx

from app.modules.capture.application.contracts import TranscriptionFailed

_ENDPOINT = "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
_FORMATS = {
    "audio/webm": "webm",
    "audio/mp4": "mp4",
    "audio/ogg": "ogg",
}


class DashScopeFunASRTranscriber:
    """用北京地域 HTTP 非实时入口调用 fun-asr-realtime，复用共享连接池。"""

    model_id = "fun-asr-realtime"

    def __init__(self, client: httpx.AsyncClient, api_key: str):
        self.client, self.api_key = client, api_key

    def _request(self, content: bytes, content_type: str) -> dict:
        if not self.api_key:
            raise TranscriptionFailed("TRANSCRIPTION_NOT_CONFIGURED")
        audio_format = _FORMATS.get(content_type)
        if audio_format is None:
            raise TranscriptionFailed("TRANSCRIPTION_UNAVAILABLE")
        data_uri = f"data:{content_type};base64,{base64.b64encode(content).decode('ascii')}"
        return {
            "model": self.model_id,
            "input": {"messages": [{"role": "user", "content": [{"audio": data_uri}]}]},
            "parameters": {"format": audio_format},
            "resources": [],
        }

    async def stream_transcribe(self, content: bytes, content_type: str) -> AsyncIterator[str]:
        """逐条读取百炼 SSE 的累计文本；输入是已校验音频，输出是可变草稿。

        类似 .NET 的 IAsyncEnumerable：每次 yield 仅供页面预览，读完且有有效文字才算成功。
        网络/供应商失败只抛安全错误码，不记录原音频或响应，也不重试付费请求。
        """
        body = self._request(content, content_type)
        last = ""
        final = False
        try:
            async with self.client.stream(
                "POST",
                _ENDPOINT,
                headers={"Authorization": f"Bearer {self.api_key}", "X-DashScope-SSE": "enable"},
                json=body,
                timeout=70,
            ) as response:
                response.raise_for_status()
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    payload = json.loads(line[5:].strip())
                    if not isinstance(payload, dict) or payload.get("code"):
                        raise TranscriptionFailed()
                    output = payload.get("output")
                    value = output.get("text") if isinstance(output, dict) else None
                    sentence = output.get("sentence") if isinstance(output, dict) else None
                    if not isinstance(value, str) or len(value) > 20000:
                        raise TranscriptionFailed("TRANSCRIPTION_INVALID_TEXT")
                    final = isinstance(sentence, dict) and sentence.get("sentence_end") is True
                    if value != last:
                        last = value
                        if value:
                            yield value
            if not last.strip() or not final:
                raise TranscriptionFailed("TRANSCRIPTION_INVALID_TEXT")
        except httpx.TimeoutException:
            raise TranscriptionFailed("TRANSCRIPTION_TIMEOUT") from None
        except (httpx.HTTPError, ValueError):
            raise TranscriptionFailed() from None

    async def transcribe(self, content: bytes, content_type: str) -> str:
        """只提交一次音频；失败不暴露响应内容，供一次性用例决定重录语义。"""
        body = self._request(content, content_type)
        try:
            response = await self.client.post(
                _ENDPOINT,
                headers={
                    "Authorization": f"Bearer {self.api_key}",
                    "X-DashScope-SSE": "disable",
                },
                json=body,
                timeout=70,
            )
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict) or payload.get("code"):
                raise TranscriptionFailed()
            output = payload.get("output")
            value = output.get("text") if isinstance(output, dict) else None
            if not isinstance(value, str) or not 0 < len(value.strip()) <= 20000:
                raise TranscriptionFailed("TRANSCRIPTION_INVALID_TEXT")
            return value.strip()
        except httpx.TimeoutException:
            raise TranscriptionFailed("TRANSCRIPTION_TIMEOUT") from None
        except (httpx.HTTPError, ValueError):
            raise TranscriptionFailed() from None
