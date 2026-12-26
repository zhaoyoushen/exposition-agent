"""PostgreSQL 仓储：参数化 SQL 明确展现锁、JSONB 和团队过滤。

SQLAlchemy Session 管理事务和连接池；本模块无需对象跟踪，所以使用 Core text
而不再建立一套 ORM 实体。所有 SQL 标识符来自代码常量，用户值只能走绑定参数。

团队化（ADR 0014）之后：
- 每条 SQL 都显式写 ``team_id=:team``，让查询走以 team_id 开头的索引；隔离由 RLS 保证；
- 插入时 ``created_by=:me``（录入人）；只有“分配转交来的随手记”会写原作者（``copy_from``）；
- ``:team`` 和 ``:me`` 由 ``rows()`` 从本事务的 Actor 自动注入，调用方不能伪造。

锁的约定：只有要修改的行才加 ``FOR UPDATE``——被锁的行必须满足 UPDATE 策略的 USING 条件。
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.modules.identity.domain.actor import Actor
from app.modules.identity.infrastructure.repository import begin_actor, set_identity
from app.modules.leads.application.contracts import stored_fields
from app.modules.leads.domain.capture_time import MAX_FUTURE, resolve_captured_at
from app.modules.leads.domain.entities import Conflict
from app.shared.domain.errors import NotFound
from app.shared.domain.receipts import ReceiptKind
from app.shared.domain.text import strip_nul
from app.shared.infrastructure.db_errors import translate_db_error
from app.shared.infrastructure.receipts import claim_receipt, require_unused_by_other_kind

MAX_RECEIPT_IDS = 200


def json_text(value: object, **kwargs) -> str:
    """写 JSON 列（草稿字段、提示名单、运行快照、用量）前先去掉 NUL（QA EA-QA-23）。

    NUL 一旦被 ``json.dumps`` 编码成 ``\\u0000``，jsonb 会拒绝，而写库前的参数清洗
    （``text_guard``）分不清转义和文字，所以在编码之前处理。模型输出的字段也走这里。
    """
    return json.dumps(strip_nul(value), **kwargs)


# 客户的“第一条记录”（EA-02b，PO P2 与 2026-12-23 决定，架构师要求）：客户会话中 sequence 最小的
# 那条。sequence 在会话内唯一（message_sequence_unique），不需要再打破平局；不按 captured_at 或
# 接收时间排序。列表、详情和 Excel 都用这一个片段，所以“录入人”和“记录时间”总是同一条记录的。
# 走 (team_id, lead_id) 唯一约束和 message_sequence_unique 索引，每个客户一次索引查找。
# 使用方要求外层别名 ``l`` 指向 app.leads。
FIRST_RECORD_JOIN = """
    LEFT JOIN LATERAL (
        SELECT m.captured_at, m.captured_at_corrected, m.created_by
        FROM app.conversations fc
        JOIN app.messages m ON m.team_id = fc.team_id AND m.conversation_id = fc.id
        WHERE fc.team_id = l.team_id AND fc.lead_id = l.id
        ORDER BY m.sequence
        LIMIT 1
    ) first_record ON true"""
# 客户行“录入人”的取法只写在这里，改口径只改这一行：第一条记录的录入人；没有记录时退回客户创建人。
# 它只用于显示。删除客户、手工草稿的权限仍看 leads.created_by（lead_view），不跟随这个值。
FIRST_RECORD_COLUMNS = """
    first_record.captured_at AS first_captured_at,
    coalesce(first_record.captured_at_corrected, false) AS first_captured_at_corrected,
    coalesce(first_record.created_by, l.created_by) AS recorder_id"""

# “我录的”筛选（EA-19，PO Q12、架构师 Q12）：和卡片上显示的录入人是同一个口径——第一条记录的
# 录入人，没有记录时退回客户创建人。上面的 FIRST_RECORD_* 是外层别名 ``l`` 上的 LATERAL，
# 筛选要在分页之前、对别名 ``x`` 求值，所以这里用同样排序的标量子查询；两处必须一起改
# （test_lead_list_filters 断言“我录的”的每一行 recorder_name 都是本人，守住一致）。
FIRST_RECORDER_OF_X = """coalesce((
    SELECT m.created_by FROM app.conversations fc
    JOIN app.messages m ON m.team_id = fc.team_id AND m.conversation_id = fc.id
    WHERE fc.team_id = x.team_id AND fc.lead_id = x.id
    ORDER BY m.sequence LIMIT 1), x.created_by)"""

# 客户的待确认草稿（每位客户最多一份，one_pending_draft 唯一索引）。列表用它给卡片取名字
# （有草稿取草稿，PO Q5）和算 can_confirm；使用方要求外层别名 ``l``。
PENDING_DRAFT_JOIN = """
    LEFT JOIN app.lead_drafts pd
        ON pd.team_id = l.team_id AND pd.lead_id = l.id AND pd.status = 'pending'"""

# 待确认草稿“轮到调用者确认”：管理员可以确认任何一份，成员只能确认 confirmer_id 是自己的
# （ADR 0014；与 summaries/service 里的 ``actor.can_act_for(draft["confirmer_id"])`` 同一条规则）。
# 用在 SQL 里时 ``:is_admin`` 由 lead_conditions 绑定、``:me`` 由 rows() 注入。
CAN_CONFIRM_PENDING = """EXISTS(SELECT 1 FROM app.lead_drafts p
    WHERE p.team_id = x.team_id AND p.lead_id = x.id AND p.status = 'pending'
    AND (CAST(:is_admin AS boolean) OR p.confirmer_id = :me))"""

HAS_PENDING_DRAFT = """EXISTS(SELECT 1 FROM app.lead_drafts p
    WHERE p.team_id = x.team_id AND p.lead_id = x.id AND p.status = 'pending')"""

#: 客户列表筛选（EA-19，架构师 Q11）。``all`` 不加条件。
LEAD_FILTERS = ("all", "pending", "confirmed", "mine")

# 搜索的字段（EA-07 D3，PO：不搜产品）。
SEARCH_FIELDS = ("company", "contact_name")


def lead_conditions(
    *, q: str | None = None, status: str | None = None, is_admin: bool = False
) -> tuple[str, dict]:
    """客户列表的条件拼装（架构师：搜索和筛选是分开的两部分，同时给出时取交集）。

    返回追加在 ``WHERE x.team_id=:team AND x.exhibition_id=:id`` 后面的 SQL 片段（以 `` AND``
    开头，表别名 ``x`` 指 app.leads）和它的绑定参数。SQL 只来自代码常量，用户值只走参数。

    - ``q``（EA-07 D3，架构师规则）：调用方已去首尾空白、限 1–100 个码点；不分大小写、子串匹配
      ``SEARCH_FIELDS``，已确认资料和待确认草稿都搜（没确认的客户列表里显示的就是草稿的值）；
      ``%``、``_``、``\\`` 转义。M1 不加索引：过滤范围是一个团队的一个展会。还没有名称和公司的
      客户搜不到，只能在不带 ``q`` 的列表里找到。
    - ``status``：EA-19 的筛选，即接口的 ``filter`` 参数（``LEAD_FILTERS``）：
      ``pending`` 有待确认草稿且轮到调用者确认（管理员 = 全队，``is_admin``）；
      ``confirmed`` 确认过且没有待确认草稿（PO Q2：已确认又有新补充的算待确认）；
      ``mine`` 卡片上显示的录入人是调用者（``FIRST_RECORDER_OF_X``）；``all``/None 不加条件。
      未知值直接报错（接口层已用 Literal 返回 422，这里是防御）。

    EA-07（“选择客户”面板）和 EA-19（客户列表）共用这一个（两个分支合并后合成一份）。
    """
    parts, params = [], {}
    if q is not None:
        params["pattern"] = "%" + escape_like(q) + "%"
        confirmed = " OR ".join(
            f"x.confirmed_data->>'{field}' ILIKE :pattern ESCAPE '\\'" for field in SEARCH_FIELDS
        )
        draft = " OR ".join(
            f"d.candidate_data->>'{field}' ILIKE :pattern ESCAPE '\\'" for field in SEARCH_FIELDS
        )
        parts.append(
            f"({confirmed} OR EXISTS(SELECT 1 FROM app.lead_drafts d "
            f"WHERE d.team_id=x.team_id AND d.lead_id=x.id AND d.status='pending' AND ({draft})))"
        )
    if status == "pending":
        parts.append(CAN_CONFIRM_PENDING)
        params["is_admin"] = is_admin
    elif status == "confirmed":
        parts.append(f"x.confirmed_data IS NOT NULL AND NOT {HAS_PENDING_DRAFT}")
    elif status == "mine":
        parts.append(f"{FIRST_RECORDER_OF_X} = :me")
    elif status not in (None, "all"):
        raise ValueError(f"unknown lead status filter: {status}")
    return "".join(f" AND {part}" for part in parts), params


def escape_like(value: str) -> str:
    """把用户输入里的 LIKE 通配符当作普通字符（转义字符是反斜杠）。"""
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def normalized(fields: dict) -> dict:
    """草稿写入时就存规范化的 JSON，确认时客户资料与草稿逐字一致（ADR 0014 第 6 节）。

    输入可能来自已存的确认资料（手工草稿），不合规时返回 409 而不是 500。
    """
    return stored_fields(fields)


class SqlLeadRepository:
    def __init__(self, session: AsyncSession, actor: Actor, max_future: timedelta = MAX_FUTURE):
        self.session, self.actor = session, actor
        self.max_future = max_future

    async def rows(self, sql: str, **params) -> list[dict]:
        result = await self.session.execute(
            text(sql), {**params, "team": self.actor.team_id, "me": self.actor.user_id}
        )
        return [dict(row) for row in result.mappings()]

    async def one(self, sql: str, **params) -> dict:
        rows = await self.rows(sql, **params)
        if not rows:
            raise NotFound()
        return rows[0]

    async def exhibition(self, exhibition_id: UUID) -> dict:
        return await self.one(
            "SELECT * FROM app.exhibitions WHERE team_id=:team AND id=:id", id=exhibition_id
        )

    async def team_context(self) -> dict:
        """AI 整理的团队上下文：公司背景和产品术语存放在团队上（ADR 0014 第 9 节）。"""
        return await self.one(
            "SELECT company_background,product_glossary FROM app.teams WHERE id=:team"
        )

    async def email_source(self, lead_id: UUID) -> dict:
        """写跟进邮件要读的全部内容（EA-10），一次读完，之后不再占用连接。

        只取已确认资料，不碰待确认草稿；发件人资料是调用者本人的，还没有资料行时为空字符串。
        """
        return await self.one(
            """SELECT l.confirmed_data, e.name AS exhibition_name, t.company_name,
                      coalesce(p.sender_name, '') AS sender_name,
                      coalesce(p.email_signature, '') AS email_signature
               FROM app.leads l
               JOIN app.exhibitions e ON e.team_id = l.team_id AND e.id = l.exhibition_id
               JOIN app.teams t ON t.id = l.team_id
               LEFT JOIN app.profiles p ON p.user_id = :me
               WHERE l.team_id = :team AND l.id = :id""",
            id=lead_id,
        )

    async def member_names(self) -> dict[UUID, str]:
        """录入人/确认人的当前显示名（Q12），包括已移除成员。"""
        rows = await self.rows("SELECT user_id,display_name FROM app.team_member_names()")
        return {row["user_id"]: row["display_name"] for row in rows}

    async def summary(self, conversation_id: UUID) -> dict | None:
        """摘要行附带 covered_count：覆盖范围内实际存在的记录数。

        删除记录后 sequence 会留空号（不重新编号），所以“覆盖到第几号”不等于“覆盖了几条”。
        上下文窗口按条数计算，比较时必须用 covered_count。
        """
        await self.conversation(conversation_id)
        rows = await self.rows(
            """SELECT s.*,(SELECT count(*) FROM app.messages m
                 WHERE m.team_id=s.team_id AND m.conversation_id=s.conversation_id
                 AND m.sequence<=s.through_sequence) AS covered_count
            FROM app.conversation_summaries s
            WHERE s.team_id=:team AND s.conversation_id=:id""",
            id=conversation_id,
        )
        return rows[0] if rows else None

    async def summary_messages(
        self, conversation_id: UUID, after: int, within_first: int
    ) -> list[dict]:
        """返回最早 ``within_first`` 条记录中序号大于 ``after`` 的部分（最多 20 条）。

        ``within_first`` 是条数（上下文窗口之外的历史条数），不是序号：有空号时两者不同。
        """
        await self.conversation(conversation_id)
        return await self.rows(
            """SELECT id,sequence,content,recorded_at FROM (
                 SELECT id,sequence,content,recorded_at FROM app.messages
                 WHERE team_id=:team AND conversation_id=:id ORDER BY sequence LIMIT :first
               ) oldest WHERE sequence>:after ORDER BY sequence LIMIT 20""",
            id=conversation_id,
            after=after,
            first=within_first,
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
        await self.rows(
            """INSERT INTO app.conversation_summaries
            (team_id,conversation_id,content,through_sequence,through_message_id,version,
             model_id,prompt_version,token_usage,updated_by)
            VALUES(:team,:id,:content,:sequence,:message,:version,:model,:prompt,
                CAST(:usage AS jsonb),:me)
            ON CONFLICT(team_id,conversation_id) DO UPDATE SET content=:content,
                through_sequence=:sequence,through_message_id=:message,version=:version,
                model_id=:model,prompt_version=:prompt,token_usage=CAST(:usage AS jsonb),
                updated_at=now(),updated_by=:me
            RETURNING conversation_id""",
            id=conversation_id,
            content=content,
            sequence=sequence,
            message=message_id,
            version=version + 1,
            model=model,
            prompt=prompt,
            usage=json_text(usage),
        )
        saved = await self.summary(conversation_id)
        assert saved is not None
        return saved

    async def delete_summary(self, conversation_id: UUID) -> None:
        await self.rows(
            """DELETE FROM app.conversation_summaries
               WHERE team_id=:team AND conversation_id=:id RETURNING conversation_id""",
            id=conversation_id,
        )

    async def update_run_context(self, run_id: UUID, context: dict) -> None:
        await self.rows(
            """UPDATE app.processing_runs
            SET context_snapshot=context_snapshot || CAST(:context AS jsonb)
            WHERE team_id=:team AND id=:id AND status='running' RETURNING id""",
            id=run_id,
            context=json_text(context, default=str),
        )

    async def create(self, exhibition_id: UUID, lead_id: UUID) -> dict:
        """幂等新建客户及其客户会话，并在同一事务写个人回执（回执与业务行同生共死）。"""
        await self.exhibition(exhibition_id)
        inserted = await self.rows(
            """INSERT INTO app.leads(id,team_id,created_by,exhibition_id)
               VALUES(:id,:team,:me,:exhibition)
               ON CONFLICT(id) DO NOTHING RETURNING id""",
            id=lead_id,
            exhibition=exhibition_id,
        )
        if inserted:
            await self.rows(
                """INSERT INTO app.conversations(id,team_id,created_by,kind,lead_id,exhibition_id)
                   VALUES(:id,:team,:me,'lead',:lead,:exhibition)
                   RETURNING id""",
                id=uuid4(),
                lead=lead_id,
                exhibition=exhibition_id,
            )
            await self.receipt(lead_id, ReceiptKind.LEAD)
        lead = await self.lead(lead_id)
        if lead["exhibition_id"] != exhibition_id:
            raise Conflict("新建标识已用于其他展会，请重新开始录入。")
        return lead

    async def claim(self, client_id: UUID, kind: ReceiptKind) -> bool:
        """占用本人的提交回执（同一事务）；True = 第一次提交，False = 重放（EA-22）。

        与下面的 ``receipt`` 不同：这里在用例的第一条业务语句执行，用来决定是否重放；
        ``receipt`` 是新建客户/提交记录在业务行写好后补写回执，重放靠业务表自己的唯一键。
        """
        return await claim_receipt(self.session, self.actor.user_id, client_id, kind)

    async def require_unused_by_other_kind(self, client_id: UUID, kind: ReceiptKind) -> None:
        """只读：编号已是别的种类的回执时 409（AI 整理在开头调用，回执稍后才占用）。"""
        await require_unused_by_other_kind(self.session, self.actor.user_id, client_id, kind)

    async def receipt(self, client_id: UUID, kind: ReceiptKind) -> None:
        await self.rows(
            """INSERT INTO app.sync_receipts(user_id,client_id,kind) VALUES(:me,:client,:kind)
               ON CONFLICT(user_id,client_id) DO NOTHING RETURNING client_id""",
            client=client_id,
            kind=kind.value,
        )

    async def lead(self, lead_id: UUID, *, lock: bool = False) -> dict:
        return await self.one(
            """SELECT l.*,c.id AS conversation_id FROM app.leads l
               JOIN app.conversations c ON c.lead_id=l.id AND c.team_id=l.team_id
               WHERE l.team_id=:team AND l.id=:id"""
            + (" FOR UPDATE OF l" if lock else ""),
            id=lead_id,
        )

    async def record_counts_by_author(self, lead_id: UUID) -> dict[UUID, int]:
        """这位客户的记录按录入人计数（删除客户前的提示，EA-20 C17）。只读，在团队范围内（RLS）。"""
        rows = await self.rows(
            """SELECT m.created_by, count(*) AS n FROM app.messages m
               JOIN app.conversations c ON c.id=m.conversation_id AND c.team_id=m.team_id
               WHERE m.team_id=:team AND c.lead_id=:lead GROUP BY m.created_by""",
            lead=lead_id,
        )
        return {row["created_by"]: row["n"] for row in rows}

    async def list(
        self,
        exhibition_id: UUID,
        offset: int,
        limit: int,
        *,
        q: str | None = None,
        status: str | None = None,
    ) -> list[dict]:
        """一页客户（展会内，``updated_at DESC``）。条件由 ``lead_conditions`` 拼出：
        ``q`` 是搜索（EA-07 D3），``status`` 是 EA-19 的筛选，同时给出时取交集。

        每行另带这位客户的待确认草稿的 ``pending_candidate``、``pending_confirmer_id``
        （没有草稿时为 NULL），由服务层算成卡片的 ``display`` 和 ``can_confirm`` 后去掉。
        ``draft_data``（同一份草稿的字段）留在行里：EA-07 的“选择客户”面板用它显示没确认的客户。
        """
        await self.exhibition(exhibition_id)
        where, params = lead_conditions(q=q, status=status, is_admin=self.actor.is_admin)
        return await self.rows(
            # 先在子查询里分好页，再为这一页的客户取第一条记录：LATERAL 若写在外层，
            # PostgreSQL 会在排序和 OFFSET 之前为全部客户各算一次（1 万条时深分页慢 4–5 倍）。
            f"""SELECT l.*, pd.id IS NOT NULL AS has_draft,
                 pd.candidate_data AS pending_candidate, pd.confirmer_id AS pending_confirmer_id,
                 pd.candidate_data AS draft_data,
                 {FIRST_RECORD_COLUMNS}
               FROM (SELECT * FROM app.leads x
                     WHERE x.team_id=:team AND x.exhibition_id=:id{where}
                     ORDER BY updated_at DESC,id LIMIT :limit OFFSET :offset) l
               {PENDING_DRAFT_JOIN}
               {FIRST_RECORD_JOIN}
               ORDER BY l.updated_at DESC,l.id""",
            id=exhibition_id,
            limit=limit,
            offset=offset,
            **params,
        )

    async def pending_notes(self, exhibition_id: UUID, resolution: str) -> list[dict]:
        """本人持有的、这个展会的随手记（待处理 ``needs_selection`` 或展会笔记 ``note``）。

        走 tb0008 的部分索引（needs_selection）；转交来的随手记 ``notes_holder_id`` 已经是本人，
        录入人 ``created_by`` 仍是原作者（PO D4）。
        """
        return await self.rows(
            """SELECT m.*,c.exhibition_id FROM app.messages m
               JOIN app.conversations c ON c.team_id=m.team_id AND c.id=m.conversation_id
               WHERE m.team_id=:team AND m.conversation_kind='notes'
               AND m.notes_holder_id=:me AND m.resolution=:resolution
               AND c.exhibition_id=:exhibition
               ORDER BY m.captured_at, m.sequence""",
            exhibition=exhibition_id,
            resolution=resolution,
        )

    async def suggested_customers(self, exhibition_id: UUID) -> dict[UUID, dict]:
        """同组的另一半已经分给客户时，后到的这一半默认选谁（ADR 0014 增补 B.3、A.4）。

        键是后到的待处理记录 ID。分组号由手机生成，不是安全边界，所以两边都只在本人持有的
        随手记里找；客户经另一半的 ``routed_message_id`` 找到，客户或那条副本删了就没有建议。
        同组有几条已分配时取记录时间最早的一条。
        """
        rows = await self.rows(
            """SELECT DISTINCT ON (late.id) late.id, l.id AS lead_id, l.confirmed_data,
                      p.candidate_data, early.captured_at, early.capture_kind
               FROM app.messages late
               JOIN app.conversations n ON n.team_id=late.team_id AND n.id=late.conversation_id
               JOIN app.messages early ON early.team_id=late.team_id
                 AND early.capture_group_id=late.capture_group_id AND early.id<>late.id
                 AND early.conversation_kind='notes' AND early.notes_holder_id=:me
                 AND early.resolution='customer'
               JOIN app.messages copy ON copy.team_id=early.team_id
                 AND copy.id=early.routed_message_id
               JOIN app.conversations c ON c.team_id=copy.team_id AND c.id=copy.conversation_id
               JOIN app.leads l ON l.team_id=c.team_id AND l.id=c.lead_id
               LEFT JOIN app.lead_drafts p ON p.team_id=l.team_id AND p.lead_id=l.id
                 AND p.status='pending'
               WHERE late.team_id=:team AND late.conversation_kind='notes'
               AND late.notes_holder_id=:me AND late.resolution='needs_selection'
               AND n.exhibition_id=:exhibition AND l.exhibition_id=:exhibition
               ORDER BY late.id, early.captured_at, early.id""",
            exhibition=exhibition_id,
        )
        return {row["id"]: row for row in rows}

    async def my_pending_drafts(self, exhibition_id: UUID) -> list[dict]:
        """轮到本人确认的待确认草稿（这个展会）。"""
        return await self.rows(
            """SELECT d.*,l.exhibition_id FROM app.lead_drafts d
               JOIN app.leads l ON l.team_id=d.team_id AND l.id=d.lead_id
               WHERE d.team_id=:team AND d.status='pending' AND d.confirmer_id=:me
               AND l.exhibition_id=:exhibition
               ORDER BY d.created_at""",
            exhibition=exhibition_id,
        )

    async def leads_with_my_unprocessed(self, exhibition_id: UUID) -> list[UUID]:
        """有本人录入、还没进到基线草稿里的记录的客户（“需要重试”和“处理中”的候选）。

        基线草稿的取法和 ``processing_states`` 相同；客户会话记录对全队可见，所以显式写
        ``created_by = :me``（增补 A.6）。
        """
        rows = await self.rows(
            """SELECT l.id FROM app.leads l
               JOIN app.conversations c ON c.team_id=l.team_id AND c.lead_id=l.id
               WHERE l.team_id=:team AND l.exhibition_id=:exhibition
               AND EXISTS(SELECT 1 FROM app.messages m
                 WHERE m.team_id=:team AND m.conversation_id=c.id AND m.created_by=:me
                 AND NOT (m.id = ANY(COALESCE(
                   (SELECT d.included_message_ids FROM app.lead_drafts d
                    WHERE d.team_id=:team AND d.lead_id=l.id AND d.status='pending'),
                   (SELECT d.included_message_ids FROM app.lead_drafts d
                    WHERE d.team_id=:team AND d.id=l.confirmed_draft_id),
                   '{}'::uuid[]))))
               ORDER BY l.updated_at DESC,l.id""",
            exhibition=exhibition_id,
        )
        return [row["id"] for row in rows]

    async def summary_counts(self, exhibition_id: UUID) -> dict:
        """首页“今天已记”（EA-17 验收 1，PO D9）：只算本人、这个展会。

        “已确认”见 ``count_confirmed``。

        - ``recorded_today``：本人录入、已经在服务器上的记录中，``captured_at`` 按展会时区落在
          “今天”的条数。“今天”用数据库时钟在展会时区里判断。分配给客户的随手记有两条记录
          （随手记里的原文和客户会话里的副本，作者和时间相同），副本只算一次：被某条随手记的
          ``routed_message_id`` 指向的记录不算。
        """
        return await self.one(
            """SELECT
                 (SELECT count(*) FROM app.messages m
                  JOIN app.conversations c ON c.team_id=m.team_id AND c.id=m.conversation_id
                  WHERE m.team_id=:team AND m.created_by=:me AND c.exhibition_id=e.id
                  AND (m.captured_at AT TIME ZONE e.timezone)::date
                      = (now() AT TIME ZONE e.timezone)::date
                  AND NOT EXISTS(SELECT 1 FROM app.messages n
                    WHERE n.team_id=m.team_id AND n.routed_message_id=m.id)) AS recorded_today,
                 e.timezone AS exhibition_timezone
               FROM app.exhibitions e WHERE e.team_id=:team AND e.id=:id""",
            id=exhibition_id,
        )

    async def count_leads(self, exhibition_id: UUID, *, status: str) -> int:
        """这个展会里符合筛选的客户数（EA-19 “待确认”按钮上的数字；不带搜索词，架构师 Q11）。"""
        where, params = lead_conditions(status=status, is_admin=self.actor.is_admin)
        row = await self.one(
            f"""SELECT count(*) AS count FROM app.leads x
               WHERE x.team_id=:team AND x.exhibition_id=:id{where}""",
            id=exhibition_id,
            **params,
        )
        return row["count"]

    async def count_confirmed(
        self, exhibition_id: UUID, *, confirmed_by: UUID | None = None
    ) -> int:
        """这个展会的已确认客户数（``confirmed_data IS NOT NULL``）。唯一的“已确认客户”口径：
        首页“已确认”（``confirmed_by`` = 本人，EA-08 PO D9）和 EA-19 导出前的“可导出”都调用它
        （架构师 Q11：两处是同一个数，不能各写一份）。

        ``confirmed_by`` 记的是最后一次确认的人（PO Q20）。
        """
        row = await self.one(
            """SELECT count(*) AS count FROM app.leads
               WHERE team_id=:team AND exhibition_id=:id AND confirmed_data IS NOT NULL
               AND (CAST(:by AS uuid) IS NULL OR confirmed_by=CAST(:by AS uuid))""",
            id=exhibition_id,
            by=confirmed_by,
        )
        return row["count"]

    async def count_unconfirmed(self, exhibition_id: UUID) -> int:
        """这个展会里从没确认过的客户数（全队；整理中、整理失败的也算，PO Q3）。

        导出里不会有它们。
        """
        row = await self.one(
            """SELECT count(*) AS count FROM app.leads
               WHERE team_id=:team AND exhibition_id=:id AND confirmed_data IS NULL""",
            id=exhibition_id,
        )
        return row["count"]

    async def count_before(self, conversation_id: UUID, sequence: int) -> int:
        """会话中序号小于 ``sequence`` 的实际记录数（删除记录会留空号，不能用 sequence-1）。"""
        row = await self.one(
            """SELECT count(*) AS count FROM app.messages
               WHERE team_id=:team AND conversation_id=:id AND sequence<:sequence""",
            id=conversation_id,
            sequence=sequence,
        )
        return row["count"]

    async def first_record(self, lead_id: UUID) -> dict:
        """单个客户的第一条记录时间、校正标记和录入人（与列表、导出同一个 SQL 片段）。"""
        return await self.one(
            f"""SELECT {FIRST_RECORD_COLUMNS} FROM app.leads l {FIRST_RECORD_JOIN}
               WHERE l.team_id=:team AND l.id=:id""",
            id=lead_id,
        )

    async def details(self, lead_id: UUID) -> dict:
        lead = await self.lead(lead_id)
        messages = await self.messages(lead["conversation_id"])
        has_older = bool(messages) and (
            await self.count_before(lead["conversation_id"], messages[0]["sequence"]) > 0
        )
        exhibition = await self.exhibition(lead["exhibition_id"])
        return {
            **lead,
            **(await self.first_record(lead_id)),
            "messages": messages,
            "exhibition_name": exhibition["name"],
            "exhibition_timezone": exhibition["timezone"],
            "older_messages_before": messages[0]["sequence"] if has_older else None,
            "draft": await self.pending(lead_id),
        }

    async def public_conversation(self, exhibition_id: UUID) -> dict:
        """按展会幂等取得本人的随手记会话（每人每个展会一份）；唯一索引处理并发打开。"""
        await self.exhibition(exhibition_id)
        await self.rows(
            """INSERT INTO app.conversations(id,team_id,created_by,kind,exhibition_id,
                   notes_holder_id)
               VALUES(:id,:team,:me,'notes',:exhibition,:me) ON CONFLICT DO NOTHING RETURNING id""",
            id=uuid4(),
            exhibition=exhibition_id,
        )
        return await self.one(
            """SELECT * FROM app.conversations WHERE team_id=:team
               AND exhibition_id=:exhibition AND kind='notes' AND notes_holder_id=:me""",
            exhibition=exhibition_id,
        )

    async def conversation(self, conversation_id: UUID, *, lock: bool = False) -> dict:
        return await self.one(
            "SELECT * FROM app.conversations WHERE team_id=:team AND id=:id"
            + (" FOR UPDATE" if lock else ""),
            id=conversation_id,
        )

    async def messages(
        self, conversation_id: UUID, before: int | None = None, limit: int = 50
    ) -> list[dict]:
        await self.conversation(conversation_id)
        rows = await self.rows(
            """SELECT m.*,c.lead_id AS routed_lead_id FROM app.messages m
               LEFT JOIN app.messages r ON r.team_id=m.team_id AND r.id=m.routed_message_id
               LEFT JOIN app.conversations c ON c.team_id=r.team_id AND c.id=r.conversation_id
               WHERE m.team_id=:team AND m.conversation_id=:id
               AND m.sequence < :before ORDER BY m.sequence DESC LIMIT :limit""",
            id=conversation_id,
            before=before if before is not None else 2147483647,
            limit=limit,
        )
        return list(reversed(rows))

    async def message(self, message_id: UUID) -> dict:
        return await self.one(
            """SELECT m.*,c.lead_id,c.exhibition_id FROM app.messages m JOIN app.conversations c
               ON c.id=m.conversation_id AND c.team_id=m.team_id
               WHERE m.team_id=:team AND m.id=:id""",
            id=message_id,
        )

    async def delete_public_message(self, message_id: UUID) -> None:
        """只删本人随手记里的原文；已分配的客户副本独立保留。RLS 再限定持有人。"""
        await self.one(
            """DELETE FROM app.messages
               WHERE team_id=:team AND id=:id AND conversation_kind='notes' RETURNING id""",
            id=message_id,
        )

    async def delete_lead_message(self, message_id: UUID) -> None:
        """删除客户会话中的一条记录；其 processing_runs 经外键级联，已确认草稿的触发记录置空。"""
        await self.one(
            """DELETE FROM app.messages
               WHERE team_id=:team AND id=:id AND conversation_kind='lead' RETURNING id""",
            id=message_id,
        )

    async def submit(
        self,
        conversation_id: UUID,
        client_id: UUID,
        content: str,
        client_captured_at: datetime | None = None,
        copy_from: dict | None = None,
        split_copy: bool = False,
        *,
        capture_kind: str = "text",
        capture_group_id: UUID | None = None,
    ) -> dict:
        """幂等提交一条记录。

        ``copy_from`` 用于分配随手记和拆分（EA-12）：复制出的记录直接带上原文的接收时间、
        采集时间三列、首次提交的原文（``original_content``）和采集方式（INSERT 时写好，
        客户会话里的记录不需要任何 UPDATE 权限）。``content`` 是分配那一刻持有人改过的文字
        （ADR 0014 增补 A.2）。

        - 分配（``split_copy=False``）：副本保留原文录入人和同组编号。原文录入人不是本人时
          （管理员分配转交来的随手记），数据库 INSERT 策略要求调用者是管理员且原作者曾被本团队移除。
        - 拆分（``split_copy=True``，EA-12）：副本由拆分人录入、放进拆分人自己的随手记，记录时间不变
          （架构师 Q6：策略不允许用在职成员的名字写记录）；不带同组编号——几份副本属于不同的客户，
          带着同组编号会让“同组建议客户”（增补 B.3）把一份的客户推荐给另一份。

        幂等比较 ``original_content``（增补 A.2）：手机重试带的是首次提交的文字，
        服务器上的 ``content`` 可能已经被持有人改过，比较它会把合法的重试误判为冲突。
        """
        conversation = await self.conversation(conversation_id)
        rows = await self.rows(
            """SELECT * FROM app.messages WHERE team_id=:team AND client_message_id=:key""",
            key=client_id,
        )
        if rows:
            if (
                rows[0]["conversation_id"] != conversation_id
                or rows[0]["original_content"] != content
            ):
                raise Conflict("消息标识已用于不同内容，原消息保持不变。")
            return rows[0]
        # EA-06：上一条记录整理失败时也能继续追加；未整理的记录由 processing.reconcile 一起登记。
        previous = await self.messages(conversation_id, limit=1)
        if copy_from is not None:
            times = {
                "author": self.actor.user_id if split_copy else copy_from["created_by"],
                "received": copy_from["recorded_at"],
                "client_captured": copy_from["client_captured_at"],
                "captured": copy_from["captured_at"],
                "corrected": copy_from["captured_at_corrected"],
                "original": copy_from["original_content"],
                "capture_kind": copy_from["capture_kind"],
                "group": None if split_copy else copy_from["capture_group_id"],
            }
        else:
            received = (await self.one("SELECT now() AS now"))["now"]
            captured, corrected = resolve_captured_at(client_captured_at, received, self.max_future)
            times = {
                "author": self.actor.user_id,
                "received": received,
                "client_captured": client_captured_at,
                "captured": captured,
                "corrected": corrected,
                "original": content,
                "capture_kind": capture_kind,
                "group": capture_group_id,
            }
        message = await self.one(
            """INSERT INTO app.messages
               (id,team_id,created_by,conversation_id,conversation_kind,notes_holder_id,
                client_message_id,content,original_content,capture_kind,capture_group_id,
                sequence,resolution,recorded_at,client_captured_at,captured_at,
                captured_at_corrected)
               VALUES(:id,:team,:author,:conversation,:kind,:holder,:key,:content,:original,
                      :capture_kind,:group,:sequence,:resolution,:received,:client_captured,
                      :captured,:corrected)
               RETURNING *""",
            id=uuid4(),
            conversation=conversation_id,
            kind=conversation["kind"],
            holder=conversation["notes_holder_id"],
            key=client_id,
            content=content,
            sequence=previous[0]["sequence"] + 1 if previous else 1,
            resolution="needs_selection" if conversation["kind"] == "notes" else None,
            **times,
        )
        if copy_from is None:
            await self.receipt(client_id, ReceiptKind.MESSAGE)
        return message

    async def update_content(self, message_id: UUID, content: str) -> dict:
        """改一条待处理项的文字（EA-07）。调用方先锁随手记会话（增补 A.3 的锁顺序）。

        数据库只允许持有人改没分配给客户的随手记（tb0008 的策略），这里再写一遍条件，
        让 0 行时报 409 而不是静默成功。``original_content`` 不在 UPDATE 授权里，永远不变。
        """
        rows = await self.rows(
            """UPDATE app.messages SET content=:content
               WHERE team_id=:team AND id=:id AND conversation_kind='notes'
               AND resolution IS DISTINCT FROM 'customer' RETURNING *""",
            id=message_id,
            content=content,
        )
        if not rows:
            raise Conflict("这条记录已分配或已删除，请重新加载核对。")
        return rows[0]

    async def resolve_message(
        self, message_id: UUID, resolution: str, routed_id: UUID | None
    ) -> dict:
        return await self.one(
            """UPDATE app.messages SET resolution=:resolution,routed_message_id=:routed
               WHERE team_id=:team AND id=:id RETURNING *""",
            id=message_id,
            resolution=resolution,
            routed=routed_id,
        )

    async def run(self, run_id: UUID) -> dict:
        return await self.one(
            "SELECT * FROM app.processing_runs WHERE team_id=:team AND id=:id", id=run_id
        )

    async def attempt(self, attempt_id: UUID) -> dict | None:
        rows = await self.rows(
            "SELECT * FROM app.processing_runs WHERE team_id=:team AND attempt_id=:id",
            id=attempt_id,
        )
        return rows[0] if rows else None

    async def runs(self, message_id: UUID) -> list[dict]:
        return await self.rows(
            """SELECT * FROM app.processing_runs WHERE team_id=:team AND message_id=:id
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
        *,
        attempt_no: int = 1,
        schema_version: str | None = None,
    ) -> dict:
        """登记一次运行（status='running'）。``attempt_no`` 只随 INSERT 写入，不在 UPDATE 授权里。

        ``started_at`` 默认取数据库 now()：执行器开始执行时会再写一次（租约从那里算起）；
        进程重启后还没开始的运行按登记时间判断是否过期。
        """
        return await self.one(
            """INSERT INTO app.processing_runs(id,team_id,created_by,message_id,attempt_id,status,
               model_id,prompt_version,context_snapshot,schema_version,attempt_no)
               VALUES(:id,:team,:me,:message,:attempt,'running',:model,:prompt,
                      CAST(:context AS jsonb),:schema,:attempt_no)
               RETURNING *""",
            id=uuid4(),
            message=message_id,
            attempt=attempt_id,
            model=model,
            prompt=prompt,
            context=json_text(context, default=str),
            schema=schema_version
            or (
                "lead-patch-v1"
                if context and context.get("baseline") is not None
                else "lead-fields-v1"
            ),
            attempt_no=attempt_no,
        )

    async def mark_started(self, run_id: UUID) -> None:
        """执行器开始执行：租约从这里开始计时（数据库时钟）。"""
        await self.one(
            """UPDATE app.processing_runs SET started_at=now()
               WHERE team_id=:team AND id=:id AND status='running' RETURNING id""",
            id=run_id,
        )

    async def unfinished_runs(self, conversation_id: UUID) -> list[dict]:
        """客户会话里 status='running' 的运行（规则保证最多一个；多于一个时由 reconcile 收拾）。"""
        return await self.rows(
            """SELECT r.* FROM app.processing_runs r
               JOIN app.messages m ON m.team_id=r.team_id AND m.id=r.message_id
               WHERE r.team_id=:team AND r.status='running' AND m.conversation_id=:conversation
               ORDER BY r.started_at DESC,r.id""",
            conversation=conversation_id,
        )

    async def last_finished_run(self, conversation_id: UUID) -> dict | None:
        """最近结束的一次运行（不含被替代的）：失败状态的原因取它的错误码。"""
        rows = await self.rows(
            """SELECT r.* FROM app.processing_runs r
               JOIN app.messages m ON m.team_id=r.team_id AND m.id=r.message_id
               WHERE r.team_id=:team AND m.conversation_id=:conversation
               AND r.status<>'running' AND r.error_code IS DISTINCT FROM 'SUPERSEDED'
               ORDER BY r.finished_at DESC NULLS LAST,r.id LIMIT 1""",
            conversation=conversation_id,
        )
        return rows[0] if rows else None

    async def uncovered_messages(
        self, conversation_id: UUID, included_ids: list[str], limit: int
    ) -> list[dict]:
        """不在基线草稿集合里的记录，从最早的开始（EA-06b：按记录 ID 判断，不按序号）。"""
        return await self.rows(
            """SELECT * FROM app.messages WHERE team_id=:team AND conversation_id=:conversation
               AND NOT (id = ANY(CAST(:ids AS uuid[]))) ORDER BY sequence LIMIT :limit""",
            conversation=conversation_id,
            ids=included_ids,
            limit=limit,
        )

    async def count_uncovered(self, conversation_id: UUID, included_ids: list[str]) -> int:
        row = await self.one(
            """SELECT count(*) AS count FROM app.messages
               WHERE team_id=:team AND conversation_id=:conversation
               AND NOT (id = ANY(CAST(:ids AS uuid[])))""",
            conversation=conversation_id,
            ids=included_ids,
        )
        return row["count"]

    async def messages_by_ids(self, conversation_id: UUID, ids: list[str]) -> list[dict]:
        return await self.rows(
            """SELECT * FROM app.messages WHERE team_id=:team AND conversation_id=:conversation
               AND id = ANY(CAST(:ids AS uuid[])) ORDER BY sequence""",
            conversation=conversation_id,
            ids=ids,
        )

    async def stale_runs(self, lease_seconds: int, run_id: UUID | None = None) -> list[dict]:
        """本团队租约已过期的未完成运行（数据库时钟），附带客户 ID。

        走部分索引 one_running_message（status='running'）。
        """
        return await self.rows(
            """SELECT r.id,r.attempt_no,r.message_id,c.lead_id FROM app.processing_runs r
               JOIN app.messages m ON m.team_id=r.team_id AND m.id=r.message_id
               JOIN app.conversations c ON c.team_id=m.team_id AND c.id=m.conversation_id
               WHERE r.team_id=:team AND r.status='running'
               AND r.started_at < now() - make_interval(secs => :lease)
               AND (CAST(:run AS uuid) IS NULL OR r.id=CAST(:run AS uuid))
               ORDER BY c.lead_id,r.id""",
            lease=lease_seconds,
            run=run_id,
        )

    async def processing_states(self, lead_ids: list[UUID]) -> dict[UUID, str]:
        """客户列表用的汇总状态：processing（有未完成的运行）/ failed（有未整理的记录）/ idle；
        与客户详情 ``processing.state`` 用同一套词。

        单独一条查询，不改列表本身的 SQL（EA-02b 同时在改它）。
        """
        if not lead_ids:
            return {}
        rows = await self.rows(
            """SELECT l.id,
                 EXISTS(SELECT 1 FROM app.processing_runs r
                   JOIN app.messages m ON m.team_id=r.team_id AND m.id=r.message_id
                   WHERE r.team_id=:team AND r.status='running' AND m.conversation_id=c.id)
                   AS processing,
                 EXISTS(SELECT 1 FROM app.messages m
                   WHERE m.team_id=:team AND m.conversation_id=c.id
                   AND NOT (m.id = ANY(COALESCE(
                     (SELECT d.included_message_ids FROM app.lead_drafts d
                      WHERE d.team_id=:team AND d.lead_id=l.id AND d.status='pending'),
                     (SELECT d.included_message_ids FROM app.lead_drafts d
                      WHERE d.team_id=:team AND d.id=l.confirmed_draft_id),
                     '{}'::uuid[])))) AS uncovered
               FROM app.leads l
               JOIN app.conversations c ON c.team_id=l.team_id AND c.lead_id=l.id
               WHERE l.team_id=:team AND l.id = ANY(CAST(:ids AS uuid[]))""",
            ids=[str(i) for i in lead_ids],
        )
        return {
            row["id"]: "processing"
            if row["processing"]
            else ("failed" if row["uncovered"] else "idle")
            for row in rows
        }

    async def finish_run(self, run_id: UUID, values: dict) -> dict:
        return await self.one(
            """UPDATE app.processing_runs SET status=:status, error_code=:error_code,
               draft_id=:draft_id, model_id=COALESCE(:model_id,model_id),
               token_usage=CAST(:token_usage AS jsonb), calls=:calls, latency_ms=:latency_ms,
               finished_at=now() WHERE team_id=:team AND id=:id RETURNING *""",
            id=run_id,
            status=values["status"],
            error_code=values.get("error_code"),
            draft_id=values.get("draft_id"),
            model_id=values.get("model_id"),
            token_usage=json_text(values.get("token_usage")),
            calls=values.get("calls", 0),
            latency_ms=values.get("latency_ms"),
        )

    async def draft(self, draft_id: UUID) -> dict:
        return await self.one(
            "SELECT * FROM app.lead_drafts WHERE team_id=:team AND id=:id", id=draft_id
        )

    async def pending(self, lead_id: UUID) -> dict | None:
        rows = await self.rows(
            """SELECT * FROM app.lead_drafts WHERE team_id=:team AND lead_id=:id
               AND status='pending'""",
            id=lead_id,
        )
        return rows[0] if rows else None

    async def new_draft(
        self,
        lead: dict,
        fields: dict,
        trigger: dict | None = None,
        included: list[str] | None = None,
        ai: bool = False,
        *,
        card_facts: dict | None = None,
        source_conflicts: list[dict] | None = None,
    ) -> dict:
        """新建待确认草稿。

        ``ai``：AI 草稿把这次的完整字段同时写进 ``ai_candidate_data``（增补 A.5，“你改过”的基准），
        手工草稿为 NULL。这一列只随 INSERT 写入，没有 UPDATE 授权。

        AI 草稿：``trigger`` 是触发这次整理的记录（这批输入的最后一条），确认人等于它的录入人
        （不论谁点了整理），四列外键在数据库层强制这一点。手工草稿：没有触发记录，确认人等于发起人。
        ``included``：草稿包含了哪些记录（EA-06b）。AI 草稿 = 基线的集合 + 本次输入；
        手工草稿 = 已确认草稿的集合。只随 INSERT 写入，不在 UPDATE 授权里。
        """
        fields = normalized(fields)
        return await self.one(
            """INSERT INTO app.lead_drafts
               (id,team_id,created_by,lead_id,conversation_id,base_version,candidate_data,
                changed_fields,trigger_message_id,trigger_message_kind,confirmer_id,
                included_message_ids,ai_candidate_data,
                card_facts,source_conflicts)
               VALUES(:id,:team,:me,:lead,:conversation,:version,CAST(:fields AS jsonb),
                      CAST(:changes AS jsonb),:trigger,:trigger_kind,:confirmer,
                      CAST(:included AS uuid[]),CAST(:ai AS jsonb),
                      CAST(:card_facts AS jsonb),CAST(:conflicts AS jsonb))
               RETURNING *""",
            included=sorted(set(included or [])),
            ai=json_text(fields) if ai else None,
            card_facts=json_text(card_facts) if card_facts else None,
            conflicts=json_text(source_conflicts) if source_conflicts else None,
            id=uuid4(),
            lead=lead["id"],
            # 客户自己的会话：外键要求触发记录也在这个会话里（ADR 0014 第 3 节）。
            conversation=lead["conversation_id"],
            version=lead["version"],
            fields=json_text(fields),
            changes=json_text(
                [
                    key
                    for key, value in fields.items()
                    if value != (lead["confirmed_data"] or {}).get(key)
                ]
            ),
            trigger=trigger["id"] if trigger else None,
            trigger_kind="lead" if trigger else None,
            confirmer=trigger["created_by"] if trigger else self.actor.user_id,
        )

    async def supersede(self, draft_id: UUID) -> None:
        await self.rows(
            """UPDATE app.lead_drafts SET status='superseded'
            WHERE team_id=:team AND id=:id RETURNING id""",
            id=draft_id,
        )

    async def newer_draft(self, draft: dict) -> dict | None:
        """这份草稿之后，客户最新的有效草稿（待确认或已确认）和它的“谁、何时”（增补 B.1）。

        - AI 草稿：触发记录的录入人和接收时间（``recorded_at``，不是采集时间：离线补传时
          采集时间可能早于用户开始编辑，先后顺序会看起来颠倒）；
        - 手工草稿，或触发记录之后被删了：草稿的创建人和创建时间。
        没有更新的草稿时返回 None（原因是 ``RECORD_DELETED``）。
        """
        rows = await self.rows(
            """SELECT d.id, COALESCE(m.created_by, d.created_by) AS by_user,
                      COALESCE(m.recorded_at, d.created_at) AS at
               FROM app.lead_drafts d
               LEFT JOIN app.messages m ON m.team_id=d.team_id AND m.id=d.trigger_message_id
               WHERE d.team_id=:team AND d.lead_id=:lead AND d.id<>:id
                 AND d.status IN ('pending','confirmed') AND d.created_at>=:created
               ORDER BY d.created_at DESC LIMIT 1""",
            lead=draft["lead_id"],
            id=draft["id"],
            created=draft["created_at"],
        )
        return rows[0] if rows else None

    async def supersede_for_message(self, message_id: UUID) -> None:
        """删除记录前先替代它触发的待确认草稿；数据库触发器在外键置空时也会兜底。"""
        await self.rows(
            """UPDATE app.lead_drafts SET status='superseded'
            WHERE team_id=:team AND trigger_message_id=:id AND status='pending' RETURNING id""",
            id=message_id,
        )

    async def edit_draft(self, draft_id: UUID, fields: dict) -> dict:
        draft = await self.draft(draft_id)
        lead = await self.lead(draft["lead_id"])
        fields = normalized(fields)
        return await self.one(
            """UPDATE app.lead_drafts
               SET candidate_data=CAST(:fields AS jsonb), revision=revision+1,
               changed_fields=CAST(:changes AS jsonb)
               WHERE team_id=:team AND id=:id RETURNING *""",
            id=draft_id,
            fields=json_text(fields),
            changes=json_text(
                [
                    key
                    for key, value in fields.items()
                    if value != (lead["confirmed_data"] or {}).get(key)
                ]
            ),
        )

    async def confirm(self, lead_id: UUID, draft_id: UUID) -> dict:
        """先确认草稿，再用草稿内容更新客户（顺序由客户确认触发器要求）。

        ``confirmed_data`` 直接取草稿的 ``candidate_data``，不经应用重新序列化，
        触发器再核对二者相等；``confirmed_by``/``confirmed_at`` 由触发器写入。
        """
        await self.one(
            """UPDATE app.lead_drafts SET status='confirmed' WHERE team_id=:team AND id=:id
               RETURNING id""",
            id=draft_id,
        )
        await self.one(
            """UPDATE app.leads l SET confirmed_data=d.candidate_data,version=l.version+1,
               confirmed_draft_id=d.id,updated_at=now()
               FROM app.lead_drafts d
               WHERE l.team_id=:team AND l.id=:lead AND d.team_id=l.team_id AND d.id=:draft
               RETURNING l.id""",
            lead=lead_id,
            draft=draft_id,
        )
        return await self.lead(lead_id)

    async def delete(self, lead_id: UUID) -> None:
        """删除客户（级联删除会话、记录和草稿）；同一事务里先删它未决定的多位客户提示。

        ``split_prompts`` 是日志表，没有指向客户的外键（增补 C）：未决定的行带客户姓名，
        客户删了它们就没有用了，所以在这里删掉；已决定的行不含姓名，留作误报统计。
        """
        await self.delete_open_split_prompts(lead_id)
        await self.one(
            "DELETE FROM app.leads WHERE team_id=:team AND id=:id RETURNING id", id=lead_id
        )

    # ---- EA-12 多位客户提示（ADR 0014 增补 C）----

    async def insert_split_prompt(
        self, lead_id: UUID, run_id: UUID, message_ids: list[str], mentions: list[dict], prompt: str
    ) -> dict:
        """运行保存草稿的同一事务里记下提示；``created_by`` 是运行代表的成员（INSERT 策略）。"""
        return await self.one(
            """INSERT INTO app.split_prompts
               (id,team_id,created_by,lead_id,run_id,message_ids,mentions,prompt_version)
               VALUES(:id,:team,:me,:lead,:run,CAST(:ids AS uuid[]),CAST(:mentions AS jsonb),
                      :prompt)
               RETURNING *""",
            id=uuid4(),
            lead=lead_id,
            run=run_id,
            ids=sorted(set(message_ids)),
            mentions=json_text(mentions, ensure_ascii=False),
            prompt=prompt,
        )

    async def split_prompt(self, prompt_id: UUID) -> dict:
        return await self.one(
            "SELECT * FROM app.split_prompts WHERE team_id=:team AND id=:id", id=prompt_id
        )

    async def open_split_prompts(self, lead_id: UUID, included_ids: list[str]) -> list[dict]:
        """这份草稿上未决定的提示，最新的在前：提示的记录和草稿包含的记录有交集。

        挂在记录上而不是草稿上：之后的补充生成新草稿时提示不会丢（新运行只看新输入，
        不会再检测旧记录）；记录被删掉、不在草稿里了，提示自然不再显示，也不再挡确认。
        """
        if not included_ids:
            return []
        return await self.rows(
            """SELECT * FROM app.split_prompts WHERE team_id=:team AND lead_id=:lead
               AND decision IS NULL AND message_ids && CAST(:ids AS uuid[])
               ORDER BY created_at DESC, id""",
            lead=lead_id,
            ids=sorted({str(i) for i in included_ids}),
        )

    async def decide_split_prompt(self, prompt_id: UUID, decision: str) -> dict:
        """写一次选择；``decided_by``/``decided_at`` 和清空 ``mentions`` 由触发器做。"""
        return await self.one(
            """UPDATE app.split_prompts SET decision=:decision
               WHERE team_id=:team AND id=:id RETURNING *""",
            id=prompt_id,
            decision=decision,
        )

    async def delete_open_prompts_on(
        self, lead_id: UUID, message_ids: list[str], *, keep: UUID | None = None
    ) -> None:
        """作废这些记录上没决定的提示（直接删除，QA EA-QA-24、PO 2026-12-24）。

        一条记录同时只能有一条没决定的提示，最后只能有一个决定：重新整理给记录生成新提示时，
        旧的没决定的作废；回答一条提示后，同一批记录上其余没决定的作废（``keep`` 是刚回答的那条）。
        没决定的行没有统计价值（误报统计只看有决定的行），删除不丢统计；tb0009 的 DELETE 策略
        正好只允许删 ``decision IS NULL`` 的行，不需要迁移。
        """
        if not message_ids:
            return
        await self.rows(
            """DELETE FROM app.split_prompts WHERE team_id=:team AND lead_id=:lead
               AND decision IS NULL AND message_ids && CAST(:ids AS uuid[])
               AND (CAST(:keep AS uuid) IS NULL OR id <> CAST(:keep AS uuid)) RETURNING id""",
            lead=lead_id,
            ids=sorted({str(i) for i in message_ids}),
            keep=str(keep) if keep else None,
        )

    async def decided_records(self, lead_id: UUID, message_ids: list[str]) -> set[str]:
        """这些记录里已经有决定（“不是”或拆分）的那几条。"""
        if not message_ids:
            return set()
        wanted = {str(i) for i in message_ids}
        rows = await self.rows(
            """SELECT DISTINCT CAST(unnest(message_ids) AS text) AS id FROM app.split_prompts
               WHERE team_id=:team AND lead_id=:lead
               AND decision IS NOT NULL AND message_ids && CAST(:ids AS uuid[])""",
            lead=lead_id,
            ids=sorted(wanted),
        )
        return {row["id"] for row in rows} & wanted

    async def detected_records(self, message_ids: list[str], versions: frozenset[str]) -> set[str]:
        """这些记录里被多位客户检测“成功检测过”的那几条（QA EA-QA-24，协调者 2026-12-24 方案 (b)）。

        成功检测过 = 有一次 ``status='succeeded'`` 的运行，``prompt_version`` 属于检测版本组
        （``contracts.DETECTING_PROMPT_VERSIONS``），输入（``context_snapshot.input_message_ids``）
        里有这条记录。被替代的运行记成 ``failed``（``error_code='SUPERSEDED'``），整理失败也是
        ``failed``，都不算；正在进行的（``running``，包括正在保存的这一次）也不算。
        """
        if not message_ids or not versions:
            return set()
        wanted = sorted({str(i) for i in message_ids})
        rows = await self.rows(
            """SELECT DISTINCT jsonb_array_elements_text(context_snapshot->'input_message_ids')
                      AS id
               FROM app.processing_runs WHERE team_id=:team AND status='succeeded'
               AND prompt_version = ANY(CAST(:versions AS text[]))
               AND jsonb_exists_any(context_snapshot->'input_message_ids', CAST(:ids AS text[]))""",
            versions=sorted(versions),
            ids=wanted,
        )
        return {row["id"] for row in rows} & set(wanted)

    async def delete_orphan_open_prompts(self, lead_id: UUID) -> None:
        """删掉这位客户上记录已经全部被删除的没决定提示（QA EA-QA-24 补查）。

        提示挂在记录上，没有外键：删除记录后，只挂在被删记录上的没决定提示不会再显示，却一直留在
        表里成了没人能回答的行。只删记录全部不在了的；还有记录在的保留——剩下的记录仍被问，拆分时
        只拆还在的记录（``messages_by_ids`` 只读到存在的记录）。在删除记录的同一事务里调用。
        """
        await self.rows(
            """DELETE FROM app.split_prompts p WHERE p.team_id=:team AND p.lead_id=:lead
               AND p.decision IS NULL
               AND NOT EXISTS (SELECT 1 FROM app.messages m
                               WHERE m.team_id = p.team_id AND m.id = ANY(p.message_ids))
               RETURNING p.id""",
            lead=lead_id,
        )

    async def delete_open_split_prompts(self, lead_id: UUID) -> None:
        await self.rows(
            """DELETE FROM app.split_prompts WHERE team_id=:team AND lead_id=:lead
               AND decision IS NULL RETURNING id""",
            lead=lead_id,
        )

    async def count_records(self, conversation_id: UUID) -> int:
        row = await self.one(
            """SELECT count(*) AS n FROM app.messages
               WHERE team_id=:team AND conversation_id=:id""",
            id=conversation_id,
        )
        return row["n"]


class SqlLeadUnitOfWork:
    """每次调用创建短事务：设置身份、加载并锁定 Actor；退出时提交，异常回滚并清除身份。

    被移除或没有团队的用户在 ``load_actor`` 处得到 403，不会执行任何业务语句。
    """

    def __init__(
        self, factory: async_sessionmaker, user_id: UUID, *, max_future: timedelta = MAX_FUTURE
    ):
        self.factory, self.user_id = factory, user_id
        self.max_future = max_future

    @asynccontextmanager
    async def __call__(self) -> AsyncIterator[SqlLeadRepository]:
        try:
            async with self.factory() as session, session.begin():
                actor = await begin_actor(session, self.user_id)
                yield SqlLeadRepository(session, actor, self.max_future)
        except DBAPIError as exc:
            translated = translate_db_error(exc)
            if translated is None:
                raise
            raise translated from None


async def accepted_client_ids(
    factory: async_sessionmaker, user_id: UUID, client_ids: list[UUID]
) -> list[UUID]:
    """同步回执查询：只回答哪些 ID 已入库，不返回内容；不要求当前仍是团队成员。

    回执表按个人隔离（RLS ``user_id = ME``），被移除或换团队后仍能查到自己的回执，
    手机据此删除已入库的本地副本。每次最多 200 个 ID（ADR 0014 第 7 节）。
    """
    if len(client_ids) > MAX_RECEIPT_IDS:
        raise ValueError("too many client ids")
    async with factory() as session, session.begin():
        await set_identity(session, user_id)
        result = await session.execute(
            text(
                "SELECT client_id FROM app.sync_receipts "
                "WHERE user_id=:me AND client_id = ANY(:ids)"
            ),
            {"me": user_id, "ids": list(client_ids)},
        )
        return [row[0] for row in result]
