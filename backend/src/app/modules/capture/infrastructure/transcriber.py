"""Groq Whisper HTTP 适配器；直接上传已验证字节，不暴露存储 URL。

httpx multipart 类似 .NET MultipartFormDataContent；await post 才发生网络 I/O。
不自动重试付费请求，供应商失败由持久化用例记录并由用户显式重试。
"""

import httpx

from app.modules.capture.application.contracts import TranscriptionFailed

_ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions"


class GroqSpeechTranscriber:
    def __init__(self, client: httpx.AsyncClient, api_key: str, model_id: str):
        self.client, self.api_key, self.model_id = client, api_key, model_id

    async def transcribe(self, content: bytes, content_type: str) -> str:
        """返回非空转写原文；不翻译、不整理客户资料，异常不带供应商响应。"""
        if not self.api_key or not self.model_id:
            raise TranscriptionFailed("TRANSCRIPTION_NOT_CONFIGURED")
        extension = {"audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg"}[content_type]
        try:
            response = await self.client.post(
                _ENDPOINT,
                headers={"Authorization": f"Bearer {self.api_key}"},
                files={"file": (f"recording.{extension}", content, content_type)},
                data={"model": self.model_id, "response_format": "json", "temperature": "0"},
                timeout=60,
            )
            response.raise_for_status()
            value = response.json().get("text")
            if not isinstance(value, str) or not 0 < len(value.strip()) <= 20000:
                raise TranscriptionFailed("TRANSCRIPTION_INVALID_TEXT")
            return value.strip()
        except httpx.TimeoutException:
            raise TranscriptionFailed("TRANSCRIPTION_TIMEOUT") from None
        except (httpx.HTTPError, ValueError, AttributeError):
            raise TranscriptionFailed() from None
