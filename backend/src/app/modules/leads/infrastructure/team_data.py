"""成员管理用到的业务数据查询与随手记转交（EA-03，ADR 0014 第 5、8 节和增补 B.5）。

为什么放在 leads 模块：这些语句读写的是 ``leads``、``messages``、``conversations`` 这些业务表；
identity 模块只通过 ``TeamDataPort`` 协议使用它们，不直接写业务表的 SQL。

为什么不放进 SECURITY DEFINER 函数：ADR 0014 第 1 节规定 definer 函数不读写业务表。
这里的每条语句都由 ``app_runtime`` 在调用者自己的 RLS 下执行：
- 成员客户数：按 ``leads.created_by`` 计数，任何成员都能看到全部客户（规则 2）；
- 当前团队有没有业务数据：接受邀请时由服务层判断，结果作为唯一信任的布尔值传给
  ``accept_invite_commit``；必须在 prepare 拿到全部锁之后调用
  （第 7 节“读业务数据的判断必须放在加锁之后”）；
- 随手记转交：必须在同一事务里、``remove_member`` 之后调用。移除之前，管理员在 RLS 下看不到成员的
  随手记；移除之后，``messages``/``conversations`` 的 SELECT 和 UPDATE 策略对“已移除成员、未分配”的
  随手记放行，所以这里能查到并改到。

副作用：只有 ``transfer_open_notes`` 写库；调用方负责事务边界（一个请求一个短事务）。
"""

from __future__ import annotations

from uuid import UUID, uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.identity.domain.actor import Actor


class SqlTeamData:
    """``TeamDataPort`` 的 SQL 实现；语句显式写 ``team_id``，让查询走以 team_id 开头的索引。"""

    def __init__(self, session: AsyncSession):
        self.session = session

    async def customer_counts(self, team_id: UUID) -> dict[UUID, int]:
        """每位成员录入（创建）的客户数，键是 ``leads.created_by``；没有客户的成员不在结果里。"""
        rows = await self.session.execute(
            text(
                "SELECT created_by, count(*) AS n FROM app.leads "
                "WHERE team_id = :team GROUP BY created_by"
            ),
            {"team": team_id},
        )
        return {row.created_by: row.n for row in rows}

    async def current_team_has_business_data(self) -> bool:
        """调用者当前团队里是否有客户或任何记录（含本人随手记）。

        用 ``app.current_team_id()`` 而不是传入的团队 ID：接受邀请时还没有 Actor，
        当前团队就是 RLS 认定的那个。调用者是该团队唯一的有效成员，RLS 下能看到团队除
        “以前被移除成员已分配过的原文”之外的全部数据（ADR 0014 第 8 节已接受的取舍）。
        """
        return bool(
            (
                await self.session.execute(
                    text(
                        "SELECT EXISTS (SELECT 1 FROM app.leads "
                        "               WHERE team_id = app.current_team_id()) "
                        "OR EXISTS (SELECT 1 FROM app.messages "
                        "           WHERE team_id = app.current_team_id())"
                    )
                )
            ).scalar_one()
        )

    async def transfer_open_notes(self, admin: Actor, removed_user_id: UUID) -> int:
        """把被移除成员还没分配的随手记转给执行移除的管理员；返回转交条数。

        规则（ADR 0014 第 5 节）：
        - 只转 ``resolution`` 为 NULL、``needs_selection`` 或 ``note`` 的记录；已分配给客户的原文
          留在原会话里，没有人能看到（内容已复制到客户会话）；
        - ``created_by`` 不变，录入人仍显示原作者；
        - 按展会接到管理员随手记会话末尾，按原顺序重新编号 ``sequence``；管理员在该展会还没有
          随手记会话时新建一个。
        - **不锁**被移除成员的随手记会话（架构复核）：那个会话已经没有人能写入，锁它只会和
          它的其他读取者互相等待；被更新的记录行由 UPDATE 自己加行锁。管理员自己的随手记会话
          要 ``FOR UPDATE``，与管理员在另一台设备上的提交串行，避免两边算出同一个 sequence。

        失败语义：实际更新的行数必须等于查出的条数。如果 RLS 静默过滤掉了某些行（例如策略被改坏），
        抛 ``RuntimeError`` 让整个移除事务回滚，宁可移除失败，也不留下转交了一半的随手记。
        """
        rows = (
            await self.session.execute(
                text(
                    """SELECT m.id, c.exhibition_id FROM app.messages m
                       JOIN app.conversations c
                         ON c.team_id = m.team_id AND c.id = m.conversation_id
                       WHERE m.team_id = :team AND m.conversation_kind = 'notes'
                         AND m.notes_holder_id = :removed
                         AND m.resolution IS DISTINCT FROM 'customer'
                       ORDER BY c.exhibition_id, m.sequence"""
                ),
                {"team": admin.team_id, "removed": removed_user_id},
            )
        ).all()
        by_exhibition: dict[UUID, list[UUID]] = {}
        for row in rows:
            by_exhibition.setdefault(row.exhibition_id, []).append(row.id)
        moved = 0
        for exhibition_id, message_ids in by_exhibition.items():
            target_id, next_sequence = await self._admin_notes_tail(admin, exhibition_id)
            for offset, message_id in enumerate(message_ids):
                result = await self.session.execute(
                    text(
                        """UPDATE app.messages
                           SET conversation_id = :target, notes_holder_id = :me, sequence = :seq
                           WHERE team_id = :team AND id = :id"""
                    ),
                    {
                        "target": target_id,
                        "me": admin.user_id,
                        "seq": next_sequence + offset,
                        "team": admin.team_id,
                        "id": message_id,
                    },
                )
                moved += result.rowcount
        if moved != len(rows):
            raise RuntimeError(
                f"note transfer updated {moved} of {len(rows)} rows; rolling back the removal"
            )
        return moved

    async def _admin_notes_tail(self, admin: Actor, exhibition_id: UUID) -> tuple[UUID, int]:
        """取得（必要时新建）管理员在该展会的随手记会话并加锁，返回 (会话 ID, 下一个 sequence)。"""
        await self.session.execute(
            text(
                """INSERT INTO app.conversations
                       (id, team_id, created_by, kind, exhibition_id, notes_holder_id)
                   VALUES (:id, :team, :me, 'notes', :exhibition, :me) ON CONFLICT DO NOTHING"""
            ),
            {
                "id": uuid4(),
                "team": admin.team_id,
                "me": admin.user_id,
                "exhibition": exhibition_id,
            },
        )
        conversation_id = (
            await self.session.execute(
                text(
                    """SELECT id FROM app.conversations
                       WHERE team_id = :team AND exhibition_id = :exhibition AND kind = 'notes'
                         AND notes_holder_id = :me
                       FOR UPDATE"""
                ),
                {"team": admin.team_id, "exhibition": exhibition_id, "me": admin.user_id},
            )
        ).scalar_one()
        last = (
            await self.session.execute(
                text(
                    "SELECT coalesce(max(sequence), 0) FROM app.messages "
                    "WHERE team_id = :team AND conversation_id = :id"
                ),
                {"team": admin.team_id, "id": conversation_id},
            )
        ).scalar_one()
        return conversation_id, last + 1
