"""音频清单的受限 PostgreSQL 仓储；租户身份只存在于单个短事务中。"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.modules.leads.infrastructure.repository import SqlLeadRepository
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

    async def transcription(self, audio_id: UUID) -> dict | None:
        rows = await self.rows(
            "SELECT * FROM app.audio_transcriptions WHERE owner_id=:owner AND audio_id=:id",
            id=audio_id,
        )
        return rows[0] if rows else None

    async def claim_transcription(self, audio_id: UUID, attempt: UUID, model: str) -> dict:
        """锁单段音频串行领取；成功结果缓存，活跃租约复用，过期租约换代。"""
        await self.asset(audio_id)
        asset = (
            await self.rows(
                "SELECT * FROM app.audio_assets WHERE owner_id=:owner AND id=:id FOR UPDATE",
                id=audio_id,
            )
        )[0]
        previous = await self.transcription(audio_id)
        if previous and (
            previous["status"] == "succeeded"
            or (
                previous["status"] == "running"
                and (datetime.now(UTC) - previous["started_at"]).total_seconds() < 120
            )
        ):
            return previous
        if asset["status"] in ("deleting", "deleted") or asset["expires_at"] <= datetime.now(UTC):
            raise NotFound()
        if asset["status"] != "uploaded":
            raise Conflict("请先完成录音上传。")
        return (
            await self.rows(
                """INSERT INTO app.audio_transcriptions
            (owner_id,audio_id,conversation_id,status,attempt_id,model_id)
            VALUES(:owner,:id,:conversation,'running',:attempt,:model)
            ON CONFLICT(owner_id,audio_id) DO UPDATE SET status='running',
                attempt_id=:attempt,model_id=:model,started_at=now(),finished_at=NULL,error_code=NULL
            RETURNING *""",
                id=audio_id,
                conversation=asset["conversation_id"],
                attempt=attempt,
                model=model,
            )
        )[0]

    async def finish_transcription(
        self, audio_id: UUID, attempt: UUID, transcript: str | None, error: str | None
    ) -> dict:
        """CAS 阻止超时旧结果覆盖新尝试；会话删除后禁止重新生成文字。"""
        await self.asset(audio_id)
        await self.rows(
            """UPDATE app.audio_transcriptions SET status=:status,original_text=:transcript,
            error_code=:error,finished_at=now()
            WHERE owner_id=:owner AND audio_id=:id AND attempt_id=:attempt AND status='running'
            RETURNING audio_id""",
            id=audio_id,
            attempt=attempt,
            transcript=transcript,
            error=error,
            status="failed" if error else "succeeded",
        )
        row = await self.transcription(audio_id)
        if row is None:
            raise NotFound()
        return row

    async def submit_transcript(self, audio_id: UUID, content: str) -> dict:
        """复用文字仓储的顺序约束；锁顺序同文字流程，保证消息和音频绑定原子提交。"""
        asset = await self.asset(audio_id)
        leads = SqlLeadRepository(self.session, self.owner_id)
        conversation = await leads.conversation(asset["conversation_id"])
        if conversation["lead_id"] is None:
            await leads.conversation(conversation["id"], lock=True)
        else:
            await leads.lead(conversation["lead_id"], lock=True)
        rows = await self.rows(
            """SELECT * FROM app.audio_transcriptions
            WHERE owner_id=:owner AND audio_id=:id FOR UPDATE""",
            id=audio_id,
        )
        if not rows or rows[0]["status"] != "succeeded":
            raise Conflict("请先完成转写，再核对文字。")
        row = rows[0]
        if row["message_id"]:
            message = await leads.message(row["message_id"])
            if message["content"] != content:
                raise Conflict("这段转写已保存为不同文字；请在会话中追加更正，原文保持不变。")
            return message
        message = await leads.submit(conversation["id"], uuid4(), content)
        # 日期以首次上传登记时间解释，不以数天后的转写/人工确认时间计算。
        message = (
            await self.rows(
                """UPDATE app.messages SET recorded_at=:recorded
            WHERE owner_id=:owner AND id=:id RETURNING *""",
                id=message["id"],
                recorded=asset["created_at"],
            )
        )[0]
        await self.rows(
            """UPDATE app.audio_transcriptions SET message_id=:message
            WHERE owner_id=:owner AND audio_id=:id RETURNING audio_id""",
            id=audio_id,
            message=message["id"],
        )
        return message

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
