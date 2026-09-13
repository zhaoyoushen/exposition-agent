"""SQLAlchemy 仓储与数据库映射；每个查询显式带 owner_id，RLS 再次隔离。

M1 的 profile 只保存工作区设置，因此与展会复用同一仓储和事务。
"""

from dataclasses import asdict
from datetime import date, datetime
from uuid import UUID

from sqlalchemy import Date, DateTime, String, Text, Uuid, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from app.modules.exhibitions.domain.entities import Exhibition


class Base(DeclarativeBase):
    pass


class ExhibitionRow(Base):
    __tablename__ = "exhibitions"
    __table_args__ = {"schema": "app"}
    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    owner_id: Mapped[UUID] = mapped_column(Uuid)
    name: Mapped[str] = mapped_column(String(120))
    timezone: Mapped[str] = mapped_column(String(100))
    start_date: Mapped[date | None] = mapped_column(Date)
    end_date: Mapped[date | None] = mapped_column(Date)
    default_owner_name: Mapped[str | None] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ProfileRow(Base):
    __tablename__ = "profiles"
    __table_args__ = {"schema": "app"}
    owner_id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    company_background: Mapped[str] = mapped_column(Text, default="")
    product_glossary: Mapped[str] = mapped_column(Text, default="")
    last_exhibition_id: Mapped[UUID | None] = mapped_column(Uuid)


def to_entity(row: ExhibitionRow) -> Exhibition:
    return Exhibition(**{key: getattr(row, key) for key in Exhibition.__dataclass_fields__})


class SqlWorkspaceRepository:
    def __init__(self, session: AsyncSession):
        self.session = session

    async def list(self, owner_id: UUID, offset: int, limit: int) -> list[Exhibition]:
        rows = await self.session.scalars(
            select(ExhibitionRow)
            .where(ExhibitionRow.owner_id == owner_id)
            .order_by(ExhibitionRow.updated_at.desc(), ExhibitionRow.id)
            .offset(offset)
            .limit(limit)
        )
        return [to_entity(row) for row in rows]

    async def get(self, owner_id: UUID, exhibition_id: UUID) -> Exhibition | None:
        row = await self.session.scalar(
            select(ExhibitionRow)
            .where(ExhibitionRow.id == exhibition_id, ExhibitionRow.owner_id == owner_id)
            .with_for_update()
        )
        return to_entity(row) if row else None

    async def save(self, exhibition: Exhibition) -> None:
        values = asdict(exhibition)
        statement = insert(ExhibitionRow).values(**values)
        await self.session.execute(
            statement.on_conflict_do_update(
                index_elements=[ExhibitionRow.id],
                set_={
                    key: value
                    for key, value in values.items()
                    if key not in ("id", "owner_id", "created_at")
                },
                where=ExhibitionRow.owner_id == exhibition.owner_id,
            )
        )

    async def profile(self, owner_id: UUID) -> dict:
        row = await self.session.get(ProfileRow, owner_id)
        if not row:
            return {"company_background": "", "product_glossary": "", "last_exhibition_id": None}
        return {
            key: getattr(row, key)
            for key in ("company_background", "product_glossary", "last_exhibition_id")
        }

    async def update_profile(self, owner_id: UUID, values: dict) -> dict:
        statement = insert(ProfileRow).values(owner_id=owner_id, **values)
        if values:
            await self.session.execute(
                statement.on_conflict_do_update(index_elements=[ProfileRow.owner_id], set_=values)
            )
        else:
            await self.session.execute(statement.on_conflict_do_nothing())
        self.session.expire_all()
        return await self.profile(owner_id)
