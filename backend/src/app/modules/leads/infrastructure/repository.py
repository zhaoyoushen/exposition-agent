"""PostgreSQL 仓储：参数化 SQL 明确展现锁、JSONB 和归属过滤。

SQLAlchemy Session 管理事务和连接池；本模块无需对象跟踪，所以使用 Core text
而不再建立一套 ORM 实体。所有 SQL 标识符来自代码常量，用户值只能走绑定参数。
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.modules.leads.domain.entities import Conflict
from app.shared.domain.errors import NotFound


class SqlLeadRepository:
    def __init__(self, session: AsyncSession, owner_id: UUID):
        self.session, self.owner_id = session, owner_id

    async def rows(self, sql: str, **params) -> list[dict]:
        result = await self.session.execute(text(sql), {**params, "owner": self.owner_id})
        return [dict(row) for row in result.mappings()]

    async def one(self, sql: str, **params) -> dict:
        rows = await self.rows(sql, **params)
        if not rows:
            raise NotFound()
        return rows[0]

    async def exhibition(self, exhibition_id: UUID) -> dict:
        return await self.one(
            "SELECT * FROM app.exhibitions WHERE owner_id=:owner AND id=:id", id=exhibition_id
        )

    async def profile(self) -> dict:
        rows = await self.rows("SELECT * FROM app.profiles WHERE owner_id=:owner")
        return rows[0] if rows else {"company_background": "", "product_glossary": ""}

    async def summary(self, conversation_id: UUID) -> dict | None:
        await self.conversation(conversation_id)
        rows = await self.rows(
            """SELECT * FROM app.conversation_summaries
            WHERE owner_id=:owner AND conversation_id=:id""",
            id=conversation_id,
        )
        return rows[0] if rows else None

    async def summary_messages(self, conversation_id: UUID, after: int, through: int) -> list[dict]:
        await self.conversation(conversation_id)
        return await self.rows(
            """SELECT id,sequence,content,recorded_at FROM app.messages
            WHERE owner_id=:owner AND conversation_id=:id AND sequence>:after AND sequence<=:through
            ORDER BY sequence LIMIT 20""",
            id=conversation_id,
            after=after,
            through=through,
        )

    async def save_summary(
        self,
        conversation_id: UUID,
        version: int,
        message_id: UUID,
        sequence: int,
        content: str,
        model: str,
        prompt: str,
        usage: dict,
    ) -> dict:
        """调用方先锁客户；校验覆盖消息归属及版本，绝不让模型决定覆盖范围。"""
        message = await self.message(message_id)
        if message["conversation_id"] != conversation_id or message["sequence"] != sequence:
            raise Conflict("摘要覆盖范围与当前会话不符。")
        previous = await self.summary(conversation_id)
        if (previous["version"] if previous else 0) != version or (
            previous and sequence <= previous["through_sequence"]
        ):
            raise Conflict("摘要版本已变化，请重试读取最新上下文。")
        return await self.one(
            """INSERT INTO app.conversation_summaries
            (owner_id,conversation_id,content,through_sequence,through_message_id,version,
             model_id,prompt_version,token_usage)
            VALUES(:owner,:id,:content,:sequence,:message,:version,:model,:prompt,
                CAST(:usage AS jsonb))
            ON CONFLICT(owner_id,conversation_id) DO UPDATE SET content=:content,
                through_sequence=:sequence,through_message_id=:message,version=:version,
                model_id=:model,prompt_version=:prompt,token_usage=CAST(:usage AS jsonb),
                updated_at=now()
            RETURNING *""",
            id=conversation_id,
            content=content,
            sequence=sequence,
            message=message_id,
            version=version + 1,
            model=model,
            prompt=prompt,
            usage=json.dumps(usage),
        )

    async def update_run_context(self, run_id: UUID, context: dict) -> None:
        await self.rows(
            """UPDATE app.processing_runs
            SET context_snapshot=context_snapshot || CAST(:context AS jsonb)
            WHERE owner_id=:owner AND id=:id AND status='running' RETURNING id""",
            id=run_id,
            context=json.dumps(context, default=str),
        )

    async def create(self, exhibition_id: UUID, lead_id: UUID) -> dict:
        await self.exhibition(exhibition_id)
        inserted = await self.rows(
            """INSERT INTO app.leads(id,owner_id,exhibition_id) VALUES(:id,:owner,:exhibition)
               ON CONFLICT(id) DO NOTHING RETURNING id""",
            id=lead_id,
            exhibition=exhibition_id,
        )
        if inserted:
            await self.rows(
                """INSERT INTO app.conversations(id,owner_id,lead_id,exhibition_id)
                   VALUES(:id,:owner,:lead,:exhibition)
                   RETURNING id""",
                id=uuid4(),
                lead=lead_id,
                exhibition=exhibition_id,
            )
        lead = await self.lead(lead_id)
        if lead["exhibition_id"] != exhibition_id:
            raise Conflict("新建标识已用于其他展会，请重新开始录入。")
        return lead

    async def lead(self, lead_id: UUID, *, lock: bool = False) -> dict:
        return await self.one(
            """SELECT l.*,c.id AS conversation_id FROM app.leads l
               JOIN app.conversations c ON c.lead_id=l.id AND c.owner_id=l.owner_id
               WHERE l.owner_id=:owner AND l.id=:id"""
            + (" FOR UPDATE OF l" if lock else ""),
            id=lead_id,
        )

    @staticmethod
    def _lead_search_filter() -> str:
        """仅查已确认字段；参数化且转义通配符，避免输入 %/_ 改变搜索含义。"""
        return """(:pattern = '' OR concat_ws(' ',
                   l.confirmed_data->>'company', l.confirmed_data->>'country',
                   l.confirmed_data->>'contact_name', l.confirmed_data->>'product',
                   l.confirmed_data->>'requirements') ILIKE :pattern ESCAPE '\\')"""

    @staticmethod
    def _lead_pattern(query: str) -> str:
        if not query:
            return ""
        escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        return f"%{escaped}%"

    async def count(self, exhibition_id: UUID, query: str) -> int:
        """先校验展会归属，再计数；与列表共用过滤条件。"""
        await self.exhibition(exhibition_id)
        row = await self.one(
            """SELECT count(*) AS total FROM app.leads l
               WHERE l.owner_id=:owner AND l.exhibition_id=:id AND """
            + self._lead_search_filter(),
            id=exhibition_id,
            pattern=self._lead_pattern(query),
        )
        return row["total"]

    async def list(
        self, exhibition_id: UUID, offset: int, limit: int, query: str = ""
    ) -> list[dict]:
        await self.exhibition(exhibition_id)
        return await self.rows(
            """SELECT l.*, EXISTS(SELECT 1 FROM app.lead_drafts d
                 WHERE d.owner_id=:owner AND d.lead_id=l.id AND d.status='pending') AS has_draft
               FROM app.leads l WHERE l.owner_id=:owner AND l.exhibition_id=:id AND """
            + self._lead_search_filter()
            + " ORDER BY l.updated_at DESC,l.id LIMIT :limit OFFSET :offset",
            id=exhibition_id,
            limit=limit,
            offset=offset,
            pattern=self._lead_pattern(query),
        )

    async def details(self, lead_id: UUID) -> dict:
        lead = await self.lead(lead_id)
        messages = await self.messages(lead["conversation_id"])
        return {
            **lead,
            "messages": messages,
            "exhibition_name": (await self.exhibition(lead["exhibition_id"]))["name"],
            "older_messages_before": messages[0]["sequence"]
            if messages and messages[0]["sequence"] > 1
            else None,
            "draft": await self.pending(lead_id),
            "runs": await self.runs(messages[-1]["id"]) if messages else [],
        }

    async def public_conversation(self, exhibition_id: UUID) -> dict:
        """按展会幂等取得公共会话；唯一索引处理同时打开的两个页面。"""
        await self.exhibition(exhibition_id)
        await self.rows(
            """INSERT INTO app.conversations(id,owner_id,exhibition_id)
               VALUES(:id,:owner,:exhibition) ON CONFLICT DO NOTHING RETURNING id""",
            id=uuid4(),
            exhibition=exhibition_id,
        )
        return await self.one(
            """SELECT * FROM app.conversations WHERE owner_id=:owner
               AND exhibition_id=:exhibition AND lead_id IS NULL""",
            exhibition=exhibition_id,
        )

    async def conversation(self, conversation_id: UUID, *, lock: bool = False) -> dict:
        return await self.one(
            "SELECT * FROM app.conversations WHERE owner_id=:owner AND id=:id"
            + (" FOR UPDATE" if lock else ""),
            id=conversation_id,
        )

    async def messages(
        self, conversation_id: UUID, before: int | None = None, limit: int = 50
    ) -> list[dict]:
        await self.conversation(conversation_id)
        rows = await self.rows(
            """SELECT m.*,c.lead_id AS routed_lead_id FROM app.messages m
               LEFT JOIN app.messages r ON r.owner_id=m.owner_id AND r.id=m.routed_message_id
               LEFT JOIN app.conversations c ON c.owner_id=r.owner_id AND c.id=r.conversation_id
               WHERE m.owner_id=:owner AND m.conversation_id=:id
               AND m.sequence < :before ORDER BY m.sequence DESC LIMIT :limit""",
            id=conversation_id,
            before=before if before is not None else 2147483647,
            limit=limit,
        )
        return list(reversed(rows))

    async def message(self, message_id: UUID) -> dict:
        return await self.one(
            """SELECT m.*,c.lead_id,c.exhibition_id FROM app.messages m JOIN app.conversations c
               ON c.id=m.conversation_id AND c.owner_id=m.owner_id
               WHERE m.owner_id=:owner AND m.id=:id""",
            id=message_id,
        )

    async def delete_public_message(self, message_id: UUID) -> None:
        """仅删当前用户公共会话的原文；已分配的客户副本独立保留。"""
        await self.one(
            """DELETE FROM app.messages m USING app.conversations c
               WHERE m.owner_id=:owner AND m.id=:id
               AND c.owner_id=m.owner_id AND c.id=m.conversation_id
               AND c.lead_id IS NULL RETURNING m.id""",
            id=message_id,
        )

    async def submit(self, conversation_id: UUID, client_id: UUID, content: str) -> dict:
        conversation = await self.conversation(conversation_id)
        rows = await self.rows(
            """SELECT * FROM app.messages WHERE owner_id=:owner AND client_message_id=:key""",
            key=client_id,
        )
        if rows:
            if rows[0]["conversation_id"] != conversation_id or rows[0]["content"] != content:
                raise Conflict("消息标识已用于不同内容，原消息保持不变。")
            return rows[0]
        previous = await self.messages(conversation_id, limit=1)
        if (
            conversation["lead_id"] is not None
            and previous
            and not any(run["status"] == "succeeded" for run in await self.runs(previous[0]["id"]))
        ):
            raise Conflict("上一条记录还未整理成功，请先重试，避免跳过尚未处理的更正。")
        return await self.one(
            """INSERT INTO app.messages
               (id,owner_id,conversation_id,client_message_id,content,sequence,resolution)
               VALUES(:id,:owner,:conversation,:key,:content,:sequence,:resolution) RETURNING *""",
            id=uuid4(),
            conversation=conversation_id,
            key=client_id,
            content=content,
            sequence=previous[0]["sequence"] + 1 if previous else 1,
            resolution="needs_selection" if conversation["lead_id"] is None else None,
        )

    async def resolve_message(
        self, message_id: UUID, resolution: str, routed_id: UUID | None
    ) -> dict:
        return await self.one(
            """UPDATE app.messages SET resolution=:resolution,routed_message_id=:routed
               WHERE owner_id=:owner AND id=:id RETURNING *""",
            id=message_id,
            resolution=resolution,
            routed=routed_id,
        )

    async def preserve_recorded_at(self, message_id: UUID, source_id: UUID) -> dict:
        """分配可能晚于录入数天；相对日期仍以原文首次入库时间解释。"""
        return await self.one(
            """UPDATE app.messages SET recorded_at=(SELECT recorded_at FROM app.messages
               WHERE owner_id=:owner AND id=:source) WHERE owner_id=:owner AND id=:id
               RETURNING *""",
            id=message_id,
            source=source_id,
        )

    async def run(self, run_id: UUID) -> dict:
        return await self.one(
            "SELECT * FROM app.processing_runs WHERE owner_id=:owner AND id=:id", id=run_id
        )

    async def attempt(self, attempt_id: UUID) -> dict | None:
        rows = await self.rows(
            "SELECT * FROM app.processing_runs WHERE owner_id=:owner AND attempt_id=:id",
            id=attempt_id,
        )
        return rows[0] if rows else None

    async def runs(self, message_id: UUID) -> list[dict]:
        return await self.rows(
            """SELECT * FROM app.processing_runs WHERE owner_id=:owner AND message_id=:id
               ORDER BY started_at DESC,id DESC""",
            id=message_id,
        )

    async def start_run(
        self,
        message_id: UUID,
        attempt_id: UUID,
        model: str,
        prompt: str,
        context: dict | None = None,
    ) -> dict:
        return await self.one(
            """INSERT INTO app.processing_runs(id,owner_id,message_id,attempt_id,status,
               model_id,prompt_version,context_snapshot,schema_version)
               VALUES(:id,:owner,:message,:attempt,'running',:model,:prompt,
                      CAST(:context AS jsonb),:schema)
               RETURNING *""",
            id=uuid4(),
            message=message_id,
            attempt=attempt_id,
            model=model,
            prompt=prompt,
            context=json.dumps(context, default=str),
            schema="lead-patch-v1"
            if context and context.get("baseline") is not None
            else "lead-fields-v1",
        )

    async def finish_run(self, run_id: UUID, values: dict) -> dict:
        return await self.one(
            """UPDATE app.processing_runs SET status=:status, error_code=:error_code,
               draft_id=:draft_id, model_id=COALESCE(:model_id,model_id),
               token_usage=CAST(:token_usage AS jsonb), calls=:calls, latency_ms=:latency_ms,
               finished_at=now() WHERE owner_id=:owner AND id=:id RETURNING *""",
            id=run_id,
            status=values["status"],
            error_code=values.get("error_code"),
            draft_id=values.get("draft_id"),
            model_id=values.get("model_id"),
            token_usage=json.dumps(values.get("token_usage")),
            calls=values.get("calls", 0),
            latency_ms=values.get("latency_ms"),
        )

    async def draft(self, draft_id: UUID) -> dict:
        return await self.one(
            "SELECT * FROM app.lead_drafts WHERE owner_id=:owner AND id=:id", id=draft_id
        )

    async def pending(self, lead_id: UUID) -> dict | None:
        rows = await self.rows(
            """SELECT * FROM app.lead_drafts WHERE owner_id=:owner AND lead_id=:id
               AND status='pending'""",
            id=lead_id,
        )
        return rows[0] if rows else None

    async def new_draft(self, lead: dict, fields: dict) -> dict:
        return await self.one(
            """INSERT INTO app.lead_drafts
               (id,owner_id,lead_id,base_version,candidate_data,changed_fields)
               VALUES(:id,:owner,:lead,:version,CAST(:fields AS jsonb),CAST(:changes AS jsonb))
               RETURNING *""",
            id=uuid4(),
            lead=lead["id"],
            version=lead["version"],
            fields=json.dumps(fields),
            changes=json.dumps(
                [
                    key
                    for key, value in fields.items()
                    if value != (lead["confirmed_data"] or {}).get(key)
                ]
            ),
        )

    async def supersede(self, draft_id: UUID) -> None:
        await self.rows(
            """UPDATE app.lead_drafts SET status='superseded'
            WHERE owner_id=:owner AND id=:id RETURNING id""",
            id=draft_id,
        )

    async def edit_draft(self, draft_id: UUID, fields: dict) -> dict:
        draft = await self.draft(draft_id)
        lead = await self.lead(draft["lead_id"])
        return await self.one(
            """UPDATE app.lead_drafts
               SET candidate_data=CAST(:fields AS jsonb), revision=revision+1,
               changed_fields=CAST(:changes AS jsonb)
               WHERE owner_id=:owner AND id=:id RETURNING *""",
            id=draft_id,
            fields=json.dumps(fields),
            changes=json.dumps(
                [
                    key
                    for key, value in fields.items()
                    if value != (lead["confirmed_data"] or {}).get(key)
                ]
            ),
        )

    async def confirm(self, lead_id: UUID, draft_id: UUID, fields: dict) -> dict:
        await self.rows(
            """UPDATE app.leads SET confirmed_data=CAST(:fields AS jsonb),version=version+1,
               updated_at=now() WHERE owner_id=:owner AND id=:id RETURNING id""",
            id=lead_id,
            fields=json.dumps(fields),
        )
        await self.rows(
            """UPDATE app.lead_drafts SET status='confirmed' WHERE owner_id=:owner AND id=:id
               RETURNING id""",
            id=draft_id,
        )
        return await self.lead(lead_id)

    async def delete(self, lead_id: UUID) -> None:
        await self.rows(
            "DELETE FROM app.leads WHERE owner_id=:owner AND id=:id RETURNING id", id=lead_id
        )


class SqlLeadUnitOfWork:
    """每次调用创建短事务；上下文退出后提交，异常回滚并清除身份。"""

    def __init__(self, factory: async_sessionmaker, owner_id: UUID):
        self.factory, self.owner_id = factory, owner_id

    @asynccontextmanager
    async def __call__(self) -> AsyncIterator[SqlLeadRepository]:
        try:
            async with self.factory() as session, session.begin():
                await session.execute(
                    text("SELECT set_config('app.user_id',:id,true)"), {"id": str(self.owner_id)}
                )
                yield SqlLeadRepository(session, self.owner_id)
        except IntegrityError as exc:
            if getattr(exc.orig, "sqlstate", None) == "23505":
                raise Conflict("操作标识已存在，请重新加载后核对。") from None
            raise
