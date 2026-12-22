"""一次性转写的外部边界：解码检查与语音模型；异常只携带安全错误码。

服务端不保存录音（产品规则 R5），因此这里没有存储或录音清单端口。
"""

from typing import Protocol

MAX_AUDIO_BYTES = 10 * 1024 * 1024


class InspectionUnavailable(Exception):
    """解码服务不可用或超时；区别于用户提交了不合法音频。"""


class TranscriptionFailed(Exception):
    def __init__(self, code: str = "TRANSCRIPTION_UNAVAILABLE"):
        self.code = code
        super().__init__(code)


class SpeechTranscriber(Protocol):
    model_id: str

    async def transcribe(self, content: bytes, content_type: str) -> str: ...


class AudioInspector(Protocol):
    async def inspect(self, content: bytes, kind: str) -> int: ...
