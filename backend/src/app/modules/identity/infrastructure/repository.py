"""身份与团队的数据库适配器：设置 RLS 身份、调用 SECURITY DEFINER 函数、读身份表。

所有写入都经 ``app.*`` 中的 definer 函数（ADR 0014 第 1 节），本模块只调用函数和读视图，
不直接 INSERT/UPDATE 身份表——``app_runtime`` 对身份表只有 SELECT 权限。

副作用：``begin_actor`` 在当前事务里执行 ``set_config('app.user_id', ..., true)``（事务结束即清除，
不会随连接池泄漏到下一个账号）并对成员行加 ``FOR SHARE`` 锁，直到事务结束。
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.identity.domain.actor import Actor, ActorStatus, TeamMemberName, actor_status_error
from app.shared.domain.receipts import ReceiptKind
from app.shared.infrastructure.receipts import claim_receipt

TEAM_FIELDS = ("name", "company_name", "company_background", "product_glossary")


async def set_identity(session: AsyncSession, user_id: UUID) -> None:
    """设置事务级 RLS 身份；第三个参数 true 等价于 SET LOCAL。"""
    await session.execute(text("SELECT set_config('app.user_id', :id, true)"), {"id": str(user_id)})


def _to_actor(row) -> tuple[ActorStatus, Actor | None]:
    if row["status"] != "active":
        return row["status"], None
    return "active", Actor(
        user_id=row["user_id"],
        team_id=row["team_id"],
        role=row["role"],
        membership_epoch=row["membership_epoch"],
        display_name=row["display_name"],
    )


async def load_actor(session: AsyncSession) -> tuple[ActorStatus, Actor | None]:
    """调用 ``app.load_actor()``：返回 (状态, Actor)。状态不是 active 时 Actor 为 None。"""
    return _to_actor(
        (await session.execute(text("SELECT * FROM app.load_actor()"))).mappings().one()
    )


async def begin_team_change(session: AsyncSession, user_id: UUID) -> Actor:
    """成员关系变更事务（团队设置、邀请、改角色、移除）的开头。

    与 ``begin_actor`` 的区别：不调用 ``load_actor()``，而是直接调用
    ``app.load_actor_for_team_change(NULL)``，按“团队行 FOR NO KEY UPDATE → 本人成员行
    FOR UPDATE”的固定顺序加锁（ADR 0014 第 7 节）。如果先用 load_actor 对成员行加 FOR SHARE，
    同一个人的两个并发保存会各自持有共享锁、再去升级为排他锁，形成死锁（40P01）。
    """
    await set_identity(session, user_id)
    row = (
        (await session.execute(text("SELECT * FROM app.load_actor_for_team_change(NULL)")))
        .mappings()
        .one()
    )
    status, actor = _to_actor(row)
    if actor is None:
        raise actor_status_error(status)
    return actor


async def begin_actor(session: AsyncSession, user_id: UUID) -> Actor:
    """普通业务事务的开头：设置身份并加载有效成员；被移除或无团队时抛 403。"""
    await set_identity(session, user_id)
    status, actor = await load_actor(session)
    if actor is None:
        raise actor_status_error(status)
    return actor


class SqlIdentityRepository:
    """团队设置、个人资料和成员名单的读写；调用方负责事务边界。"""

    def __init__(self, session: AsyncSession, user_id: UUID | None = None):
        # user_id 只用于提交回执（回执按个人隔离）；不需要回执的依赖可以不传。
        self.session, self.user_id = session, user_id

    async def claim(self, client_id: UUID, kind: ReceiptKind) -> bool:
        """占用本人的提交回执（同一事务）；True = 第一次提交，False = 重放。见 shared/receipts。"""
        if self.user_id is None:
            raise RuntimeError("SqlIdentityRepository needs user_id to claim a receipt")
        return await claim_receipt(self.session, self.user_id, client_id, kind)

    async def load_actor(self) -> tuple[ActorStatus, Actor | None]:
        return await load_actor(self.session)

    async def ensure_team(self) -> UUID:
        return (await self.session.execute(text("SELECT app.ensure_team()"))).scalar_one()

    async def team(self, team_id: UUID) -> dict:
        row = (
            (
                await self.session.execute(
                    text(
                        "SELECT id, name, company_name, company_background, product_glossary, "
                        "updated_at FROM app.teams WHERE id = :id"
                    ),
                    {"id": team_id},
                )
            )
            .mappings()
            .one()
        )
        return dict(row)

    async def update_team_settings(self, values: dict) -> None:
        """只传入出现的字段；缺失的参数以 NULL 传给函数，表示“不变”。"""
        await self.session.execute(
            text("SELECT app.update_team_settings(:name, :company_name, :background, :glossary)"),
            {
                "name": values.get("name"),
                "company_name": values.get("company_name"),
                "background": values.get("company_background"),
                "glossary": values.get("product_glossary"),
            },
        )

    async def profile(self, user_id: UUID) -> dict:
        rows = (
            (
                await self.session.execute(
                    text(
                        "SELECT name, sender_name, email_signature FROM app.profiles "
                        "WHERE user_id = :id"
                    ),
                    {"id": user_id},
                )
            )
            .mappings()
            .all()
        )
        return dict(rows[0]) if rows else {"name": "", "sender_name": "", "email_signature": ""}

    async def upsert_profile(self, name: str | None, email_signature: str | None) -> None:
        await self.session.execute(
            text("SELECT app.upsert_my_profile(:name, :signature)"),
            {"name": name, "signature": email_signature},
        )

    async def set_sender_name(self, sender_name: str) -> None:
        """本人的邮件落款英文名（EA-10，tb0011）；空字符串表示清空。"""
        await self.session.execute(
            text("SELECT app.set_my_sender_name(:sender_name)"), {"sender_name": sender_name}
        )

    async def member_names(self) -> list[TeamMemberName]:
        rows = (await self.session.execute(text("SELECT * FROM app.team_member_names()"))).all()
        return [TeamMemberName(*row) for row in rows]

    # ---- EA-03：成员、邀请、角色、移除（经 definer 函数；调用方已用 begin_team_change 加锁） ----

    async def active_members(self) -> list[TeamMemberName]:
        """当前团队的有效成员（不含已移除的），按加入顺序；读 ``team_member_names()``。"""
        return [member for member in await self.member_names() if member.removed_at is None]

    async def open_invite(self) -> dict | None:
        """当前团队仍可用的邀请链接（未撤销、未过期）的有效期；只返回时间，不返回令牌哈希。

        ``team_invites`` 的 SELECT 策略只对管理员放行，成员调用时读到 0 行。
        """
        rows = (
            (
                await self.session.execute(
                    text(
                        "SELECT created_at, expires_at FROM app.team_invites "
                        "WHERE team_id = app.current_team_id() AND revoked_at IS NULL "
                        "AND expires_at > now()"
                    )
                )
            )
            .mappings()
            .all()
        )
        return dict(rows[0]) if rows else None

    async def create_invite(self, token_sha256: bytes) -> dict:
        """生成新链接；函数在同一事务里先撤销本团队现有链接（每团队只有一条有效链接）。"""
        row = (
            (
                await self.session.execute(
                    text("SELECT * FROM app.create_invite(:digest)"), {"digest": token_sha256}
                )
            )
            .mappings()
            .one()
        )
        return dict(row)

    async def revoke_invite(self) -> bool:
        """撤销本团队现有链接；没有有效链接时返回 False（幂等，不报错）。"""
        return bool((await self.session.execute(text("SELECT app.revoke_invite()"))).scalar_one())

    async def accept_invite_prepare(self, token_sha256: bytes) -> dict:
        """校验令牌并按“团队行 → 本人成员行”加锁；返回 team_name 和两个维度（第 8 节）。

        失败语义：令牌无效（含等锁期间被撤销）→ EA404 → ``NotFound("INVITE_INVALID")``；
        没有身份 → EA403。由 presentation 层的 ``transaction`` 统一翻译。
        """
        row = (
            (
                await self.session.execute(
                    text("SELECT * FROM app.accept_invite_prepare(:digest)"),
                    {"digest": token_sha256},
                )
            )
            .mappings()
            .one()
        )
        return dict(row)

    async def accept_invite_commit(self, token_sha256: bytes, no_business_data: bool) -> UUID:
        """删除可丢弃的空团队（如有）并加入或重新激活目标团队的成员行。"""
        return (
            await self.session.execute(
                text("SELECT app.accept_invite_commit(:digest, :empty)"),
                {"digest": token_sha256, "empty": no_business_data},
            )
        ).scalar_one()

    async def set_member_role(self, user_id: UUID, role: str) -> None:
        await self.session.execute(
            text("SELECT app.set_member_role(:user_id, :role)"), {"user_id": user_id, "role": role}
        )

    async def remove_member(self, user_id: UUID) -> None:
        """软删除成员行并累加 removal_count；随手记转交由服务层随后在同一事务里完成。"""
        await self.session.execute(text("SELECT app.remove_member(:user_id)"), {"user_id": user_id})
