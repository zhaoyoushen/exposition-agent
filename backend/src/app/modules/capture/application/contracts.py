"""音频存储、解码及转写的外部边界；异常只携带安全错误码。"""

from contextlib import AbstractAsyncContextManager
from typing import Protocol
from uuid import UUID

MAX_AUDIO_BYTES = 10 * 1024 * 1024


class StorageUnavailable(Exception):
    """存储未配置或暂时失败；不携带密钥、对象路径或供应商响应。"""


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


class AudioStorage(Protocol):
    async def put(self, key: str, content: bytes, content_type: str) -> None: ...
    async def get(self, key: str) -> bytes: ...
    async def delete(self, key: str) -> None: ...


class AudioRepositoryPort(Protocol):
    async def transcription(self, audio_id: UUID) -> dict | None: ...
    async def claim_transcription(self, audio_id: UUID, attempt: UUID, model: str) -> dict: ...
    async def finish_transcription(
        self, audio_id: UUID, attempt: UUID, transcript: str | None, error: str | None
    ) -> dict: ...
    async def submit_transcript(self, audio_id: UUID, content: str) -> dict: ...
    async def conversation(self, conversation_id: UUID) -> None: ...
    async def asset(self, audio_id: UUID) -> dict: ...
    async def reserve(
        self,
        conversation_id: UUID,
        audio_id: UUID,
        kind: str,
        digest: str,
        size: int,
        duration_ms: int,
        retention_days: int,
    ) -> dict: ...
    async def complete(self, audio_id: UUID) -> dict: ...
    async def list(self, conversation_id: UUID, offset: int) -> list[dict]: ...
    async def mark_deleting(self, audio_id: UUID) -> dict: ...
    async def finish_delete(self, audio_id: UUID, success: bool) -> dict: ...


class AudioUnit(Protocol):
    def __call__(self) -> AbstractAsyncContextManager[AudioRepositoryPort]: ...


def object_key(asset: dict) -> str:
    """只由已验证的数据库元数据生成路径，不接受客户端文件名或任意路径。"""
    return f"{asset['owner_id']}/{asset['id']}/{asset['sha256']}"
