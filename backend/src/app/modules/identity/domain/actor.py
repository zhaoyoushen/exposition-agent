"""当前操作者（Actor）与团队权限规则；纯领域代码，不依赖 FastAPI 或 SQLAlchemy。

ADR 0014 第 6 节：权限判断集中在两个函数 ``require_creator_or_admin`` 和 ``require_admin``，
服务层在发出写语句前调用；数据库的 RLS 策略和触发器再兜底一次。

.NET 类比：``Actor`` 类似 ASP.NET Core 里经过授权中间件后的 ``ClaimsPrincipal``，
但它不是来自 JWT 声明，而是每个短事务开头由数据库函数 ``app.load_actor()`` 查出并加锁，
所以成员被移除后，下一条语句就失效，不用等令牌过期。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Literal
from uuid import UUID

from app.shared.domain.errors import Conflict, Forbidden

Role = Literal["admin", "member"]
ActorStatus = Literal["active", "removed", "none"]


@dataclass(frozen=True)
class Actor:
    """本事务内已确认的有效团队成员。

    ``membership_epoch`` 区分同一个人的每一段成员身份；被移除后重新加入会换新值。
    """

    user_id: UUID
    team_id: UUID
    role: Role
    membership_epoch: UUID
    display_name: str

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"

    def can_act_for(self, owner_user_id: UUID | None) -> bool:
        """“本人或管理员”规则的布尔版，用于给响应计算 can_* 权限标记。"""
        return self.is_admin or (owner_user_id is not None and owner_user_id == self.user_id)


def require_admin(actor: Actor) -> None:
    """团队设置、邀请、改角色、移除只限管理员（Q5、Q8、Q9）。"""
    if not actor.is_admin:
        raise Forbidden("FORBIDDEN_NOT_ADMIN", "只有团队管理员可以执行此操作。")


def require_creator_or_admin(actor: Actor, owner_user_id: UUID | None) -> None:
    """删除记录/客户、编辑或确认草稿、修改展会：本人（录入人/创建人/确认人）或管理员（Q1、Q2、Q4）。

    ``owner_user_id`` 为 None（例如没有确认人的异常数据）时只有管理员能通过，宁严勿宽。
    """
    if not actor.can_act_for(owner_user_id):
        raise Forbidden("FORBIDDEN_NOT_CREATOR", "只有录入人或团队管理员可以执行此操作。")


def require_epoch(actor: Actor, epoch: UUID | None) -> None:
    """创建内容的写接口必须带上暂存时的 epoch，与本事务加锁后读到的 epoch 比较（第 7 节）。

    epoch 不是安全边界（安全边界是 RLS 加 load_actor），它让诚实的客户端不把
    “被移除之前暂存的内容”同步进团队，也覆盖“从 A 被移除又加入 B”的情况。
    ``None`` 只允许服务内部调用（例如分配随手记时顺带新建客户），HTTP 层总是要求提供。
    """
    if epoch is not None and epoch != actor.membership_epoch:
        raise Conflict(
            "这条内容是在你加入当前团队之前暂存的，不能再上传到团队。",
            "MEMBERSHIP_EPOCH_MISMATCH",
        )


def actor_status_error(status: ActorStatus) -> Forbidden:
    """把 load_actor 的非 active 结果映射为 403（除 /me 外的所有业务接口使用）。"""
    if status == "removed":
        return Forbidden("TEAM_MEMBERSHIP_REVOKED", "你已被移出团队，不能再访问团队数据。")
    return Forbidden("TEAM_REQUIRED", "请先加入或创建团队。")


@dataclass(frozen=True)
class TeamMemberName:
    """录入人显示名（Q12）：当前名字，已移除成员也保留。"""

    user_id: UUID
    display_name: str
    role: Role
    removed_at: datetime | None
