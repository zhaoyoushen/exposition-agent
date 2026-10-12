"""百炼 Fun-ASR-Realtime 的一次性 HTTP 适配器。

输入是已鉴权、已校验的录音字节；输出仅为待人工核对的原文。
与 .NET 的 HttpClient 适配器类似，网络调用只发生在此处，不写录音文件或数据库。
云端请求失败时仅返回安全错误码；不记录密钥、音频或供应商响应，也不自动重试付费请求。
"""

import base64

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

    async def transcribe(self, content: bytes, content_type: str) -> str:
        """只提交一次音频；失败不暴露响应内容，供一次性用例决定重录语义。"""
        if not self.api_key:
            raise TranscriptionFailed("TRANSCRIPTION_NOT_CONFIGURED")
        audio_format = _FORMATS.get(content_type)
        if audio_format is None:
            raise TranscriptionFailed("TRANSCRIPTION_UNAVAILABLE")
        data_uri = f"data:{content_type};base64,{base64.b64encode(content).decode('ascii')}"
        try:
            response = await self.client.post(
                _ENDPOINT,
                headers={
                    "Authorization": f"Bearer {self.api_key}",
                    "X-DashScope-SSE": "disable",
                },
                json={
                    "model": self.model_id,
                    "input": {"messages": [{"role": "user", "content": [{"audio": data_uri}]}]},
                    "parameters": {"format": audio_format},
                    "resources": [],
                },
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
