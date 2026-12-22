"""团队与“我”的用例：自动建团队（Q6）、读取/修改团队设置（Q5）。

事务由 presentation 层的依赖管理（一个请求一个短事务）；本服务只编排仓储调用和权限检查。
邀请、改角色、移除成员属于 EA-03，数据库函数已在基线中，HTTP 用例尚未实现。
"""

from __future__ import annotations

from typing import Protocol
from uuid import UUID

from app.modules.identity.domain.actor import Actor, ActorStatus, require_admin


class IdentityRepository(Protocol):
    async def load_actor(self) -> tuple[ActorStatus, Actor | None]: ...
    async def ensure_team(self) -> UUID: ...
    async def team(self, team_id: UUID) -> dict: ...
    async def update_team_settings(self, values: dict) -> None: ...


class TeamService:
    def __init__(self, repository: IdentityRepository, actor: Actor | None = None):
        self.repository, self.actor = repository, actor

    async def me(self) -> dict:
        """返回本人、团队、角色和 epoch；没有有效团队（新用户或已被移除）时先建个人团队。

        被移除的用户也走这条路径：他得到新的个人团队和新 epoch，旧团队暂存的内容
        带的是旧 epoch，会被 ``require_epoch`` 拒绝，不会进入任何团队。
        """
        _, actor = await self.repository.load_actor()
        if actor is None:
            await self.repository.ensure_team()
            _, actor = await self.repository.load_actor()
        assert actor is not None  # ensure_team 在同一事务内刚建好有效成员行
        team = await self.repository.team(actor.team_id)
        return {
            "user_id": actor.user_id,
            "display_name": actor.display_name,
            "role": actor.role,
            "membership_epoch": actor.membership_epoch,
            "team": team_view(team, actor),
        }

    def _actor(self) -> Actor:
        if self.actor is None:
            raise RuntimeError("TeamService requires a loaded Actor for team operations")
        return self.actor

    async def team(self) -> dict:
        actor = self._actor()
        return team_view(await self.repository.team(actor.team_id), actor)

    async def update_team(self, values: dict) -> dict:
        """服务层先检查管理员，数据库函数 update_team_settings 内再检查一次。"""
        actor = self._actor()
        require_admin(actor)
        if values:
            await self.repository.update_team_settings(values)
        return team_view(await self.repository.team(actor.team_id), actor)


def team_view(team: dict, actor: Actor) -> dict:
    """团队设置响应：成员只读，can_edit 由服务端按 Q5 计算，前端不再自行推导权限。"""
    return {**team, "can_edit": actor.is_admin}
