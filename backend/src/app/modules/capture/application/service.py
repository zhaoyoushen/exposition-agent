"""音频上传用例：短事务登记、外部存储、短事务完成；失败可用相同标识重试。"""

from datetime import UTC, datetime
from hashlib import sha256
from uuid import UUID

from app.modules.capture.application.contracts import (
    MAX_AUDIO_BYTES,
    AudioInspector,
    AudioStorage,
    AudioUnit,
    StorageUnavailable,
    object_key,
)
from app.shared.domain.errors import Conflict, InvalidInput, NotFound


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


class AudioService:
    def __init__(
        self,
        unit: AudioUnit,
        storage: AudioStorage,
        inspector: AudioInspector,
        retention_days: int = 7,
    ):
        self.unit, self.storage = unit, storage
        self.inspector, self.retention_days = inspector, retention_days

    async def authorize(self, conversation_id: UUID) -> None:
        """在读取请求体前确认归属，避免未授权用户触发文件处理。"""
        async with self.unit() as repo:
            await repo.conversation(conversation_id)

    async def upload(
        self, conversation_id: UUID, audio_id: UUID, content: bytes, content_type: str
    ) -> dict:
        """相同 ID 只能绑定同会话、同字节和同格式；不在存储请求中持有数据库事务。

        pending 不是已保存。存储成功而数据库完成失败时，同 ID 重传相同字节即可恢复。
        会话被删除后保留清单供后续清理，不能再下载或通过重试复活已删除会话。
        """
        kind = validate_audio(content, content_type)
        await self.authorize(conversation_id)
        duration = await self.inspector.inspect(content, kind)
        digest = sha256(content).hexdigest()
        async with self.unit() as repo:
            asset = await repo.reserve(
                conversation_id, audio_id, kind, digest, len(content), duration, self.retention_days
            )
        if asset["status"] == "uploaded":
            return public_asset(asset)
        await self.storage.put(object_key(asset), content, kind)
        async with self.unit() as repo:
            asset = await repo.complete(audio_id)
        return public_asset(asset)

    async def list(self, conversation_id: UUID, offset: int) -> dict:
        async with self.unit() as repo:
            await repo.conversation(conversation_id)
            rows = await repo.list(conversation_id, offset)
        return {
            "items": [public_asset(row) for row in rows[:50]],
            "next_offset": offset + 50 if len(rows) > 50 else None,
        }

    async def download(self, audio_id: UUID) -> tuple[bytes, str]:
        async with self.unit() as repo:
            asset = await repo.asset(audio_id)
        if asset["status"] in ("deleting", "deleted") or asset["expires_at"] <= datetime.now(UTC):
            raise NotFound()
        if asset["status"] != "uploaded":
            raise Conflict("录音尚未上传完成，请使用原文件重试。")
        content = await self.storage.get(object_key(asset))
        # 检查下载内容，避免把外部缺失/损坏对象当作成功的录音。
        if len(content) != asset["byte_size"] or sha256(content).hexdigest() != asset["sha256"]:
            raise StorageUnavailable()
        return content, asset["content_type"]

    async def delete(self, audio_id: UUID) -> dict:
        """先封锁访问再删除对象；失败保留 deleting，可由用户或清理命令重试。

        保留 tombstone 并定期再次删除，覆盖无法由数据库原子解决的晚到 PUT。
        """
        async with self.unit() as repo:
            asset = await repo.mark_deleting(audio_id)
        success = True
        try:
            await self.storage.delete(object_key(asset))
        except StorageUnavailable:
            success = False
        async with self.unit() as repo:
            return public_asset(await repo.finish_delete(audio_id, success))


def public_asset(asset: dict) -> dict:
    result = {
        key: asset[key]
        for key in (
            "id",
            "conversation_id",
            "content_type",
            "byte_size",
            "status",
            "created_at",
            "duration_ms",
            "expires_at",
        )
    }
    return {**result, "expired": asset["expires_at"] <= datetime.now(UTC)}
