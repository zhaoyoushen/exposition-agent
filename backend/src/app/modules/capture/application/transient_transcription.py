"""一次性转写：音频只经过请求内存与解码/模型子进程，不创建录音对象。

对应 .NET 中用 Stream 接收后交给服务端处理，但这里仍先按字节上限读入内存。
返回原始文字供人工核对；任何失败都不持久化音频或转写草稿，重试需重录。
"""

import asyncio

from app.modules.capture.application.contracts import (
    AudioInspector,
    InspectionUnavailable,
    SpeechTranscriber,
    TranscriptionFailed,
)
from app.modules.capture.application.service import validate_audio
from app.shared.domain.errors import InvalidInput


class TransientTranscriptionService:
    def __init__(self, inspector: AudioInspector, transcriber: SpeechTranscriber):
        self.inspector, self.transcriber = inspector, transcriber

    async def transcribe(self, content: bytes, content_type: str) -> dict:
        """校验格式/时长后调用模型；失败仅返回安全错误码，不保存原音频。"""
        kind = validate_audio(content, content_type)
        try:
            async with asyncio.timeout(75):
                await self.inspector.inspect(content, kind)
                original_text = await self.transcriber.transcribe(content, kind)
            if not 0 < len(original_text.strip()) <= 12000:
                raise InvalidInput("转写文字超过可保存长度，请缩短录音后重试。")
            return {"status": "succeeded", "original_text": original_text.strip()}
        except TranscriptionFailed as exc:
            return {"status": "failed", "original_text": None, "error_code": exc.code}
        except InspectionUnavailable:
            return {
                "status": "failed",
                "original_text": None,
                "error_code": "AUDIO_INSPECTION_UNAVAILABLE",
            }
        except TimeoutError:
            return {
                "status": "failed",
                "original_text": None,
                "error_code": "TRANSCRIPTION_TIMEOUT",
            }
