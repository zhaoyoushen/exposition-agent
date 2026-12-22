"""SQLAlchemy 仓储与数据库映射；每个查询显式带 team_id，RLS 再次隔离。

显式 ``team_id = :team`` 不是为了安全（RLS 已经保证），而是让查询能走以 team_id 开头的索引。
插入和更新分开写：UPDATE 只授权了可修改的列（ADR 0014 第 4 节矩阵），
``ON CONFLICT DO UPDATE`` 一类的 upsert 容易把 team_id/created_by 也写进 SET 而触发权限错误。
"""

from dataclasses import asdict
from datetime import date, datetime
from uuid import UUID

from sqlalchemy import Date, DateTime, String, Uuid, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from app.modules.exhibitions.domain.entities import Exhibition
from app.modules.identity.domain.actor import Actor

UPDATABLE = ("name", "timezone", "start_date", "end_date", "default_owner_name", "updated_at")


class Base(DeclarativeBase):
    pass


class ExhibitionRow(Base):
    __tablename__ = "exhibitions"
    __table_args__ = {"schema": "app"}
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    team_id: Mapped[UUID] = mapped_column(Uuid)
    created_by: Mapped[UUID] = mapped_column(Uuid)
    name: Mapped[str] = mapped_column(String(120))
    timezone: Mapped[str] = mapped_column(String(100))
    start_date: Mapped[date | None] = mapped_column(Date)
    end_date: Mapped[date | None] = mapped_column(Date)
    default_owner_name: Mapped[str | None] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


def to_entity(row: ExhibitionRow) -> Exhibition:
    return Exhibition(**{key: getattr(row, key) for key in Exhibition.__dataclass_fields__})


class SqlWorkspaceRepository:
    def __init__(self, session: AsyncSession, actor: Actor):
        self.session, self.actor = session, actor

    async def list(self, offset: int, limit: int) -> list[Exhibition]:
        rows = await self.session.scalars(
            select(ExhibitionRow)
            .where(ExhibitionRow.team_id == self.actor.team_id)
            .order_by(ExhibitionRow.updated_at.desc(), ExhibitionRow.id)
            .offset(offset)
            .limit(limit)
        )
        return [to_entity(row) for row in rows]

    def _by_id(self, exhibition_id: UUID):
        return select(ExhibitionRow).where(
            ExhibitionRow.id == exhibition_id, ExhibitionRow.team_id == self.actor.team_id
        )

    async def get(self, exhibition_id: UUID) -> Exhibition | None:
        """只读、不加锁：任何成员都能打开同事创建的展会（ADR 0014 复核第 2 点）。"""
        row = await self.session.scalar(self._by_id(exhibition_id))
        return to_entity(row) if row else None

    async def get_for_update(self, exhibition_id: UUID) -> Exhibition | None:
        """修改展会前加行锁；非创建人且非管理员时，行被 UPDATE 策略过滤，返回 None。"""
        row = await self.session.scalar(
            self._by_id(exhibition_id).with_for_update().execution_options(populate_existing=True)
        )
        return to_entity(row) if row else None

    async def insert(self, exhibition: Exhibition) -> None:
        self.session.add(ExhibitionRow(**asdict(exhibition)))
        await self.session.flush()

    async def update(self, exhibition: Exhibition) -> None:
        values = {key: getattr(exhibition, key) for key in UPDATABLE}
        await self.session.execute(
            update(ExhibitionRow)
            .where(ExhibitionRow.id == exhibition.id, ExhibitionRow.team_id == exhibition.team_id)
            .values(**values)
            .execution_options(synchronize_session=False)
        )

    async def last_exhibition_id(self) -> UUID | None:
        return (
            await self.session.execute(
                text(
                    "SELECT last_exhibition_id FROM app.member_preferences "
                    "WHERE team_id = :team AND user_id = :me"
                ),
                {"team": self.actor.team_id, "me": self.actor.user_id},
            )
        ).scalar_one_or_none()

    async def save_last_exhibition(self, exhibition_id: UUID | None) -> None:
        await self.session.execute(
            text(
                """INSERT INTO app.member_preferences(team_id, user_id, last_exhibition_id)
                   VALUES (:team, :me, :exhibition)
                   ON CONFLICT (team_id, user_id) DO UPDATE
                   SET last_exhibition_id = :exhibition, updated_at = now()"""
            ),
            {"team": self.actor.team_id, "me": self.actor.user_id, "exhibition": exhibition_id},
        )
