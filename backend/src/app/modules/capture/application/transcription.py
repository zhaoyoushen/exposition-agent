"""转写编排：领取数据库租约 → 无事务下载/转写 → 核对租约保存结果。

原始转写独立保存，人工修正后才作为普通消息提交；提取失败不重新转写。
进程崩溃或落库前失联不能承诺供应商恰好计费一次，120 秒后可显式重试。
"""

import asyncio
from uuid import UUID, uuid4

from app.modules.capture.application.contracts import (
    AudioUnit,
    SpeechTranscriber,
    StorageUnavailable,
    TranscriptionFailed,
)
from app.modules.capture.application.service import AudioService


def public_transcription(row: dict | None) -> dict:
    if row is None:
        return {"status": "not_started", "original_text": None, "message_id": None}
    return {
        key: row[key]
        for key in (
            "status",
            "original_text",
            "message_id",
            "error_code",
            "model_id",
            "started_at",
        )
    }


class TranscriptionService:
    def __init__(self, unit: AudioUnit, audio: AudioService, transcriber: SpeechTranscriber):
        self.unit, self.audio, self.transcriber = unit, audio, transcriber

    async def get(self, audio_id: UUID) -> dict:
        async with self.unit() as repo:
            await repo.asset(audio_id)
            return public_transcription(await repo.transcription(audio_id))

    async def transcribe(self, audio_id: UUID) -> dict:
        attempt = uuid4()
        async with self.unit() as repo:
            row = await repo.claim_transcription(audio_id, attempt, self.transcriber.model_id)
        if row["status"] != "running" or row["attempt_id"] != attempt:
            return public_transcription(row)
        transcript, error = None, None
        try:
            async with asyncio.timeout(75):
                content, kind = await self.audio.download(audio_id)
                transcript = await self.transcriber.transcribe(content, kind)
        except TranscriptionFailed as exc:
            error = exc.code
        except StorageUnavailable:
            error = "TRANSCRIPTION_STORAGE_UNAVAILABLE"
        except TimeoutError:
            error = "TRANSCRIPTION_TIMEOUT"
        async with self.unit() as repo:
            return public_transcription(
                await repo.finish_transcription(audio_id, attempt, transcript, error)
            )

    async def submit(self, audio_id: UUID, content: str) -> dict:
        """消息与转写绑定在同一事务提交，丢响应重试同文本返回原消息。"""
        async with self.unit() as repo:
            return await repo.submit_transcript(audio_id, content)
