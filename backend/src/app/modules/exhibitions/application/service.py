"""工作区用例：展会与个人设置。应用服务只依赖领域对象和仓储契约。

类似 .NET Application Service；事务在 presentation 的依赖中统一管理，
仓储由装配入口注入，测试可以替换它而无需替换业务规则。

权限（ADR 0014 Q4）：任何成员都能创建展会；只有创建人或管理员能修改；V1 不删除展会。
读取展会不加行锁——被锁的行必须满足 UPDATE 策略，成员锁同事的展会会被 RLS 过滤成 404；
只有“修改展会”用例使用 ``get_for_update``。
"""

from dataclasses import asdict, replace
from datetime import UTC, datetime
from typing import Protocol
from uuid import UUID

from app.modules.exhibitions.domain.entities import Exhibition
from app.modules.identity.domain.actor import (
    Actor,
    require_admin,
    require_creator_or_admin,
    require_epoch,
)
from app.shared.domain.errors import Conflict, NotFound
from app.shared.domain.receipts import ReceiptKind

# 新展会的 id 已被占用（自己团队或别的团队）：统一文案，不说明是谁的，不泄露别的团队的展会是否存在。
ID_TAKEN_MESSAGE = "这个提交标识已用于另一个操作，原操作保持不变。请重新操作。"


class WorkspaceRepository(Protocol):
    async def list(self, offset: int, limit: int) -> list[Exhibition]: ...
    async def get(self, exhibition_id: UUID) -> Exhibition | None: ...
    async def get_for_update(self, exhibition_id: UUID) -> Exhibition | None: ...
    async def claim(self, client_id: UUID, kind: ReceiptKind) -> bool: ...
    async def insert(self, exhibition: Exhibition) -> bool: ...
    async def update(self, exhibition: Exhibition) -> None: ...
    async def last_exhibition_id(self) -> UUID | None: ...
    async def save_last_exhibition(self, exhibition_id: UUID | None) -> None: ...


class ProfileRepository(Protocol):
    """个人资料和团队设置走身份模块的 definer 函数（身份表对 app_runtime 只读）。"""

    async def profile(self, user_id: UUID) -> dict: ...
    async def upsert_profile(self, name: str | None, email_signature: str | None) -> None: ...
    async def set_sender_name(self, sender_name: str) -> None: ...
    async def team(self, team_id: UUID) -> dict: ...
    async def update_team_settings(self, values: dict) -> None: ...


# 兼容字段：前端设置表单（EA-16/EA-20 才迁到 /team）仍通过 /profile 读写公司背景和术语。
# 数据实际存放在 teams 上，修改按 Q5 只限管理员。
TEAM_COMPAT_FIELDS = ("company_background", "product_glossary")


class WorkspaceService:
    def __init__(self, repository: WorkspaceRepository, profiles: ProfileRepository, actor: Actor):
        self.repository, self.profiles, self.actor = repository, profiles, actor

    def view(self, exhibition: Exhibition) -> dict:
        """展会响应附带 can_edit：前端不自行推导权限（架构师接口规则）。"""
        return {**asdict(exhibition), "can_edit": self.actor.can_act_for(exhibition.created_by)}

    async def get(self, exhibition_id: UUID) -> Exhibition:
        exhibition = await self.repository.get(exhibition_id)
        if exhibition is None:
            raise NotFound()
        return exhibition

    async def list(self, offset: int, limit: int) -> list[Exhibition]:
        return await self.repository.list(offset, limit)

    async def create(
        self, exhibition_id: UUID, values: dict, epoch: UUID | None = None
    ) -> Exhibition:
        """新建展会；``exhibition_id`` 由前端生成，同时作为提交回执的 ID（EA-22）。

        第一条业务语句占用回执：重放（同一个 id 已成功提交过）时直接返回展会的当前状态，
        不再插入、也不再检查 epoch；展会已不可见（例如本人换了团队）时 404。
        """
        if not await self.repository.claim(exhibition_id, ReceiptKind.EXHIBITION):
            return await self.get(exhibition_id)
        require_epoch(self.actor, epoch)
        now = datetime.now(UTC)
        exhibition = Exhibition(
            id=exhibition_id,
            team_id=self.actor.team_id,
            created_by=self.actor.user_id,
            created_at=now,
            updated_at=now,
            **values,
        )
        if not await self.repository.insert(exhibition):
            # 抛异常让整个事务回滚，刚占用的回执一起消失。
            raise Conflict(ID_TAKEN_MESSAGE)
        return exhibition

    async def update(self, exhibition_id: UUID, values: dict, request_id: UUID) -> Exhibition:
        """修改展会：创建人或管理员。

        ``request_id`` 是提交回执的 ID（EA-22）：重放时只读当前状态，不再修改；展会不可见 → 404。
        """
        if not await self.repository.claim(request_id, ReceiptKind.EXHIBITION_UPDATE):
            return await self.get(exhibition_id)
        current = await self.get(exhibition_id)
        require_creator_or_admin(self.actor, current.created_by)
        current = await self.repository.get_for_update(exhibition_id)
        if current is None:
            raise NotFound()
        updated = replace(current, **values, updated_at=datetime.now(UTC))
        await self.repository.update(updated)
        return updated

    async def profile(self) -> dict:
        personal = await self.profiles.profile(self.actor.user_id)
        team = await self.profiles.team(self.actor.team_id)
        return {
            **personal,
            **{key: team[key] for key in TEAM_COMPAT_FIELDS},
            "last_exhibition_id": await self.repository.last_exhibition_id(),
            "can_edit_team_settings": self.actor.is_admin,
        }

    async def update_profile(self, values: dict) -> dict:
        if "last_exhibition_id" in values:
            # 最近展会必须对当前成员可见，不能借偏好表的外键关联别的团队的展会。
            if values["last_exhibition_id"] is not None:
                await self.get(values["last_exhibition_id"])
            await self.repository.save_last_exhibition(values["last_exhibition_id"])
        if "name" in values or "email_signature" in values:
            await self.profiles.upsert_profile(values.get("name"), values.get("email_signature"))
        if "sender_name" in values:
            await self.profiles.set_sender_name(values["sender_name"])
        team_values = {key: values[key] for key in TEAM_COMPAT_FIELDS if key in values}
        if team_values:
            require_admin(self.actor)
            await self.profiles.update_team_settings(team_values)
        return await self.profile()
