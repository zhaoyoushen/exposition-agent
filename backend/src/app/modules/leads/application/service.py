"""文字闭环用例：原文先提交，外部调用期间不持有数据库事务。

所有写入先锁客户这一聚合根，保持一致锁顺序；版本和处理租约防止并发覆盖。
追加消息以当前草稿/确认资料为基线，未声明的字段不更新，不混入别的客户资料。
"""

from __future__ import annotations

import asyncio
from dataclasses import asdict
from datetime import UTC, datetime
from time import perf_counter
from uuid import UUID, uuid4

from app.modules.leads.application.context import ContextBuilder, merge_changes
from app.modules.leads.application.contracts import (
    ExtractionFailed,
    LeadExtractor,
    LeadFieldsV1,
)
from app.modules.leads.application.ports import LeadUnitOfWork
from app.modules.leads.application.summaries import (
    HistorySummarizer,
    prepare_summary,
    update_summary,
)
from app.modules.leads.domain.entities import Conflict, LeadVersion


class LeadService:
    def __init__(
        self,
        unit: LeadUnitOfWork,
        extractor: LeadExtractor,
        summarizer: HistorySummarizer | None = None,
    ):
        self.unit, self.extractor = unit, extractor
        self.summarizer = summarizer

    async def create(self, exhibition_id: UUID, client_lead_id: UUID) -> dict:
        async with self.unit() as repo:
            return await repo.create(exhibition_id, client_lead_id)

    async def create_with_message(
        self, exhibition_id: UUID, client_lead_id: UUID, client_message_id: UUID, content: str
    ) -> dict:
        """首次有核对文字时，在一个短事务内创建客户及原文。

        与 .NET 的事务服务方法类似：没有文字就不会调用此用例；任一写入失败
        会一起回滚，重试复用两个客户端 ID，避免点击或网络重试留下空客户。
        模型整理另走短事务之外的既有流程。
        """
        async with self.unit() as repo:
            lead = await repo.create(exhibition_id, client_lead_id)
            await repo.lead(client_lead_id, lock=True)
            message = await repo.submit(lead["conversation_id"], client_message_id, content)
            return {"lead_id": lead["id"], "message_id": message["id"]}

    async def list(self, exhibition_id: UUID, offset: int, limit: int, query: str = "") -> dict:
        """按当前展会筛选已确认字段并分页；总数供网页绘制页码。"""
        async with self.unit() as repo:
            total = await repo.count(exhibition_id, query)
            rows = await repo.list(exhibition_id, offset, limit, query)
            return {
                "items": rows,
                "total": total,
                "next_offset": offset + limit if offset + limit < total else None,
            }

    async def details(self, lead_id: UUID) -> dict:
        async with self.unit() as repo:
            # 读取同一客户的消息、草稿和版本也用短锁，避免混合两个确认版本。
            await repo.lead(lead_id, lock=True)
            return await repo.details(lead_id)

    async def messages(self, conversation_id: UUID, before: int | None = None) -> list[dict]:
        async with self.unit() as repo:
            return await repo.messages(conversation_id, before=before)

    async def public_conversation(self, exhibition_id: UUID) -> dict:
        async with self.unit() as repo:
            conversation = await repo.public_conversation(exhibition_id)
            return {**conversation, "messages": await repo.messages(conversation["id"])}

    async def resolve(self, message_id: UUID, target: str, lead_id: UUID | None) -> dict:
        """显式分配公共原文；同一短事务内复制原文并记录分配结果。

        不让模型猜客户。先锁公共会话，再锁目标客户；重复选择返回原结果，
        不同选择返回冲突。类似 .NET 的事务用例，await 不表示另开事务。
        新客户 ID 由客户端生成，网络重试复用；分配失败连新建客户一起回滚。
        """
        async with self.unit() as repo:
            source = await repo.message(message_id)
            if source["lead_id"] is not None:
                raise Conflict("只有展会公共记录需要选择客户。")
            await repo.conversation(source["conversation_id"], lock=True)
            source = await repo.message(message_id)
            if source["resolution"] != "needs_selection":
                if source["resolution"] == "note" and target == "note":
                    return source
                if source["resolution"] == "customer" and source["routed_message_id"]:
                    routed = await repo.message(source["routed_message_id"])
                    if target != "note" and routed["lead_id"] == lead_id:
                        return {**source, "routed_lead_id": lead_id}
                raise Conflict("这条记录已分配或目标客户已删除，请重新加载核对。")
            if target == "note":
                return await repo.resolve_message(message_id, "note", None)
            if target == "new":
                await repo.create(source["exhibition_id"], lead_id)
            lead = await repo.lead(lead_id, lock=True)
            if lead["exhibition_id"] != source["exhibition_id"]:
                raise Conflict("请选择当前展会的客户。")
            routed = await repo.submit(lead["conversation_id"], uuid4(), source["content"])
            await repo.preserve_recorded_at(routed["id"], message_id)
            resolved = await repo.resolve_message(message_id, "customer", routed["id"])
            return {**resolved, "routed_lead_id": lead["id"]}

    async def delete_public_message(self, message_id: UUID) -> None:
        """锁公共会话后删除展会原文，避免与并发分配交错；客户副本不受影响。"""
        async with self.unit() as repo:
            source = await repo.message(message_id)
            if source["lead_id"] is not None:
                raise Conflict("只能在展会随手记中删除公共记录。")
            await repo.conversation(source["conversation_id"], lock=True)
            await repo.delete_public_message(message_id)

    async def submit(self, conversation_id: UUID, client_id: UUID, content: str) -> dict:
        async with self.unit() as repo:
            conversation = await repo.conversation(conversation_id)
            if conversation["lead_id"] is None:
                await repo.conversation(conversation_id, lock=True)
            else:
                await repo.lead(conversation["lead_id"], lock=True)
            return await repo.submit(conversation_id, client_id, content)

    async def run(self, run_id: UUID) -> dict:
        async with self.unit() as repo:
            return await repo.run(run_id)

    async def process(self, message_id: UUID, attempt_id: UUID) -> dict:
        """三段：提交 running → 无事务调用模型 → 核对租约保存草稿/失败。

        同 attempt_id 重放返回原运行。显式重试需新 attempt_id；成功消息不会再次收费。
        进程崩溃遗留的运行在 120 秒后允许新尝试，晚到的旧响应不能写入草稿。
        """
        async with self.unit() as repo:
            message = await repo.message(message_id)
            if message["lead_id"] is None:
                raise Conflict("请先为这条展会记录选择客户，再进入客户页面整理。")
            lead = await repo.lead(message["lead_id"], lock=True)
            existing = await repo.attempt(attempt_id)
            if existing:
                if existing["message_id"] != message_id:
                    raise Conflict("处理标识已用于另一条消息。")
                return existing
            runs = await repo.runs(message_id)
            for previous in runs:
                if previous["status"] == "succeeded":
                    return previous
                if previous["status"] == "running":
                    age = (datetime.now(UTC) - previous["started_at"]).total_seconds()
                    if age < 120:
                        return previous
                    await repo.finish_run(
                        previous["id"],
                        {
                            "status": "failed",
                            "error_code": "RUN_EXPIRED",
                        },
                    )
            latest = await repo.messages(message["conversation_id"], limit=1)
            if latest[-1]["id"] != message_id:
                raise Conflict("只能处理最新记录；旧记录不会覆盖后续的更正。")
            baseline_draft = await repo.pending(lead["id"])
            exhibition = await repo.exhibition(lead["exhibition_id"])
            profile = await repo.profile()
            previous = await repo.messages(
                message["conversation_id"], before=message["sequence"], limit=10
            )
            source = ContextBuilder().build(
                message,
                lead,
                baseline_draft,
                exhibition,
                profile,
                previous,
                message["sequence"] - 1,
            )
            source, summary_plan = await prepare_summary(repo, message["conversation_id"], source)
            run = await repo.start_run(
                message_id,
                attempt_id,
                self.extractor.model_id,
                ("lead-update-summary-v2" if source.omitted_history_count else "lead-update-v1")
                if source.baseline is not None
                else self.extractor.prompt_version,
                {
                    **asdict(source),
                    "base_version": lead["version"],
                    "draft_id": baseline_draft["id"] if baseline_draft else None,
                    "draft_revision": baseline_draft["revision"] if baseline_draft else None,
                },
            )

        started = perf_counter()
        result, error = None, None
        failed_calls, failed_usage = 0, {}
        try:
            async with asyncio.timeout(75):
                source = await update_summary(
                    self.unit,
                    self.summarizer,
                    lead["id"],
                    message["conversation_id"],
                    run["id"],
                    source,
                    summary_plan,
                )
                result = await self.extractor.extract(source)
        except TimeoutError:
            error = "EXTRACTION_TIMEOUT"
        except ExtractionFailed as exc:
            error = exc.code
            failed_calls, failed_usage = exc.calls, exc.token_usage
        # 未知异常交给全局处理；保留已提交的 running，租约到期可重试。

        async with self.unit() as repo:
            current = await repo.lead(lead["id"], lock=True)
            active = await repo.run(run["id"])
            if active["status"] != "running":
                raise Conflict("本次处理已过期，请加载最新处理结果。")
            values = {
                "status": "failed",
                "error_code": error,
                "latency_ms": round((perf_counter() - started) * 1000),
                "calls": failed_calls,
                "token_usage": failed_usage,
            }
            if result is not None:
                values.update(
                    calls=result.calls, token_usage=result.token_usage, model_id=result.model_id
                )
                pending = await repo.pending(lead["id"])

                def fingerprint(draft: dict | None) -> tuple | None:
                    return (draft["id"], draft["revision"]) if draft else None

                if current["version"] != lead["version"] or fingerprint(pending) != fingerprint(
                    baseline_draft
                ):
                    values.update(error_code="CONTEXT_CHANGED")
                    return await repo.finish_run(run["id"], values)
                try:
                    fields = merge_changes(source.baseline, result.fields, result.changed_fields)
                except ValueError:
                    values.update(error_code="INVALID_MODEL_OUTPUT")
                    return await repo.finish_run(run["id"], values)
                if pending:
                    await repo.supersede(pending["id"])
                draft = await repo.new_draft(current, fields)
                values.update(
                    status="succeeded",
                    error_code=None,
                    draft_id=draft["id"],
                    model_id=result.model_id,
                    token_usage=result.token_usage,
                    calls=result.calls,
                )
            return await repo.finish_run(run["id"], values)

    async def manual_draft(self, lead_id: UUID, base_version: int) -> dict:
        async with self.unit() as repo:
            lead = await repo.lead(lead_id, lock=True)
            LeadVersion(lead_id, lead["version"]).require_version(base_version)
            if pending := await repo.pending(lead_id):
                return pending
            if lead["confirmed_data"] is None:
                raise Conflict("尚无已确认记录，请先完成原文整理。")
            return await repo.new_draft(lead, lead["confirmed_data"])

    async def edit(self, draft_id: UUID, revision: int, fields: LeadFieldsV1) -> dict:
        async with self.unit() as repo:
            draft = await repo.draft(draft_id)
            await repo.lead(draft["lead_id"], lock=True)
            draft = await repo.draft(draft_id)
            if draft["status"] != "pending" or draft["revision"] != revision:
                raise Conflict("草稿已变化，请重新加载后核对；你的输入仍保留在页面。")
            return await repo.edit_draft(draft_id, fields.model_dump(mode="json"))

    async def confirm(self, draft_id: UUID, revision: int, base_version: int) -> dict:
        async with self.unit() as repo:
            draft = await repo.draft(draft_id)
            lead = await repo.lead(draft["lead_id"], lock=True)
            draft = await repo.draft(draft_id)
            if draft["revision"] != revision or draft["base_version"] != base_version:
                raise Conflict("草稿版本已变化，请重新加载核对。")
            if draft["status"] == "confirmed":
                return lead  # 网络重试同一确认，不重复递增版本，也不覆盖后来的版本。
            if draft["status"] != "pending":
                raise Conflict("此草稿已被后续记录替代，请重新加载最新草稿。")
            LeadVersion(lead["id"], lead["version"]).require_version(base_version)
            fields = LeadFieldsV1.model_validate(draft["candidate_data"])
            return await repo.confirm(lead["id"], draft_id, fields.model_dump(mode="json"))

    async def delete(self, lead_id: UUID) -> None:
        async with self.unit() as repo:
            await repo.lead(lead_id, lock=True)
            await repo.delete(lead_id)

    async def export_rows(self, exhibition_id: UUID) -> list[dict]:
        async with self.unit() as repo:
            # MVP 限制单次导出规模，避免意外耗尽内存；上限后明确报错，绝不静默截断。
            rows = await repo.list(exhibition_id, 0, 10001)
            if len(rows) > 10000:
                raise Conflict("单次导出最多支持 10000 条客户，请联系管理员分批导出。")
            return [row["confirmed_data"] for row in rows if row["confirmed_data"] is not None]
