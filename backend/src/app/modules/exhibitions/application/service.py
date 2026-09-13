"""工作区用例：应用服务只依赖领域对象和仓储契约。

类似 .NET Application Service；事务在 presentation 的依赖中统一管理，
仓储由装配入口注入，测试可以替换它而无需替换业务规则。
"""

from dataclasses import replace
from datetime import UTC, datetime
from typing import Protocol
from uuid import UUID, uuid4

from app.modules.exhibitions.domain.entities import Exhibition
from app.shared.domain.errors import NotFound


class WorkspaceRepository(Protocol):
    async def list(self, owner_id: UUID, offset: int, limit: int) -> list[Exhibition]: ...
    async def get(self, owner_id: UUID, exhibition_id: UUID) -> Exhibition | None: ...
    async def save(self, exhibition: Exhibition) -> None: ...
    async def profile(self, owner_id: UUID) -> dict: ...
    async def update_profile(self, owner_id: UUID, values: dict) -> dict: ...


class WorkspaceService:
    def __init__(self, repository: WorkspaceRepository, owner_id: UUID):
        self.repository, self.owner_id = repository, owner_id

    async def get(self, exhibition_id: UUID) -> Exhibition:
        exhibition = await self.repository.get(self.owner_id, exhibition_id)
        if exhibition is None:
            raise NotFound()
        return exhibition

    async def list(self, offset: int, limit: int) -> list[Exhibition]:
        return await self.repository.list(self.owner_id, offset, limit)

    async def create(self, values: dict) -> Exhibition:
        now = datetime.now(UTC)
        exhibition = Exhibition(
            id=uuid4(), owner_id=self.owner_id, created_at=now, updated_at=now, **values
        )
        await self.repository.save(exhibition)
        return exhibition

    async def update(self, exhibition_id: UUID, values: dict) -> Exhibition:
        current = await self.get(exhibition_id)
        updated = replace(current, **values, updated_at=datetime.now(UTC))
        await self.repository.save(updated)
        return updated

    async def profile(self) -> dict:
        return await self.repository.profile(self.owner_id)

    async def update_profile(self, values: dict) -> dict:
        # 最近展会必须属于当前用户，不能借 profile 的外键关联别人的工作区。
        if values.get("last_exhibition_id"):
            await self.get(values["last_exhibition_id"])
        return await self.repository.update_profile(self.owner_id, values)
