"""音频清单的受限 PostgreSQL 仓储；租户身份只存在于单个短事务中。"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.shared.domain.errors import Conflict, NotFound


class AudioRepository:
    def __init__(self, session: AsyncSession, owner_id: UUID):
        self.session, self.owner_id = session, owner_id

    async def rows(self, sql: str, **params) -> list[dict]:
        result = await self.session.execute(text(sql), {**params, "owner": self.owner_id})
        return [dict(row) for row in result.mappings()]

    async def conversation(self, conversation_id: UUID) -> None:
        if not await self.rows(
            "SELECT id FROM app.conversations WHERE owner_id=:owner AND id=:id", id=conversation_id
        ):
            raise NotFound()

    async def asset(self, audio_id: UUID) -> dict:
        rows = await self.rows(
            """SELECT a.* FROM app.audio_assets a
            JOIN app.conversations c ON c.owner_id=a.owner_id AND c.id=a.conversation_id
            WHERE a.owner_id=:owner AND a.id=:id""",
            id=audio_id,
        )
        if not rows:
            raise NotFound()
        return rows[0]

    async def reserve(
        self,
        conversation_id: UUID,
        audio_id: UUID,
        kind: str,
        digest: str,
        size: int,
        duration_ms: int,
        retention_days: int,
    ) -> dict:
        # 锁会话避免登记过程中父记录消失；对象上传阶段已释放此锁。
        rows = await self.rows(
            "SELECT id FROM app.conversations WHERE owner_id=:owner AND id=:id FOR KEY SHARE",
            id=conversation_id,
        )
        if not rows:
            raise NotFound()
        await self.rows(
            """INSERT INTO app.audio_assets
            (owner_id,id,conversation_id,original_conversation_id,content_type,sha256,byte_size,duration_ms,expires_at)
            VALUES(:owner,:id,:conversation,:conversation,:kind,:digest,:size,:duration,
                now()+make_interval(days => :days))
            ON CONFLICT(owner_id,id) DO NOTHING RETURNING id""",
            id=audio_id,
            conversation=conversation_id,
            kind=kind,
            digest=digest,
            size=size,
            duration=duration_ms,
            days=retention_days,
        )
        asset = await self.asset(audio_id)
        if asset["status"] in ("deleting", "deleted") or asset["expires_at"] <= datetime.now(UTC):
            raise Conflict("录音已删除或过期，不能重复上传；请使用新的录音标识。")
        if (
            asset["conversation_id"],
            asset["content_type"],
            asset["sha256"],
            asset["byte_size"],
        ) != (conversation_id, kind, digest, size):
            raise Conflict("上传标识已用于其他录音或会话，请重新录制或使用原文件重试。")
        # 旧音频相同字节重新通过解码时才补写时长，迁移不伪造校验结果。
        await self.rows(
            """UPDATE app.audio_assets SET duration_ms=:duration
            WHERE owner_id=:owner AND id=:id AND duration_ms IS NULL RETURNING id""",
            id=audio_id,
            duration=duration_ms,
        )
        asset["duration_ms"] = duration_ms
        return asset

    async def complete(self, audio_id: UUID) -> dict:
        await self.asset(audio_id)
        rows = await self.rows(
            """UPDATE app.audio_assets SET status='uploaded'
            WHERE owner_id=:owner AND id=:id AND conversation_id IS NOT NULL
                AND status IN ('pending','uploaded') AND expires_at>now() RETURNING *""",
            id=audio_id,
        )
        if not rows:
            raise NotFound()
        return rows[0]

    async def list(self, conversation_id: UUID, offset: int) -> list[dict]:
        return await self.rows(
            """SELECT * FROM app.audio_assets
            WHERE owner_id=:owner AND conversation_id=:id AND status<>'deleted'
            ORDER BY created_at DESC,id DESC LIMIT 51 OFFSET :offset""",
            id=conversation_id,
            offset=offset,
        )

    async def mark_deleting(self, audio_id: UUID) -> dict:
        await self.asset(audio_id)
        rows = await self.rows(
            """UPDATE app.audio_assets SET status='deleting',cleanup_after=now()
            WHERE owner_id=:owner AND id=:id RETURNING *""",
            id=audio_id,
        )
        return rows[0]

    async def finish_delete(self, audio_id: UUID, success: bool) -> dict:
        rows = await self.rows(
            """UPDATE app.audio_assets SET status=:status,
            cleanup_attempts=cleanup_attempts+1,
            deleted_at=CASE WHEN :success THEN coalesce(deleted_at,now()) ELSE deleted_at END,
            cleanup_after=now()+CASE WHEN :success THEN interval '1 day'
                ELSE interval '5 minutes' END
            WHERE owner_id=:owner AND id=:id AND status IN ('deleting','deleted') RETURNING *""",
            id=audio_id,
            success=success,
            status="deleted" if success else "deleting",
        )
        if not rows:
            raise NotFound()
        return rows[0]


class AudioUnitOfWork:
    """类似短生命周期 DbContext，退出提交/回滚并清除 SET LOCAL 的用户身份。"""

    def __init__(self, factory: async_sessionmaker, owner_id: UUID):
        self.factory, self.owner_id = factory, owner_id

    @asynccontextmanager
    async def __call__(self) -> AsyncIterator[AudioRepository]:
        async with self.factory() as session, session.begin():
            await session.execute(
                text("SELECT set_config('app.user_id',:id,true)"), {"id": str(self.owner_id)}
            )
            yield AudioRepository(session, self.owner_id)
