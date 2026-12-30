"""文字闭环用例：原文先提交，AI 整理在后台进行，外部调用期间不持有数据库事务。

EA-05/06（ADR 0017）：提交记录的请求只登记整理运行（``processing.reconcile``），提交后交给
进程内执行器（``RunScheduler``）就返回；执行器再调用 ``execute``。会返回整理状态的读取
先接手本团队中断的运行（``_resume_stale``）。

所有写入先锁客户这一聚合根，保持一致锁顺序；版本和处理租约防止并发覆盖。
追加消息以当前草稿/确认资料为基线，未声明的字段不更新，不混入别的客户资料。

团队权限（ADR 0014 第 6 节）：每个短事务的 Actor 由 UnitOfWork 加载（``repo.actor``），
服务层在写入前调用 ``require_creator_or_admin``，数据库策略和触发器再兜底。
响应附带 ``can_*`` 权限标记，前端不自行推导权限。
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from datetime import datetime
from time import perf_counter
from uuid import UUID, uuid4

from pydantic import ValidationError

from app.modules.identity.domain.actor import Actor, require_creator_or_admin, require_epoch
from app.modules.leads.application.card_contracts import dump_card_facts, dump_conflicts
from app.modules.leads.application.card_run import run_extraction
from app.modules.leads.application.contracts import (
    DETECTING_PROMPT_VERSIONS,
    ExportRow,
    ExtractionFailed,
    LeadExtractor,
    LeadFieldsV1,
)
from app.modules.leads.application.followup_email import (
    EmailWriter,
    FollowupEmail,
    Sender,
    generate_followup_email,
)
from app.modules.leads.application.ports import LeadUnitOfWork, RunScheduler
from app.modules.leads.application.processing import (
    LEASE_SECONDS,
    START_DELAY_SECONDS,
    SUPERSEDED,
    CustomerProcessing,
    Reconciled,
    auto_retry_delay,
    customer_processing,
    input_ids,
    load_baseline,
    prepare_input,
    reconcile,
    same_fingerprint,
)
from app.modules.leads.application.review import (
    attach_split_prompt,
    draft_conflict,
    draft_view,
    empties_customer,
    open_prompt,
    prompt_decided,
    split_plan,
)
from app.modules.leads.application.summaries import HistorySummarizer, update_summary
from app.modules.leads.domain.entities import Conflict, LeadVersion
from app.shared.domain.errors import Forbidden, NotFound
from app.shared.domain.receipts import ReceiptKind

logger = logging.getLogger("uvicorn.error")

#: 后台执行时这些异常表示“运行已不归我管”：记录/客户删了、执行人被移除、运行被替代。
QUIET_END = (NotFound, Forbidden, Conflict)


@dataclass
class Dispatch:
    """一次事务里登记/替代的运行；事务提交之后才交给执行器（未提交的运行执行器读不到）。"""

    user_id: UUID | None = None
    scheduled: list[tuple[UUID, float]] = field(default_factory=list)
    cancelled: list[UUID] = field(default_factory=list)


class LeadService:
    """客户用例。``scheduler`` 为 None 时只登记运行不执行（测试可显式调用 ``execute``）。"""

    def __init__(
        self,
        unit: LeadUnitOfWork,
        extractor: LeadExtractor,
        summarizer: HistorySummarizer | None = None,
        scheduler: RunScheduler | None = None,
    ):
        self.unit, self.extractor = unit, extractor
        self.summarizer = summarizer
        self.scheduler = scheduler

    async def create(
        self, exhibition_id: UUID, client_lead_id: UUID, epoch: UUID | None = None
    ) -> dict:
        async with self.unit() as repo:
            require_epoch(repo.actor, epoch)
            return lead_view(repo.actor, await repo.create(exhibition_id, client_lead_id))

    async def list(
        self,
        exhibition_id: UUID,
        offset: int,
        limit: int,
        q: str | None = None,
        lead_filter: str = "all",
    ) -> dict:
        """一页客户卡片（EA-19）；每行带录入人当前显示名、第一条记录的时间（EA-02b）、
        汇总整理状态（EA-05+06），以及服务器算好的 ``confirmation_state``、``display``、
        ``can_confirm``（见 ``card_view``）。

        - ``q``：按公司名和联系人搜索（EA-07 D3）；``lead_filter``（接口参数 ``filter``）：
          all / pending / confirmed / mine。两者同时给出时取交集（条件见 ``lead_conditions``）。
        - ``counts.pending``：“待确认”按钮上的数字，只在第一页（``offset=0``）计算，不受 ``q``
          影响；翻页时为 None，前端沿用第一页的值（架构师 Q11）。
        - ``filter``、``q`` 回显服务器实际用的值（``q`` 已去首尾空白），前端用来写无结果的说明。

        时间以 UTC ISO 8601 返回，前端按 ``exhibition_timezone`` 显示（Q7）。只读，没有副作用
        （``_resume_stale`` 接手本团队过期运行除外，ADR 0017）。
        """
        await self._resume_stale()
        async with self.unit() as repo:
            exhibition = await repo.exhibition(exhibition_id)
            rows = await repo.list(exhibition_id, offset, limit + 1, q=q, status=lead_filter)
            names = await repo.member_names()
            # 每位客户的汇总整理状态（idle / processing / failed，与详情的 processing.state
            # 同一套词）：单独查询，不改列表 SQL。
            states = await repo.processing_states([row["id"] for row in rows[:limit]])
            pending = (
                await repo.count_leads(exhibition_id, status="pending") if offset == 0 else None
            )
            view = {
                "items": [
                    {
                        **card_view(repo.actor, row, names),
                        "processing_state": states.get(row["id"], "idle"),
                    }
                    for row in rows[:limit]
                ],
                "next_offset": offset + limit if len(rows) > limit else None,
                "exhibition_timezone": exhibition["timezone"],
                "counts": {"pending": pending} if pending is not None else None,
                "filter": lead_filter,
                "q": q,
            }
        return view

    async def export_summary(self, exhibition_id: UUID) -> dict:
        """导出前的计数（EA-19，PO Q3）：``exportable`` = 已确认的客户（M，与首页“已确认”同一个
        ``count_confirmed``，这里不按人）；``unconfirmed`` = 从没确认过的客户（N，全队，含整理中、
        整理失败）。同一个只读事务。界面的“已导出 M 位”不用它，用导出响应头 ``X-Export-Rows``：
        读计数和真正导出之间可能有人确认或删除客户（架构师 Q11）。
        """
        async with self.unit() as repo:
            await repo.exhibition(exhibition_id)
            return {
                "exportable": await repo.count_confirmed(exhibition_id),
                "unconfirmed": await repo.count_unconfirmed(exhibition_id),
            }

    async def details(self, lead_id: UUID) -> dict:
        """客户详情：每条记录带整理状态和删除后果，客户带整理汇总（第 9 节）。"""
        await self._resume_stale()
        async with self.unit() as repo:
            # 读取同一客户的消息、草稿和版本也用短锁，避免混合两个确认版本。
            lead = await repo.lead(lead_id, lock=True)
            details = await repo.details(lead_id)
            names = await repo.member_names()
            state = await customer_processing(repo, lead)
            view = {
                **lead_view(repo.actor, details, names),
                # 和客户列表的行同一套卡片字段（列表轮询时改读详情来更新被挤出第一页的卡片）。
                **card_fields(repo.actor, details["confirmed_data"], details["draft"]),
                "messages": [
                    message_view(repo.actor, row, state, names) for row in details["messages"]
                ],
                "draft": await attach_split_prompt(
                    repo, lead, draft_view(repo.actor, details["draft"], names), names
                ),
                "processing": state.summary(),
            }
        return view

    async def followup_email(
        self, lead_id: UUID, writer: EmailWriter, slots: asyncio.Semaphore
    ) -> FollowupEmail:
        """英文跟进邮件草稿（EA-10）：本团队任何成员都能写。只读，草稿不保存。

        短事务读完就结束，再调用模型（最多 45 秒），期间不占数据库连接。失败语义见
        ``generate_followup_email``；客户不存在或不属于本团队时 404。
        """
        async with self.unit() as repo:
            row = await repo.email_source(lead_id)
        sender = Sender(row["sender_name"], row["company_name"], row["email_signature"])
        return await generate_followup_email(
            lead_id, row["confirmed_data"], row["exhibition_name"], sender, writer, slots
        )

    async def messages(self, conversation_id: UUID, before: int | None = None) -> list[dict]:
        await self._resume_stale()
        async with self.unit() as repo:
            conversation = await repo.conversation(conversation_id)
            state = None
            if conversation["lead_id"] is not None:
                state = await customer_processing(repo, await repo.lead(conversation["lead_id"]))
            rows = await repo.messages(conversation_id, before=before)
            names = await repo.member_names()
            view = [message_view(repo.actor, row, state, names) for row in rows]
        return view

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

    async def review(
        self,
        request_id: UUID,
        records: list[tuple[UUID, str]],
        target: str,
        lead_id: UUID | None,
        epoch: UUID | None = None,
    ) -> dict:
        """提交核对后的文字（EA-07，架构师 Q14）：一个请求、一个编号、一张回执、一个事务。

        ``records``：这一项包含的记录和各自核对后的文字（M1 只有一条；同组时每条带自己的文字）。
        ``target``：``new``（``lead_id`` 是前端生成的新客户 ID）/ ``existing`` / ``note``。

        事务内的顺序：加载 Actor 并比较 epoch → **先占回执**（加载 Actor 之后的第一条业务语句，
        EA-22 第 3 条：两个相同的请求在回执主键上排队，不在行锁上）→ 锁本人的随手记会话
        （增补 A.3：改文字和分配用同一把锁）→ 校验 → 改 ``content`` → 分配 → 客户会话里
        同一事务登记整理（PR #41 的 ``reconcile``，运行编号由服务器生成）。

        重放（回执已存在）：只读这些记录的当前状态返回，什么都不改。
        ``original_content`` 永不改。失败（校验、冲突、权限）整个事务回滚，回执一起消失。
        """
        dispatch = Dispatch()
        async with self.unit() as repo:
            require_epoch(repo.actor, epoch)
            if not await repo.claim(request_id, ReceiptKind.REVIEW_SUBMIT):
                return await self._review_state(repo, [message_id for message_id, _ in records])
            ids = [message_id for message_id, _ in records]
            sources = [await repo.message(message_id) for message_id in ids]
            conversations = {source["conversation_id"] for source in sources}
            if len(conversations) != 1 or any(s["lead_id"] is not None for s in sources):
                raise Conflict("只能提交同一个随手记里的待处理项。")
            await repo.conversation(conversations.pop(), lock=True)
            sources = [await repo.message(message_id) for message_id in ids]
            for source in sources:
                if source["notes_holder_id"] != repo.actor.user_id:
                    raise Forbidden()
                if source["resolution"] not in ("needs_selection", "note"):
                    raise Conflict("这条记录已分配或目标客户已删除，请重新加载核对。")
            texts = dict(records)
            for source in sources:
                if source["content"] != texts[source["id"]]:
                    await repo.update_content(source["id"], texts[source["id"]])
            sources = sorted(
                [await repo.message(message_id) for message_id in ids],
                key=lambda row: row["sequence"],
            )
            if target == "note":
                for source in sources:
                    if source["resolution"] != "note":
                        await repo.resolve_message(source["id"], "note", None)
            else:
                exhibition_id = sources[0]["exhibition_id"]
                if target == "new":
                    await repo.create(exhibition_id, lead_id)
                lead = await repo.lead(lead_id, lock=True)
                if lead["exhibition_id"] != exhibition_id:
                    raise Conflict("请选择当前展会的客户。")
                for source in sources:
                    routed = await repo.submit(
                        lead["conversation_id"], uuid4(), source["content"], copy_from=source
                    )
                    await repo.resolve_message(source["id"], "customer", routed["id"])
                # 整组只登记一次整理（触发记录是组里最后复制的那条，增补 A.4）。
                await self._reconcile(repo, lead, dispatch)
            view = await self._review_state(repo, ids)
        self._dispatch(dispatch)
        return view

    @staticmethod
    async def _review_state(repo, ids: list[UUID]) -> dict:
        """提交核对后的文字的响应：这些记录的当前状态（重放时也是这个，只读）。"""
        items = []
        for message_id in ids:
            row = await repo.message(message_id)
            routed_lead = None
            if row["routed_message_id"] is not None:
                routed_lead = (await repo.message(row["routed_message_id"]))["lead_id"]
            items.append({**message_view(repo.actor, row), "routed_lead_id": routed_lead})
        return {"records": items}

    async def delete_public_message(self, message_id: UUID) -> None:
        """锁公共会话后删除展会原文，避免与并发分配交错；客户副本不受影响。"""
        async with self.unit() as repo:
            source = await repo.message(message_id)
            if source["lead_id"] is not None:
                raise Conflict("只能在展会随手记中删除公共记录。")
            await repo.conversation(source["conversation_id"], lock=True)
            await repo.delete_public_message(message_id)

    async def delete_lead_message(self, message_id: UUID) -> None:
        """删除客户会话中的一条记录（Q1）：录入人或管理员。同一事务内、锁住客户：

        1. 替代这条记录触发的待确认草稿（数据库触发器在外键置空时也会兜底）；
        2. EA-06b 规则 1：记录在待确认草稿里、不在已确认资料里 → 待确认草稿作废（要重建）；
           规则 2：记录在已确认资料里 → 什么都不变，已确认资料不回滚，待确认草稿保留；
        3. 删除记录（processing_runs 级联删除，已确认草稿的触发记录置空）；
        4. 删除滚动摘要，下次整理时重建，因为摘要可能包含被删的内容；
        5. 规则 3：调用第 2 节的函数。不在基线里的剩余记录登记一个运行，草稿自动重建；
           删掉的是未完成运行的输入时，那个运行被替代。

        序号留空号，不重新编号。读取时给的 ``delete_effect`` 只是建议，结果以这里为准。
        """
        dispatch = Dispatch()
        async with self.unit() as repo:
            message = await repo.message(message_id)
            if message["lead_id"] is None:
                raise Conflict("这条是随手记原文，请在展会随手记中删除。")
            lead = await repo.lead(message["lead_id"], lock=True)
            require_creator_or_admin(repo.actor, message["created_by"])
            await self._delete_record(repo, lead, message)
            await self._reconcile(repo, lead, dispatch, deleted=True)
        self._dispatch(dispatch)

    @staticmethod
    async def _delete_record(repo, lead: dict, message: dict) -> None:
        """删除客户里的一条记录的第 1–4 步（调用方已锁客户、检查过权限，之后自己调 reconcile）。

        删除单条记录和拆分（EA-12）共用，所以两处的草稿规则（EA-06b）完全一样。
        """
        baseline = await load_baseline(repo, lead)
        key = str(message["id"])
        if (
            baseline.pending
            and key in {str(i) for i in baseline.pending["included_message_ids"] or []}
            and key not in baseline.confirmed_ids
        ):
            await repo.supersede(baseline.pending["id"])
        # 手工草稿等没有列出这条记录、却以它为触发记录的待确认草稿（只剩 status='pending' 的）。
        await repo.supersede_for_message(message["id"])
        await repo.delete_lead_message(message["id"])
        # 只挂在被删记录上的没决定提示没人能回答了，一起删掉（部分记录还在的保留）。
        await repo.delete_orphan_open_prompts(lead["id"])
        await repo.delete_summary(message["conversation_id"])

    async def submit(
        self,
        conversation_id: UUID,
        client_id: UUID,
        content: str,
        epoch: UUID | None = None,
        client_captured_at: datetime | None = None,
        *,
        capture_kind: str = "text",
        capture_group_id: UUID | None = None,
    ) -> dict:
        """提交一条记录。客户会话：同一事务登记（或更新）整理运行，提交后交给执行器就返回。

        请求里不调用模型、不等待执行器（EA-05：提交到能开始下一位客户 P90 ≤ 2 秒）。
        响应带这条记录的整理状态（``processing_state``）和客户级汇总（``processing``）。
        """
        dispatch = Dispatch()
        async with self.unit() as repo:
            require_epoch(repo.actor, epoch)
            conversation = await repo.conversation(conversation_id)
            if conversation["lead_id"] is None:
                await repo.conversation(conversation_id, lock=True)
                message = await repo.submit(
                    conversation_id,
                    client_id,
                    content,
                    client_captured_at,
                    capture_kind=capture_kind,
                    capture_group_id=capture_group_id,
                )
                return message_view(repo.actor, message, names=await repo.member_names())
            lead = await repo.lead(conversation["lead_id"], lock=True)
            message = await repo.submit(
                conversation_id,
                client_id,
                content,
                client_captured_at,
                capture_kind=capture_kind,
                capture_group_id=capture_group_id,
            )
            await self._reconcile(repo, lead, dispatch)
            state = await customer_processing(repo, lead)
            view = {
                **message_view(repo.actor, message, state, await repo.member_names()),
                "processing": state.summary(),
            }
        self._dispatch(dispatch)
        return view

    async def pending(self, exhibition_id: UUID) -> dict:
        """“我的待处理”（EA-07，增补 A.6、B.3，ADR 0017）：本人、这个展会。

        分组（states.md §2）：
        - ``review``：核对文字，本人持有的未分配随手记（含转交来的，PO D4；录入人仍是原作者）；
        - ``confirm``：轮到本人确认的待确认草稿；
        - ``retry`` / ``processing``：本人录入的记录还没进到客户资料里的客户，按客户合成一项
          （“重新整理”是每位客户一个动作，states.md §4.2）；状态和客户详情同一个函数
          （``customer_processing``）；
        - ``notes_count``：本人持有的展会笔记条数（入口“展会笔记（N）”，不算角标）。

        ``needs_action`` = 需要动手的项数（需要重试 + 核对文字 + 确认资料），不含处理中；
        和首页 ``summary`` 用同一个函数（``_needs_action``），两边不会不一致。
        会返回整理状态，所以先接手本团队中断的运行（ADR 0017）。
        """
        await self._resume_stale()
        async with self.unit() as repo:
            exhibition = await repo.exhibition(exhibition_id)
            names = await repo.member_names()
            groups = await self._pending_groups(repo, exhibition_id, names)
            view = {
                **groups,
                "needs_action": _needs_action(groups),
                "exhibition_timezone": exhibition["timezone"],
            }
        return view

    async def summary(self, exhibition_id: UUID) -> dict:
        """首页三个数字（EA-17 验收 1，PO D9，架构师）：都只算本人、这个展会。

        ``needs_action`` 和待处理角标同一个函数；``recorded_today``、``confirmed`` 的口径见
        ``repo.summary_counts``。会返回整理状态，所以先接手中断的运行。
        """
        await self._resume_stale()
        async with self.unit() as repo:
            counts = await repo.summary_counts(exhibition_id)
            groups = await self._pending_groups(repo, exhibition_id, None)
            view = {
                "recorded_today": counts["recorded_today"],
                "needs_action": _needs_action(groups),
                "confirmed": await repo.count_confirmed(
                    exhibition_id, confirmed_by=repo.actor.user_id
                ),
                "exhibition_timezone": counts["exhibition_timezone"],
            }
        return view

    @staticmethod
    async def _pending_groups(repo, exhibition_id: UUID, names: dict[UUID, str] | None) -> dict:
        await repo.exhibition(exhibition_id)
        names = names or {}
        suggested = await repo.suggested_customers(exhibition_id)
        review = [
            {
                **message_view(repo.actor, row, names=names),
                "is_mine": row["created_by"] == repo.actor.user_id,
                "suggested_customer": suggestion_view(suggested.get(row["id"])),
            }
            for row in await repo.pending_notes(exhibition_id, "needs_selection")
        ]
        notes = await repo.pending_notes(exhibition_id, "note")
        confirm = [
            {
                "draft_id": draft["id"],
                "lead_id": draft["lead_id"],
                "company": (draft["candidate_data"] or {}).get("company"),
                "contact_name": (draft["candidate_data"] or {}).get("contact_name"),
                "created_at": draft["created_at"],
            }
            for draft in await repo.my_pending_drafts(exhibition_id)
        ]
        retry, processing = [], []
        for lead_id in await repo.leads_with_my_unprocessed(exhibition_id):
            lead = await repo.lead(lead_id)
            state = (await customer_processing(repo, lead)).summary()
            data = lead["confirmed_data"] or {}
            pending = await repo.pending(lead_id)
            shown = (pending["candidate_data"] if pending else None) or data
            item = {
                "lead_id": lead_id,
                "company": shown.get("company"),
                "contact_name": shown.get("contact_name"),
                "count": state["count"],
                "failure_kind": state["failure_kind"],
            }
            if state["state"] == "processing":
                processing.append(item)
            elif state["state"] == "failed":
                retry.append(item)
        return {
            "retry": retry,
            "review": review,
            "confirm": confirm,
            "processing": processing,
            "notes_count": len(notes),
        }

    async def notes(self, exhibition_id: UUID) -> dict:
        """本人持有的、这个展会的展会笔记（D3b：“待处理 › 展会笔记（N）”），从新到旧。"""
        async with self.unit() as repo:
            exhibition = await repo.exhibition(exhibition_id)
            names = await repo.member_names()
            rows = await repo.pending_notes(exhibition_id, "note")
            view = {
                "items": [message_view(repo.actor, row, names=names) for row in reversed(rows)],
                "exhibition_timezone": exhibition["timezone"],
            }
        return view

    async def run(self, run_id: UUID) -> dict:
        """查询一次运行。会返回整理状态的读取都先接手本团队中断的运行（第 6 节）。"""
        await self._resume_stale()
        async with self.unit() as repo:
            run = await repo.run(run_id)
        return run

    async def retry(self, lead_id: UUID, attempt_id: UUID) -> dict:
        """手动“重新整理”：整理这位客户所有还没整理的记录（一次请求，一个运行）。

        提交回执（EA-22，与 PR #28 的决定相同：只有这次请求新建了运行才有回执）：

        1. 只读检查编号没有被别的种类用过（否则 409）；
        2. 锁客户；
        3. 已有这个 attempt_id 的运行：属于这位客户 → 原样返回；属于别的客户 → 409；
        4. 没有要整理的记录，或已有未完成的运行：返回当前状态，**不写回执**；
        5. 否则占用回执，登记 attempt_no=1 的运行。

        编号现在绑定到客户，不再绑定到某条记录（ADR 0014 第 7 节 EA-22 条目的修订）。
        返回 ``{"run": 运行或 None, "processing": 客户级汇总}``，HTTP 202。
        """
        dispatch = Dispatch()
        await self._resume_stale()
        async with self.unit() as repo:
            await repo.require_unused_by_other_kind(attempt_id, ReceiptKind.PROCESS)
            lead = await repo.lead(lead_id, lock=True)
            run = await self._run_for_attempt(repo, lead, attempt_id)
            if run is None:
                state = await customer_processing(repo, lead)
                if state.unfinished or not state.uncovered_count:
                    run = state.unfinished or state.last_finished
                elif not await repo.claim(attempt_id, ReceiptKind.PROCESS):
                    # 别的客户的请求刚用这个编号建了运行（没在同一行锁上排队）。
                    run = await self._run_for_attempt(repo, lead, attempt_id)
                    if run is None:
                        raise Conflict("处理标识已用于另一位客户。")
                else:
                    result = await self._reconcile(repo, lead, dispatch, attempt_id=attempt_id)
                    run = result.registered or result.failed
            view = {"run": run, "processing": (await customer_processing(repo, lead)).summary()}
        self._dispatch(dispatch)
        return view

    @staticmethod
    async def _run_for_attempt(repo, lead: dict, attempt_id: UUID) -> dict | None:
        """这个 attempt_id 已建的运行：属于这位客户就返回，属于别的客户 409，没有返回 None。"""
        existing = await repo.attempt(attempt_id)
        if existing is None:
            return None
        message = await repo.message(existing["message_id"])
        if message["lead_id"] != lead["id"]:
            raise Conflict("处理标识已用于另一位客户。")
        return existing

    async def execute(self, run_id: UUID) -> None:
        """执行器调用：开始 → 无事务调用模型 → 结束。以登记运行的那位成员的身份执行。

        - 开始（短事务，锁客户）：运行仍是 running；基线指纹没变就写 started_at（租约开始），
          变了就换成同一 attempt_no 的新运行，这次不调用模型；
        - 模型（不持有事务，75 秒预算）：先摘要，再提取；有名片时再加一次名片提取（EA-09），
          口述、名片共用这 75 秒，任何一次失败整次运行就失败；
        - 结束（短事务，锁客户）：运行仍是 running、基线没变才保存草稿；然后恢复第 2 节的规则
          （成功后还有没整理的记录就登记下一批；可自动重试的失败登记下一次尝试）。

        运行已不存在（记录或客户删了）、已不是 running（被替代）、执行人已不是有效成员：
        安静结束，什么都不写。执行人被移除的运行会过期，由同团队别的成员读取状态时接手。
        """
        dispatch = Dispatch()
        try:
            started = await self._start(run_id, dispatch)
        except QUIET_END:
            return  # 事务已回滚，没有要交给执行器的东西。
        self._dispatch(dispatch)
        if started is None:
            return
        run, lead, prepared, trigger = started
        timer = perf_counter()
        result, error = None, None
        failed_calls, failed_usage = 0, {}
        try:
            async with asyncio.timeout(75):
                source = prepared.source
                if not prepared.card.card_only:
                    source = await update_summary(
                        self.unit,
                        self.summarizer,
                        lead["id"],
                        lead["conversation_id"],
                        run["id"],
                        prepared.source,
                        prepared.plan,
                    )
                result = await run_extraction(self.extractor, source, prepared.card)
        except TimeoutError:
            error = "EXTRACTION_TIMEOUT"
        except ExtractionFailed as exc:
            error = exc.code
            failed_calls, failed_usage = exc.calls, exc.token_usage
        except QUIET_END:
            return
        # 未知异常交给执行器记录类型；已提交的 running 保留，租约过期后由状态读取接手重试。
        dispatch = Dispatch()
        try:
            await self._finish(
                run,
                lead,
                trigger,
                result,
                error,
                {
                    "latency_ms": round((perf_counter() - timer) * 1000),
                    "calls": failed_calls,
                    "token_usage": failed_usage,
                },
                dispatch,
            )
        except QUIET_END:
            return
        self._dispatch(dispatch)

    async def _start(self, run_id: UUID, dispatch: Dispatch):
        async with self.unit() as repo:
            run = await repo.run(run_id)
            message = await repo.message(run["message_id"])
            lead = await repo.lead(message["lead_id"], lock=True)
            run = await repo.run(run_id)
            if run["status"] != "running":
                return None
            baseline = await load_baseline(repo, lead)
            snapshot = run["context_snapshot"] or {}
            ids = input_ids(run)
            inputs = await repo.messages_by_ids(lead["conversation_id"], ids)
            prepared = None
            if same_fingerprint(snapshot, lead, baseline.pending) and len(inputs) == len(ids):
                try:
                    prepared = await prepare_input(repo, lead, inputs, baseline, self.extractor)
                except Conflict:
                    prepared = None
            if (
                prepared is None
                or prepared.prompt_version != run["prompt_version"]
                or prepared.schema_version != run["schema_version"]
            ):
                # 等待期间基线变了（草稿被编辑/确认）：换成新运行，attempt_no 不变，不调用模型。
                await repo.finish_run(run_id, {"status": "failed", "error_code": SUPERSEDED})
                dispatch.cancelled.append(run_id)
                await self._reconcile(
                    repo, lead, dispatch, attempt_no=run["attempt_no"], immediate=True
                )
                return None
            await repo.mark_started(run_id)
            return run, lead, prepared, inputs[-1]

    async def _finish(
        self,
        run: dict,
        lead: dict,
        trigger: dict,
        result,
        error: str | None,
        metrics: dict,
        dispatch: Dispatch,
    ) -> None:
        async with self.unit() as repo:
            current = await repo.lead(lead["id"], lock=True)
            active = await repo.run(run["id"])
            if active["status"] != "running":
                return  # 已被替代或接手：晚到的结果不写任何东西。
            values = {"status": "failed", "error_code": error, **metrics}
            if result is not None:
                values.update(
                    calls=result.calls, token_usage=result.token_usage, model_id=result.model_id
                )
                baseline = await load_baseline(repo, current)
                if not same_fingerprint(run["context_snapshot"], current, baseline.pending):
                    values.update(error_code="CONTEXT_CHANGED")
                else:
                    if baseline.pending:
                        await repo.supersede(baseline.pending["id"])
                    draft = await repo.new_draft(
                        current,
                        result.fields,
                        trigger=trigger,
                        included=[*baseline.included_ids, *input_ids(run)],
                        ai=True,
                        card_facts=dump_card_facts(result.card_facts),
                        source_conflicts=dump_conflicts(result.conflicts),
                    )
                    values.update(status="succeeded", error_code=None, draft_id=draft["id"])
                    # EA-12：v2 输出识别到两位及以上买方客户时，在保存草稿的同一事务里
                    # 记下提示（运行代表的成员是 created_by）。v1 输出 customers 为 None。
                    # v2 的检测按整批给客户数，不说客户来自哪条记录（QA EA-QA-24、协调者
                    # 2026-12-24 方案 (b)）：新提示只挂在这一批里既没有决定、又从没被检测
                    # 成功过的记录上。已决定的不再问、不会被拆（一条记录只有一个决定）；
                    # 检测过的上次已经给过答案（1 位就没提示，2 位就有一条提示还在），整批
                    # 里别的记录带来的客户不能算到它头上。一条都不剩就不插，也不动旧提示。
                    if result.customers is not None and len(result.customers) >= 2:
                        ids = input_ids(run)
                        decided = await repo.decided_records(current["id"], ids)
                        detected = await repo.detected_records(ids, DETECTING_PROMPT_VERSIONS)
                        fresh = [i for i in ids if i not in decided and i not in detected]
                        if fresh:
                            await repo.delete_open_prompts_on(current["id"], fresh)
                            await repo.insert_split_prompt(
                                current["id"],
                                run["id"],
                                fresh,
                                list(result.customers),
                                run["prompt_version"],
                            )
            await repo.finish_run(run["id"], values)
            if values["status"] == "succeeded":
                await self._reconcile(repo, current, dispatch)
                return
            next_attempt = run["attempt_no"] + 1
            delay = auto_retry_delay(values["error_code"], next_attempt)
            if delay is not None:
                await self._reconcile(repo, current, dispatch, attempt_no=next_attempt, delay=delay)

    async def _reconcile(
        self,
        repo,
        lead: dict,
        dispatch: Dispatch,
        *,
        attempt_no: int = 1,
        attempt_id: UUID | None = None,
        deleted: bool = False,
        delay: float | None = None,
        immediate: bool = False,
    ) -> Reconciled:
        """调用第 2 节的函数，并记下提交后要交给执行器/要取消的运行。"""
        result = await reconcile(
            repo,
            lead,
            self.extractor,
            attempt_no=attempt_no,
            attempt_id=attempt_id,
            deleted=deleted,
        )
        dispatch.user_id = repo.actor.user_id
        dispatch.cancelled.extend(result.superseded)
        if result.registered is not None:
            wait = 0.0 if immediate else (START_DELAY_SECONDS if delay is None else delay)
            dispatch.scheduled.append((result.registered["id"], wait))
        return result

    async def _resume_stale(self) -> None:
        """接手本团队中断的运行（第 6 节）：标 RUN_EXPIRED，按下一次尝试重新登记。

        在调用方的读取事务**之前**执行，每位客户一个独立的短事务（架构师 PR #41 复核）：
        读取事务因此最多只锁它自己的客户，两个同时读取的人不会各持一位客户、互等对方的锁。
        租约按数据库时钟判断；本进程执行器还持有的运行（在等空位）不算中断。
        调用者成为新运行的执行人。没有过期运行时只多一个走部分索引的短查询事务。
        某位客户接手失败（运行已删、调用者已被移除等）只跳过它，不影响后面的读取。
        """
        async with self.unit() as repo:
            stale_runs = await repo.stale_runs(LEASE_SECONDS)
        for stale in stale_runs:
            if self.scheduler is not None and self.scheduler.holds(stale["id"]):
                continue
            dispatch = Dispatch()
            try:
                async with self.unit() as repo:
                    lead = await repo.lead(stale["lead_id"], lock=True)
                    if not await repo.stale_runs(LEASE_SECONDS, stale["id"]):
                        continue  # 加锁前别人已经接手或运行已结束。
                    await repo.finish_run(
                        stale["id"], {"status": "failed", "error_code": "RUN_EXPIRED"}
                    )
                    dispatch.cancelled.append(stale["id"])
                    next_attempt = stale["attempt_no"] + 1
                    delay = auto_retry_delay("RUN_EXPIRED", next_attempt)
                    if delay is not None:
                        await self._reconcile(
                            repo, lead, dispatch, attempt_no=next_attempt, delay=delay
                        )
            except QUIET_END:
                continue
            self._dispatch(dispatch)

    def _dispatch(self, dispatch: Dispatch) -> None:
        """事务提交之后才调用：取消被替代的运行，把新登记的运行交给执行器。"""
        if self.scheduler is None:
            return
        for run_id in dispatch.cancelled:
            self.scheduler.cancel(run_id)
        if dispatch.user_id is None:
            return
        for run_id, delay in dispatch.scheduled:
            self.scheduler.schedule(run_id, dispatch.user_id, delay)

    async def manual_draft(self, lead_id: UUID, base_version: int) -> dict:
        """修改已确认资料（手工草稿）：只有客户创建人或管理员能发起（Q2），确认人是发起人。"""
        async with self.unit() as repo:
            lead = await repo.lead(lead_id, lock=True)
            require_creator_or_admin(repo.actor, lead["created_by"])
            LeadVersion(lead_id, lead["version"]).require_version(base_version)
            names = await repo.member_names()
            if pending := await repo.pending(lead_id):
                return await attach_split_prompt(
                    repo, lead, draft_view(repo.actor, pending, names), names
                )
            if lead["confirmed_data"] is None:
                raise Conflict("尚无已确认记录，请先完成原文整理。")
            # 手工草稿包含的记录 = 已确认草稿包含的记录（EA-06b）。
            baseline = await load_baseline(repo, lead)
            draft = await repo.new_draft(
                lead,
                lead["confirmed_data"],
                included=sorted(baseline.confirmed_ids),
                # 名片的值跟着资料走，之后的口述仍能和它比较（EA-09）。
                card_facts=(baseline.draft or {}).get("card_facts"),
            )
            return await attach_split_prompt(
                repo, lead, draft_view(repo.actor, draft, names), names
            )

    async def edit(
        self, draft_id: UUID, revision: int, fields: LeadFieldsV1, request_id: UUID
    ) -> dict:
        """编辑草稿：草稿的确认人或管理员（Q2）；其他成员要更正就补记。

        ``request_id`` 是提交回执 ID（EA-22）。重放（回执已存在）时返回草稿当前状态，
        不递增 revision，但先核对（EA-18 第 9 条，架构师 Q11）：草稿的 revision 必须已经大于
        请求里的值，否则 409 ``RECEIPT_MISMATCH``。真正的重放一定满足——回执和修改在同一个事务里
        提交，revision 只增不减；不满足只可能是同一个编号被用在了另一份草稿上。回执不记目标，
        所以“另一份草稿的 revision 恰好更大”查不出来（M1 之后在回执里记目标）。
        草稿已删除或不可见 → 404。

        冲突按 ``review.draft_conflict`` 判定（先看状态，再比 revision），409 带原因和“谁、何时”。
        """
        async with self.unit() as repo:
            if not await repo.claim(request_id, ReceiptKind.DRAFT_EDIT):
                draft = await repo.draft(draft_id)
                if draft["revision"] <= revision:
                    raise receipt_mismatch()
                lead = await repo.lead(draft["lead_id"])
                names = await repo.member_names()
                return await attach_split_prompt(
                    repo, lead, draft_view(repo.actor, draft, names), names
                )
            draft = await repo.draft(draft_id)
            lead = await repo.lead(draft["lead_id"], lock=True)
            draft = await repo.draft(draft_id)
            require_creator_or_admin(repo.actor, draft["confirmer_id"])
            if conflict := await draft_conflict(repo, draft, lead, revision=revision):
                raise conflict
            saved = await repo.edit_draft(draft_id, fields.model_dump(mode="json"))
            names = await repo.member_names()
            return await attach_split_prompt(
                repo, lead, draft_view(repo.actor, saved, names), names
            )

    async def confirm(
        self, draft_id: UUID, revision: int, base_version: int, request_id: UUID
    ) -> dict:
        """确认草稿：草稿的确认人（触发记录的录入人）或管理员（Q1）。

        ``request_id`` 是提交回执 ID（EA-22）。回执检查必须在任何版本检查之前：第一次确认
        成功后客户版本已经 +1，重放如果先比版本就会误报 409。重放返回客户当前状态，
        不递增版本，但先核对草稿已经是“已确认”（EA-18 第 9 条），否则 409 ``RECEIPT_MISMATCH``；
        已确认是终态，真正的重放一定满足。草稿或客户已删除/不可见 → 404。

        不是重放、草稿却已确认（别人或我用另一个 ID 确认过）：409 ``LEAD_CONFIRMED``，而不是
        成功——网络重试已经由回执处理，这里返回成功会让“别人确认的”被当成“我确认的”。

        多位客户提示没处理（EA-12）：409 ``SPLIT_UNDECIDED``，在客户锁内判定；存草稿不挡。
        """
        async with self.unit() as repo:
            if not await repo.claim(request_id, ReceiptKind.DRAFT_CONFIRM):
                draft = await repo.draft(draft_id)
                if draft["status"] != "confirmed":
                    raise receipt_mismatch()
                return await self._lead_view(repo, await repo.lead(draft["lead_id"]))
            draft = await repo.draft(draft_id)
            lead = await repo.lead(draft["lead_id"], lock=True)
            draft = await repo.draft(draft_id)
            require_creator_or_admin(repo.actor, draft["confirmer_id"])
            conflict = await draft_conflict(
                repo, draft, lead, revision=revision, base_version=base_version
            )
            if conflict:
                raise conflict
            if await open_prompt(repo, draft) is not None:
                raise Conflict(
                    "这段记录里好像有多位客户，请先选择拆分或“不是，只有 1 位客户”，再确认。",
                    "SPLIT_UNDECIDED",
                )
            LeadVersion(lead["id"], lead["version"]).require_version(base_version)
            return await self._lead_view(repo, await repo.confirm(lead["id"], draft_id))

    @staticmethod
    async def _lead_view(repo, lead: dict) -> dict:
        return lead_view(repo.actor, lead, await repo.member_names())

    @staticmethod
    async def _prompt_or_stale(repo, prompt_id: UUID) -> dict:
        """读提示；读不到时按“提示已经不是当前的”拒绝（409 ``SPLIT_PROMPT_STALE``）。

        没决定的提示会被作废（直接删除）：重新整理生成了新提示，或同一批记录上别的提示被回答了。
        页面还停在旧提示上的人去回答时应该得到“已有变化”，页面走“有新的整理结果”的处理，
        而不是 404“请求的资源不存在。”。别的团队的提示 RLS 看不到，同样是这个回答，不泄露什么。
        """
        try:
            return await repo.split_prompt(prompt_id)
        except NotFound:
            raise Conflict("这份草稿已有变化，请重新加载。", "SPLIT_PROMPT_STALE") from None

    @staticmethod
    async def _prompt_lead_locked(repo, prompt_id: UUID, lead_id: UUID) -> dict:
        """锁住提示所属的客户；客户已经不在时，看是不是别人的拆分刚把它删了（架构师复核 PR #53）。

        锁之前读到的提示可能还是“未决定”：另一个拆分正拿着客户锁、还没提交。等它提交、客户随拆分
        删除后，这里的加锁读取拿不到行。提示行没有外键，客户删了它还在，所以重新读一次（READ
        COMMITTED 下新语句看得到刚提交的选择）：已经有人决定过 → 409 ``SPLIT_PROMPT_DECIDED``
        （带决定、谁、何时、记录条数）；仍是未决定 → 原样 404（客户是被别的方式删除的）。
        """
        try:
            return await repo.lead(lead_id, lock=True)
        except NotFound:
            prompt = await repo.split_prompt(prompt_id)
            if prompt["decision"] is not None:
                raise await prompt_decided(repo, prompt) from None
            raise

    async def decide_split(self, prompt_id: UUID) -> dict:
        """“不是，只有 1 位客户”（EA-12 第 5 条）：记下选择，用来统计误报。

        天然幂等：已经是 ``not_multiple`` 时原样返回（同一个选择的重试），不需要回执；
        已经拆分过 → 409。提示已经不挂在当前的待确认草稿上 → 409 ``SPLIT_PROMPT_STALE``，
        什么都不记（和拆分同一个检查）。能确认这份草稿的人（确认人或管理员）才能选，触发器同样检查。
        返回这位客户当前的待确认草稿（带下一条未决定的提示，没有时为 null）。
        """
        async with self.unit() as repo:
            prompt = await self._prompt_or_stale(repo, prompt_id)
            # 别人已经拆分过：先于读客户回答（拆分可能连客户一起删了，读客户会是 404）。
            if prompt["decision"] == "split":
                raise await prompt_decided(repo, prompt)
            lead = await self._prompt_lead_locked(repo, prompt_id, prompt["lead_id"])
            prompt = await self._prompt_or_stale(repo, prompt_id)
            if prompt["decision"] is None:
                pending = await repo.pending(lead["id"])
                # 和拆分同一个过期检查（QA EA-QA-24 之后）：提示必须仍挂在当前的待确认草稿上。
                # 删除记录重建草稿、换了一条新提示之后，旧提示上的“不是”不能记下——否则误报统计
                # 多算一次，页面还会显示“已记下”而新提示仍未决定。不核对 revision（架构师）。
                current = await open_prompt(repo, pending)
                if pending is None or current is None or current["id"] != prompt["id"]:
                    raise Conflict("这份草稿已有变化，请重新加载。", "SPLIT_PROMPT_STALE")
                require_creator_or_admin(repo.actor, pending["confirmer_id"])
                await repo.decide_split_prompt(prompt_id, "not_multiple")
                # 同一批记录上其余没决定的提示作废：一条记录最后只有一个决定。
                await repo.delete_open_prompts_on(
                    lead["id"], [str(i) for i in prompt["message_ids"]], keep=prompt_id
                )
            elif prompt["decision"] != "not_multiple":
                raise await prompt_decided(repo, prompt)
            names = await repo.member_names()
            return {
                "draft": await attach_split_prompt(
                    repo, lead, draft_view(repo.actor, await repo.pending(lead["id"]), names), names
                )
            }

    async def split(self, prompt_id: UUID, request_id: UUID, draft_id: UUID, revision: int) -> dict:
        """拆分多位客户的记录（EA-12 第 4 条，架构师 Q6–Q8）：一个事务，顺序固定。

        1. 占用回执（重放：提示必须已经是 ``split``，否则 409 ``RECEIPT_MISMATCH``）；
        2. 锁拆分人自己在这个展会的随手记会话，再锁客户（和分配随手记同一个加锁顺序）；
        3. 检查提示未决定；页面显示的草稿（``draft_id`` / ``revision``）没被别人改过、替代
           （``draft_conflict``，和编辑、确认一样，增补 C.9）；提示仍挂在待确认草稿上、
           ``can_split``（这一批每条记录都能删）；
        4. 每条记录复制 N 份（N = 识别到的客户数，至少 2，在写选择之前从 mentions 读出——
           触发器写选择时会清空 mentions）进拆分人的随手记：拆分人录入，记录时间不变，
           状态“需要选择客户”；
        5. 写选择 ``split``：触发器要求调用者能确认这位客户的待确认草稿，所以必须在删除原记录、
           草稿作废之前写；
        6. 按删除单条记录的规则（EA-06b）删除这一批原记录；
        7. 客户没有记录了、从没确认过、没有待确认草稿（``review.empties_customer``，和谁拆分
           无关，PO 2026-12-24）：删除客户（连同未决定的提示）；否则调用 ``reconcile``
           按剩下的记录重新整理。

        以后任何给客户写记录或草稿的路径都必须先拿客户行锁（ADR 0014 增补 C.7）：这里在锁下
        数记录、决定删除，没拿锁的写入可能写进一个马上被删掉的客户。

        返回 ``{"copies": [...], "lead_deleted": bool, "holder_name": 拆分人显示名}``。
        """
        dispatch = Dispatch()
        async with self.unit() as repo:
            if not await repo.claim(request_id, ReceiptKind.LEAD_SPLIT):
                prompt = await repo.split_prompt(prompt_id)
                if prompt["decision"] != "split":
                    raise receipt_mismatch()
                return {"copies": None, "lead_deleted": None, "replayed": True}
            prompt = await self._prompt_or_stale(repo, prompt_id)
            # 已经有人决定过：先于读客户回答（别人的拆分可能连客户一起删了，读客户会是 404，
            # 界面只能显示“请求的资源不存在。”）。锁住之后还会再查一次。
            if prompt["decision"] is not None:
                raise await prompt_decided(repo, prompt)
            lead = await repo.lead(prompt["lead_id"])
            notes = await repo.public_conversation(lead["exhibition_id"])
            await repo.conversation(notes["id"], lock=True)
            lead = await self._prompt_lead_locked(repo, prompt_id, prompt["lead_id"])
            prompt = await self._prompt_or_stale(repo, prompt_id)
            if prompt["decision"] is not None:
                raise await prompt_decided(repo, prompt)
            # 页面显示的那份草稿（QA EA-QA-24，ADR 0014 增补 C.9）：在客户锁下按编辑、确认同一个
            # draft_conflict 核对。别人刚存的修改、新的整理结果都不会被拆分悄悄丢掉；拒绝时整个
            # 事务回滚（包括刚占用的回执），同一个 request_id 重新读取后可以再发。
            try:
                shown = await repo.draft(draft_id)
            except NotFound:
                shown = None
            if shown is None or shown["lead_id"] != lead["id"]:
                raise Conflict("这份草稿已有变化，请重新加载。", "SPLIT_PROMPT_STALE")
            if conflict := await draft_conflict(repo, shown, lead, revision=revision):
                raise conflict
            pending = await repo.pending(lead["id"])
            current = await open_prompt(repo, pending)
            if pending is None or current is None or current["id"] != prompt["id"]:
                raise Conflict("这份草稿已有变化，请重新加载。", "SPLIT_PROMPT_STALE")
            plan = await split_plan(repo, lead, pending, prompt)
            if not plan["can_split"]:
                raise Forbidden(
                    "FORBIDDEN_NOT_CREATOR", "这一批里有同事录的记录，要拆分请找管理员。"
                )
            # 从 mentions 取的东西必须在写选择之前读：守卫触发器写选择时会清空 mentions。
            customers = max(2, len(prompt["mentions"] or []))
            copies = []
            for record in plan["records"]:
                for _ in range(customers):
                    copies.append(
                        await repo.submit(
                            notes["id"],
                            uuid4(),
                            record["content"],
                            copy_from=record,
                            split_copy=True,
                        )
                    )
            # 写选择必须在删除原记录之前：守卫触发器要求调用者能确认这位客户的待确认草稿，
            # 删除原记录会让它作废（架构师 2026-12-23 接受这个顺序，ADR 0014 增补 C.5）。
            await repo.decide_split_prompt(prompt_id, "split")
            await repo.delete_open_prompts_on(
                lead["id"], [str(i) for i in prompt["message_ids"]], keep=prompt_id
            )
            for record in plan["records"]:
                await self._delete_record(repo, lead, record)
            # 真正的决定在删完原记录之后、仍在同一把客户锁下重新数（架构师 2026-12-24）：
            # 和 split_plan 用同一个 empties_customer。删除没有删到行（RLS 不放行或行已不在）时
            # repo.delete 抛错，整个拆分回滚——不吞掉，也不退回“保留客户”。
            lead_deleted = empties_customer(
                lead,
                await repo.count_records(lead["conversation_id"]),
                pending_left=await repo.pending(lead["id"]) is not None,
            )
            if lead_deleted:
                await repo.delete(lead["id"])
            else:
                await self._reconcile(repo, lead, dispatch, deleted=True)
            names = await repo.member_names()
            view = {
                "copies": [message_view(repo.actor, copy, names=names) for copy in copies],
                "lead_deleted": lead_deleted,
                "holder_name": names.get(repo.actor.user_id, ""),
            }
        self._dispatch(dispatch)
        return view

    async def delete_preview(self, lead_id: UUID) -> dict:
        """删除客户前给确认面板的数字（EA-20 C17，架构师 2026-12-23 定的形状）。只读。

        - 权限和删除相同（客户创建人或管理员），否则 403：看不能删的人不需要这些数字；
        - ``record_count``：这位客户的记录总数；``others_record_count``：其中不是本人录的；
        - ``other_recorders``：这些记录的录入人当前显示名（含已移除成员，``team_member_names()``），
          按条数从多到少，最多 5 个，多出的人数由 ``others_record_count`` 和前端的“等 N 人”说明。

        这些数字只是提示：删除时不传回、也不比对（DELETE 不变），
        读完到点删除之间有人补记也照常删除。
        """
        async with self.unit() as repo:
            lead = await repo.lead(lead_id)
            require_creator_or_admin(repo.actor, lead["created_by"])
            counts = await repo.record_counts_by_author(lead_id)
            names = await repo.member_names()
        others = {author: n for author, n in counts.items() if author != repo.actor.user_id}
        ordered = sorted(others, key=lambda author: (-others[author], names.get(author, "")))
        return {
            "record_count": sum(counts.values()),
            "others_record_count": sum(others.values()),
            "other_recorder_count": len(others),
            "other_recorders": [names.get(author, "") for author in ordered[:5]],
        }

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


def _needs_action(groups: dict) -> int:
    """角标和首页“等你处理”：需要重试 + 核对文字 + 确认资料，不含处理中（PO 2026-12-22）。

    一起记的录音（或打字）和名片算一项（EA-09）：按 ``capture_group_id`` 数，没有组的各自一项，
    和界面上合并显示的结果一致。
    """
    review = {row["capture_group_id"] or row["id"] for row in groups["review"]}
    return len(groups["retry"]) + len(review) + len(groups["confirm"])


def suggestion_view(row: dict | None) -> dict | None:
    """“这张名片和 10:14 的录音是一起拍的”需要的内容；只用于默认选中，不自动分配。"""
    if row is None:
        return None
    shown = display_fields(row["candidate_data"] or row["confirmed_data"])
    return {
        "lead_id": row["lead_id"],
        "company": shown["company"],
        "contact_name": shown["contact_name"],
        "captured_at": row["captured_at"],
        "capture_kind": row["capture_kind"],
    }


def lead_view(actor: Actor, lead: dict, names: dict[UUID, str] | None = None) -> dict:
    """客户响应附带权限标记：can_delete（Q1）、can_start_manual_draft（Q2）。

    权限只看 ``leads.created_by`` 和管理员角色，由服务端算好；不跟随显示用的“录入人”
    （第一条记录的录入人，EA-02b），前端也不能据录入人推断权限。

    行里有 ``recorder_id``（来自 ``FIRST_RECORD_COLUMNS``）时换成 ``recorder_name``：
    当前显示名；ID 不在名单里时给空字符串，不让列表或导出失败。
    """
    can_manage = actor.can_act_for(lead["created_by"])
    view = {**lead, "can_delete": can_manage, "can_start_manual_draft": can_manage}
    if names is not None and "confirmed_by" in view:
        # 确认结果不明确、查询后发现已被别人确认时，冲突面板写“谁、何时”（EA-18 第 5 条）。
        view["confirmed_by_name"] = (
            names.get(view["confirmed_by"]) if view["confirmed_by"] else None
        )
    if "recorder_id" in view:
        view["recorder_name"] = (names or {}).get(view.pop("recorder_id"), "")
    return view


#: 卡片上显示的四个字段（EA-19 第 1 条）。
DISPLAY_FIELDS = ("company", "contact_name", "country", "product")


def card_view(actor: Actor, row: dict, names: dict[UUID, str]) -> dict:
    """客户列表的一行（EA-19）：在 ``lead_view`` 上加服务器算好的卡片字段，前端照着显示。

    - ``confirmation_state``：有待确认草稿 → ``pending``（已确认又有新补充的也算，PO Q2）；
      否则确认过 → ``confirmed``；都没有（还在整理、整理失败、没有草稿）→ ``none``。
      不叫 ``status``：行里已有 ``processing_state``，架构师 Q11 要求名字说清是哪一种。
    - ``display``：有待确认草稿取草稿，否则取已确认资料（PO Q5：卡片、搜索和核对表单同一个名字）；
      四项各自可为 None。数据库只保证是 JSON 对象，读不懂的值给 None，不让列表 500。
    - ``can_confirm``：轮到调用者确认（管理员任何一份），与 ``draft_view`` 和“待确认”筛选
      同一条规则。
    """
    candidate = row.pop("pending_candidate", None)
    confirmer = row.pop("pending_confirmer_id", None)
    view = lead_view(actor, row, names)
    draft = None
    if row.get("has_draft"):
        draft = {"candidate_data": candidate, "confirmer_id": confirmer}
    return {**view, **card_fields(actor, row.get("confirmed_data"), draft)}


def card_fields(actor: Actor, confirmed_data: object, draft: dict | None) -> dict:
    """卡片字段的唯一算法（列表的行和客户详情都用，见 ``card_view``）。

    ``draft`` 是这位客户的待确认草稿（至少有 ``candidate_data``、``confirmer_id``），没有时为 None。
    客户详情也带这三个字段：客户列表轮询时，被挤出第一页的行改读客户详情来更新卡片（EA-19）。
    """
    has_draft = draft is not None
    source = draft["candidate_data"] if has_draft else confirmed_data
    return {
        "confirmation_state": (
            "pending" if has_draft else "confirmed" if confirmed_data is not None else "none"
        ),
        "display": display_fields(source),
        "can_confirm": has_draft and actor.can_act_for(draft["confirmer_id"]),
    }


def display_fields(data: object) -> dict[str, str | None]:
    """从一份资料里宽松地取卡片字段：不是对象、不是字符串或只有空白的值都当作没有。"""
    source = data if isinstance(data, dict) else {}
    result: dict[str, str | None] = {}
    for name in DISPLAY_FIELDS:
        value = source.get(name)
        result[name] = (value.strip() or None) if isinstance(value, str) else None
    return result


def message_view(
    actor: Actor,
    message: dict,
    state: CustomerProcessing | None = None,
    names: dict[UUID, str] | None = None,
) -> dict:
    """记录响应附带 can_delete：客户记录看录入人或管理员；随手记只有持有人。

    客户记录在给了 ``state`` 时再附带 ``processing_state``（processed / processing / failed）和
    ``delete_effect``（none / rebuild / discard，删除后草稿会怎样，EA-06b）。
    给了 ``names`` 时加 ``created_by_name``：这条记录录入人的当前显示名（Q12），找不到时为空。
    """
    if message["conversation_kind"] == "notes":
        can_delete = message["notes_holder_id"] == actor.user_id
    else:
        can_delete = actor.can_act_for(message["created_by"])
    view = {**message, "can_delete": can_delete}
    if names is not None:
        view["created_by_name"] = names.get(message["created_by"], "")
    if state is not None and message["conversation_kind"] != "notes":
        view["processing_state"] = state.record_state(message["id"])
        view["delete_effect"] = state.delete_effect(message["id"])
    return view


def receipt_mismatch() -> Conflict:
    """重放核对不满足（EA-18 第 9 条，架构师 Q11）：同一个提交编号被用在了另一个目标上。"""
    return Conflict("这个提交编号已经用于另一次操作，请重新加载后再试。", "RECEIPT_MISMATCH")
