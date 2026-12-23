"""文字闭环用例：原文先提交，外部调用期间不持有数据库事务。

所有写入先锁客户这一聚合根，保持一致锁顺序；版本和处理租约防止并发覆盖。
追加消息以当前草稿/确认资料为基线，未声明的字段不更新，不混入别的客户资料。

团队权限（ADR 0014 第 6 节）：每个短事务的 Actor 由 UnitOfWork 加载（``repo.actor``），
服务层在写入前调用 ``require_creator_or_admin``，数据库策略和触发器再兜底。
响应附带 ``can_*`` 权限标记，前端不自行推导权限。
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import asdict
from datetime import UTC, datetime
from time import perf_counter
from uuid import UUID, uuid4

from pydantic import ValidationError

from app.modules.identity.domain.actor import Actor, require_creator_or_admin, require_epoch
from app.modules.leads.application.context import ContextBuilder, merge_changes
from app.modules.leads.application.contracts import (
    ExportRow,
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
from app.shared.domain.receipts import ReceiptKind

logger = logging.getLogger("uvicorn.error")


class LeadService:
    def __init__(
        self,
        unit: LeadUnitOfWork,
        extractor: LeadExtractor,
        summarizer: HistorySummarizer | None = None,
    ):
        self.unit, self.extractor = unit, extractor
        self.summarizer = summarizer

    async def create(
        self, exhibition_id: UUID, client_lead_id: UUID, epoch: UUID | None = None
    ) -> dict:
        async with self.unit() as repo:
            require_epoch(repo.actor, epoch)
            return lead_view(repo.actor, await repo.create(exhibition_id, client_lead_id))

    async def list(self, exhibition_id: UUID, offset: int, limit: int) -> dict:
        """一页客户；每行带录入人当前显示名和第一条记录的时间（EA-02b）。

        时间以 UTC ISO 8601 返回，前端按 ``exhibition_timezone`` 显示（Q7）。
        """
        async with self.unit() as repo:
            exhibition = await repo.exhibition(exhibition_id)
            rows = await repo.list(exhibition_id, offset, limit + 1)
            names = await repo.member_names()
            return {
                "items": [lead_view(repo.actor, row, names) for row in rows[:limit]],
                "next_offset": offset + limit if len(rows) > limit else None,
                "exhibition_timezone": exhibition["timezone"],
            }

    async def details(self, lead_id: UUID) -> dict:
        async with self.unit() as repo:
            # 读取同一客户的消息、草稿和版本也用短锁，避免混合两个确认版本。
            await repo.lead(lead_id, lock=True)
            details = await repo.details(lead_id)
            names = await repo.member_names()
            return {
                **lead_view(repo.actor, details, names),
                "messages": [message_view(repo.actor, row, names) for row in details["messages"]],
                "draft": draft_view(repo.actor, details["draft"], names),
            }

    async def messages(self, conversation_id: UUID, before: int | None = None) -> list[dict]:
        async with self.unit() as repo:
            rows = await repo.messages(conversation_id, before=before)
            names = await repo.member_names()
            return [message_view(repo.actor, row, names) for row in rows]

    async def has_older(self, conversation_id: UUID, sequence: int) -> bool:
        """序号有空号时，“序号大于 1”不代表还有更早的记录，要查实际条数。"""
        async with self.unit() as repo:
            return await repo.count_before(conversation_id, sequence) > 0

    async def public_conversation(self, exhibition_id: UUID) -> dict:
        async with self.unit() as repo:
            conversation = await repo.public_conversation(exhibition_id)
            rows = await repo.messages(conversation["id"])
            exhibition = await repo.exhibition(exhibition_id)
            return {
                **conversation,
                "exhibition_timezone": exhibition["timezone"],
                "messages": [message_view(repo.actor, r) for r in rows],
            }

    async def resolve(
        self, message_id: UUID, target: str, lead_id: UUID | None, epoch: UUID | None = None
    ) -> dict:
        """显式分配公共原文；同一短事务内复制原文并记录分配结果。

        不让模型猜客户。先锁公共会话，再锁目标客户；重复选择返回原结果，
        不同选择返回冲突。类似 .NET 的事务用例，await 不表示另开事务。
        新客户 ID 由客户端生成，网络重试复用；分配失败连新建客户一起回滚。

        复制出的记录保留原文的录入人和时间（ADR 0014 第 5 节）：Excel 的记录时间、录入人
        和“谁能确认这条记录触发的草稿”都不因分配而改变。原文录入人不是本人时
        （管理员分配从被移除成员转交来的随手记），数据库只允许管理员这样写。
        """
        async with self.unit() as repo:
            require_epoch(repo.actor, epoch)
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
            routed = await repo.submit(
                lead["conversation_id"], uuid4(), source["content"], copy_from=source
            )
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

    async def delete_lead_message(self, message_id: UUID) -> None:
        """删除客户会话中的一条记录（Q1）：录入人或管理员。同一事务内：

        1. 替代这条记录触发的待确认草稿（数据库触发器在外键置空时也会兜底）；
        2. 删除记录（processing_runs 级联删除，已确认草稿的触发记录置空）；
        3. 删除滚动摘要，下次整理时重建，因为摘要可能包含被删的内容。

        已确认资料不回滚；序号留空号，不重新编号。
        """
        async with self.unit() as repo:
            message = await repo.message(message_id)
            if message["lead_id"] is None:
                raise Conflict("这条是随手记原文，请在展会随手记中删除。")
            await repo.lead(message["lead_id"], lock=True)
            require_creator_or_admin(repo.actor, message["created_by"])
            await repo.supersede_for_message(message_id)
            await repo.delete_lead_message(message_id)
            await repo.delete_summary(message["conversation_id"])

    async def submit(
        self,
        conversation_id: UUID,
        client_id: UUID,
        content: str,
        epoch: UUID | None = None,
        client_captured_at: datetime | None = None,
    ) -> dict:
        async with self.unit() as repo:
            require_epoch(repo.actor, epoch)
            conversation = await repo.conversation(conversation_id)
            if conversation["lead_id"] is None:
                await repo.conversation(conversation_id, lock=True)
            else:
                await repo.lead(conversation["lead_id"], lock=True)
            message = await repo.submit(conversation_id, client_id, content, client_captured_at)
            return message_view(repo.actor, message, await repo.member_names())

    async def run(self, run_id: UUID) -> dict:
        async with self.unit() as repo:
            return await repo.run(run_id)

    async def process(self, message_id: UUID, attempt_id: UUID) -> dict:
        """三段：提交 running → 无事务调用模型 → 核对租约保存草稿/失败。

        同 attempt_id 重放返回原运行。显式重试需新 attempt_id；成功消息不会再次收费。
        进程崩溃遗留的运行在 120 秒后允许新尝试，晚到的旧响应不能写入草稿。

        提交回执（EA-22，架构师 D1 决定选 A）：整理的回执表示“用这个 attempt_id 新建了运行”，
        编号属于哪条记录由运行行决定（attempt_id 唯一）。顺序与其他四个接口不同：

        1. 只读检查编号没有被别的种类用过（否则 409）；
        2. 读记录、锁客户；
        3. 已有这个 attempt_id 的运行：属于这条记录 → 原样返回（不调用模型）；属于另一条 → 409；
        4. 提前返回已成功或租约内的运行时**不写回执**——这次没有新建运行，编号也就没被绑定；
        5. 新建运行之前在同一事务里占用回执；第一段事务失败时回执和运行一起消失。

        为什么不在最前面占用：最前面占用后若走第 4 步，会留下一张没有运行的回执，之后这个编号
        用到别的记录上就分不清（QA EA-QA-11 D1）。相同编号的并发请求在同一客户行锁上排队；
        不同客户的两条记录用同一个编号时，后到的在回执主键上等待，见 ``_attempt_taken``。
        """
        async with self.unit() as repo:
            await repo.require_unused_by_other_kind(attempt_id, ReceiptKind.PROCESS)
            message = await repo.message(message_id)
            if message["lead_id"] is None:
                raise Conflict("请先为这条展会记录选择客户，再进入客户页面整理。")
            lead = await repo.lead(message["lead_id"], lock=True)
            if existing := await self._run_for_attempt(repo, message_id, attempt_id):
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
            team = await repo.team_context()
            previous = await repo.messages(
                message["conversation_id"], before=message["sequence"], limit=10
            )
            source = ContextBuilder().build(
                message,
                lead,
                baseline_draft,
                exhibition,
                team,
                previous,
                # 删除记录会留空号，此前的记录条数要按实际存在的行统计。
                await repo.count_before(message["conversation_id"], message["sequence"]),
            )
            source, summary_plan = await prepare_summary(repo, message["conversation_id"], source)
            if not await repo.claim(attempt_id, ReceiptKind.PROCESS):
                # 别的请求刚用这个编号新建了运行（另一个客户的记录，没在同一行锁上排队）。
                return await self._attempt_taken(repo, message_id, attempt_id)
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
                draft = await repo.new_draft(current, fields, trigger=message)
                values.update(
                    status="succeeded",
                    error_code=None,
                    draft_id=draft["id"],
                    model_id=result.model_id,
                    token_usage=result.token_usage,
                    calls=result.calls,
                )
            return await repo.finish_run(run["id"], values)

    @staticmethod
    async def _run_for_attempt(repo, message_id: UUID, attempt_id: UUID) -> dict | None:
        """这个 attempt_id 已建的运行：属于这条记录就返回它，属于另一条记录 409，没有返回 None。"""
        existing = await repo.attempt(attempt_id)
        if existing and existing["message_id"] != message_id:
            raise Conflict("处理标识已用于另一条消息。")
        return existing

    async def _attempt_taken(self, repo, message_id: UUID, attempt_id: UUID) -> dict:
        """占用回执时发现它已存在：不当作成功，也不撞唯一约束变成 500，重新按运行判断。

        回执和运行在同一事务写入，所以回执已提交就一定有运行；万一没有（不应出现）也按 409。
        """
        if existing := await self._run_for_attempt(repo, message_id, attempt_id):
            return existing
        raise Conflict("处理标识已用于另一条消息。")

    async def manual_draft(self, lead_id: UUID, base_version: int) -> dict:
        """修改已确认资料（手工草稿）：只有客户创建人或管理员能发起（Q2），确认人是发起人。"""
        async with self.unit() as repo:
            lead = await repo.lead(lead_id, lock=True)
            require_creator_or_admin(repo.actor, lead["created_by"])
            LeadVersion(lead_id, lead["version"]).require_version(base_version)
            names = await repo.member_names()
            if pending := await repo.pending(lead_id):
                return draft_view(repo.actor, pending, names)
            if lead["confirmed_data"] is None:
                raise Conflict("尚无已确认记录，请先完成原文整理。")
            return draft_view(repo.actor, await repo.new_draft(lead, lead["confirmed_data"]), names)

    async def edit(
        self, draft_id: UUID, revision: int, fields: LeadFieldsV1, request_id: UUID
    ) -> dict:
        """编辑草稿：草稿的确认人或管理员（Q2）；其他成员要更正就补记。

        ``request_id`` 是提交回执 ID（EA-22）：重放时返回草稿当前状态，不再检查 revision、
        不再递增 revision；草稿已删除或不可见 → 404。
        """
        async with self.unit() as repo:
            if not await repo.claim(request_id, ReceiptKind.DRAFT_EDIT):
                return draft_view(repo.actor, await repo.draft(draft_id), await repo.member_names())
            draft = await repo.draft(draft_id)
            await repo.lead(draft["lead_id"], lock=True)
            draft = await repo.draft(draft_id)
            require_creator_or_admin(repo.actor, draft["confirmer_id"])
            if draft["status"] != "pending" or draft["revision"] != revision:
                raise Conflict("草稿已变化，请重新加载后核对；你的输入仍保留在页面。")
            saved = await repo.edit_draft(draft_id, fields.model_dump(mode="json"))
            return draft_view(repo.actor, saved, await repo.member_names())

    async def confirm(
        self, draft_id: UUID, revision: int, base_version: int, request_id: UUID
    ) -> dict:
        """确认草稿：草稿的确认人（触发记录的录入人）或管理员（Q1）。

        ``request_id`` 是提交回执 ID（EA-22）。回执检查必须在任何版本检查之前：第一次确认
        成功后客户版本已经 +1，重放如果先比版本就会误报 409。重放返回客户当前状态，
        不递增版本；草稿或客户已删除/不可见 → 404。

        不是重放、草稿却已确认（别人或我用另一个 ID 确认过）：返回 409，而不是成功——
        网络重试已经由回执处理，这里返回成功会让“别人确认的”被当成“我确认的”，并给我写下回执。
        """
        async with self.unit() as repo:
            if not await repo.claim(request_id, ReceiptKind.DRAFT_CONFIRM):
                draft = await repo.draft(draft_id)
                return lead_view(repo.actor, await repo.lead(draft["lead_id"]))
            draft = await repo.draft(draft_id)
            lead = await repo.lead(draft["lead_id"], lock=True)
            draft = await repo.draft(draft_id)
            require_creator_or_admin(repo.actor, draft["confirmer_id"])
            if draft["revision"] != revision or draft["base_version"] != base_version:
                raise Conflict("草稿版本已变化，请重新加载核对。")
            if draft["status"] == "confirmed":
                raise Conflict("草稿已被确认或替代，请重新加载最新草稿。", "DRAFT_STATE_CHANGED")
            if draft["status"] != "pending":
                raise Conflict("此草稿已被后续记录替代，请重新加载最新草稿。")
            LeadVersion(lead["id"], lead["version"]).require_version(base_version)
            return lead_view(repo.actor, await repo.confirm(lead["id"], draft_id))

    async def delete(self, lead_id: UUID) -> None:
        """删除整个客户：客户创建人（第一个录入的人）或管理员（Q1）。"""
        async with self.unit() as repo:
            lead = await repo.lead(lead_id, lock=True)
            require_creator_or_admin(repo.actor, lead["created_by"])
            await repo.delete(lead_id)

    async def export_rows(self, exhibition_id: UUID) -> tuple[list[ExportRow], int, str]:
        """返回 (可导出的行, 因格式不合规被跳过的条数, 展会时区)。

        数据库只保证 confirmed_data 是 JSON 对象；单条不合规时跳过并记录日志（只记客户 ID
        和错误类型，不记内容），跳过数通过响应头告诉调用方，不静默丢弃，也不让整个导出 500。

        记录时间和录入人与列表来自同一个 SQL 片段（``repo.list``），两处不会不一致；
        显示名在同一个事务里读取，是导出那一刻的当前名字（Q12）。
        """
        async with self.unit() as repo:
            exhibition = await repo.exhibition(exhibition_id)
            # MVP 限制单次导出规模，避免意外耗尽内存；上限后明确报错，绝不静默截断。
            rows = await repo.list(exhibition_id, 0, 10001)
            if len(rows) > 10000:
                raise Conflict("单次导出最多支持 10000 条客户，请联系管理员分批导出。")
            names = await repo.member_names()
        exported, skipped = [], 0
        for row in rows:
            if row["confirmed_data"] is None:
                continue
            try:
                exported.append(
                    ExportRow(
                        fields=LeadFieldsV1.model_validate(row["confirmed_data"]).model_dump(
                            mode="json"
                        ),
                        record_time=row["first_captured_at"],
                        exhibition_name=exhibition["name"],
                        recorder_name=names.get(row["recorder_id"], ""),
                    )
                )
            except ValidationError as exc:
                skipped += 1
                logger.warning(
                    "export_row_skipped lead_id=%s error_type=%s", row["id"], type(exc).__name__
                )
        return exported, skipped, exhibition["timezone"]


def lead_view(actor: Actor, lead: dict, names: dict[UUID, str] | None = None) -> dict:
    """客户响应附带权限标记：can_delete（Q1）、can_start_manual_draft（Q2）。

    权限只看 ``leads.created_by`` 和管理员角色，由服务端算好；不跟随显示用的“录入人”
    （第一条记录的录入人，EA-02b），前端也不能据录入人推断权限。

    行里有 ``recorder_id``（来自 ``FIRST_RECORD_COLUMNS``）时换成 ``recorder_name``：
    当前显示名；ID 不在名单里时给空字符串，不让列表或导出失败。
    """
    can_manage = actor.can_act_for(lead["created_by"])
    view = {**lead, "can_delete": can_manage, "can_start_manual_draft": can_manage}
    if "recorder_id" in view:
        view["recorder_name"] = (names or {}).get(view.pop("recorder_id"), "")
    return view


def message_view(actor: Actor, message: dict, names: dict[UUID, str] | None = None) -> dict:
    """记录响应附带 can_delete：客户记录看录入人或管理员；随手记只有持有人。

    给了 ``names`` 时加 ``created_by_name``：这条记录录入人的当前显示名（Q12），找不到时为空。
    """
    if message["conversation_kind"] == "notes":
        can_delete = message["notes_holder_id"] == actor.user_id
    else:
        can_delete = actor.can_act_for(message["created_by"])
    view = {**message, "can_delete": can_delete}
    if names is not None:
        view["created_by_name"] = names.get(message["created_by"], "")
    return view


def draft_view(actor: Actor, draft: dict | None, names: dict[UUID, str]) -> dict | None:
    """草稿响应附带 can_edit/can_confirm 和确认人当前显示名（Q1、Q2、Q12）。"""
    if draft is None:
        return None
    allowed = draft["status"] == "pending" and actor.can_act_for(draft["confirmer_id"])
    return {
        **draft,
        "can_edit": allowed,
        "can_confirm": allowed,
        "confirmer_name": names.get(draft["confirmer_id"]),
    }
