"""一次性转写：音频只经过请求内存与解码/模型子进程，不创建录音对象。

对应 .NET 中用 Stream 接收后交给服务端处理，但这里仍先按字节上限读入内存。
返回原始文字供人工核对；任何失败都不持久化音频或转写草稿，重试需重录。
"""

import asyncio
from collections.abc import AsyncIterator

from app.modules.capture.application.contracts import (
    MAX_AUDIO_BYTES,
    AudioInspector,
    InspectionUnavailable,
    SpeechTranscriber,
    TranscriptionFailed,
)
from app.shared.domain.errors import InvalidInput


def validate_audio(content: bytes, content_type: str) -> str:
    """验证实际字节大小与容器标识，返回规范 MIME；不冒充完整解码或时长验证。"""
    kind = content_type.split(";", 1)[0].strip().lower()
    if not 0 < len(content) <= MAX_AUDIO_BYTES:
        raise InvalidInput("录音不能为空且不能超过 10 MB。")
    matches = {
        "audio/webm": content.startswith(b"\x1a\x45\xdf\xa3"),
        "audio/mp4": len(content) >= 12 and content[4:8] == b"ftyp",
        "audio/ogg": content.startswith(b"OggS"),
    }
    if not matches.get(kind, False):
        raise InvalidInput("录音格式不支持或文件内容与格式不符。")
    return kind


class TransientTranscriptionService:
    def __init__(self, inspector: AudioInspector, transcriber: SpeechTranscriber):
        self.inspector, self.transcriber = inspector, transcriber

    async def stream(self, content: bytes, content_type: str) -> AsyncIterator[dict]:
        """先验时长，再发送可变草稿；完整结束才发成功事件，不保存音频或文字。

        与 .NET 的异步流类似，迭代期间持有请求内存而非数据库事务；中途失败
        必须发 failed，让前端丢弃此前的预览，防止把不完整识别误存为正式记录。
        """
        kind = validate_audio(content, content_type)
        try:
            async with asyncio.timeout(75):
                await self.inspector.inspect(content, kind)
                streaming = getattr(self.transcriber, "stream_transcribe", None)
                if streaming is None:
                    original_text = await self.transcriber.transcribe(content, kind)
                else:
                    original_text = ""
                    async for value in streaming(content, kind):
                        if len(value.strip()) > 12000:
                            raise TranscriptionFailed("TRANSCRIPTION_INVALID_TEXT")
                        original_text = value
                        yield {"status": "partial", "text": value}
            if not 0 < len(original_text.strip()) <= 12000:
                raise TranscriptionFailed("TRANSCRIPTION_INVALID_TEXT")
            yield {"status": "succeeded", "original_text": original_text.strip()}
        except TranscriptionFailed as exc:
            yield {"status": "failed", "original_text": None, "error_code": exc.code}
        except InspectionUnavailable:
            yield {
                "status": "failed",
                "original_text": None,
                "error_code": "AUDIO_INSPECTION_UNAVAILABLE",
            }
        except TimeoutError:
            yield {"status": "failed", "original_text": None, "error_code": "TRANSCRIPTION_TIMEOUT"}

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
