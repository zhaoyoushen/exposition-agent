"""团队与“我”的用例：自动建团队（Q6）、团队设置（Q5）、成员列表、邀请、角色和移除（EA-03）。

事务由 presentation 层的依赖管理（一个请求一个短事务）；本服务只编排仓储调用和权限检查。

成员关系变更（邀请的生成/撤销/接受、改角色、移除、团队设置）的 Actor 来自
``begin_team_change``（``load_actor_for_team_change``，先锁团队行再锁本人成员行），
绝不先调用 ``load_actor()``——否则同一用户或两个管理员的并发请求会死锁（ADR 0014 第 7 节）。
接受邀请例外：目标团队要从令牌里查出来，所以依赖只设身份，由 ``accept_invite_prepare``
在数据库里按团队 ID 顺序加锁，见 ``accept_invite``。

服务层先检查权限（``require_admin``），数据库函数再检查一次；两层结果一致，
数据库是第二道防线，处理并发变化（例如等锁期间自己被降级）。
"""

from __future__ import annotations

import hashlib
import secrets
from dataclasses import dataclass, replace
from typing import Protocol
from uuid import UUID

from app.modules.identity.domain.actor import (
    Actor,
    ActorStatus,
    TeamMemberName,
    require_admin,
)
from app.shared.domain.errors import Conflict, team_switch_message
from app.shared.domain.receipts import ReceiptKind


class IdentityRepository(Protocol):
    async def load_actor(self) -> tuple[ActorStatus, Actor | None]: ...
    async def ensure_team(self) -> UUID: ...
    async def team(self, team_id: UUID) -> dict: ...
    async def update_team_settings(self, values: dict) -> None: ...
    async def claim(self, client_id: UUID, kind: ReceiptKind) -> bool: ...
    async def active_members(self) -> list[TeamMemberName]: ...
    async def open_invite(self) -> dict | None: ...
    async def create_invite(self, token_sha256: bytes) -> dict: ...
    async def revoke_invite(self) -> bool: ...
    async def accept_invite_prepare(self, token_sha256: bytes) -> dict: ...
    async def accept_invite_commit(self, token_sha256: bytes, no_business_data: bool) -> UUID: ...
    async def set_member_role(self, user_id: UUID, role: str) -> None: ...
    async def remove_member(self, user_id: UUID) -> None: ...


class TeamDataPort(Protocol):
    """成员管理需要的业务表读写，由 leads 模块实现（definer 函数不碰业务表，ADR 0014 第 1 节）。

    .NET 类比：相当于在应用层声明一个 interface，由另一个模块的基础设施层实现、在组合根注入；
    区别是 Python 的 Protocol 按结构匹配，实现类不需要显式声明“实现了”这个接口。
    """

    async def customer_counts(self, team_id: UUID) -> dict[UUID, int]: ...
    async def current_team_has_business_data(self) -> bool: ...
    async def transfer_open_notes(self, admin: Actor, removed_user_id: UUID) -> int: ...


@dataclass(frozen=True)
class InviteCheck:
    """预览和接受共用的锁内结论。

    - ``already_member``：调用者已经是目标团队的有效成员（接受幂等返回 already_member）；
    - ``deletes_current_team``：接受会删除调用者现在的团队（唯一成员、没有业务数据）；
    - ``no_business_data``：传给 ``accept_invite_commit`` 的参数；没有当前团队时也是 true，
      数据库函数只在调用者有当前团队时才看它。
    """

    team_name: str
    already_member: bool = False
    deletes_current_team: bool = False
    no_business_data: bool = True


def token_digest(token: str) -> bytes:
    """邀请令牌只以 SHA-256 存库；明文只在生成时返回给管理员一次（ADR 0014 第 8 节）。"""
    return hashlib.sha256(token.encode()).digest()


class TeamService:
    def __init__(
        self,
        repository: IdentityRepository,
        actor: Actor | None = None,
        team_data: TeamDataPort | None = None,
    ):
        self.repository, self.actor, self.team_data = repository, actor, team_data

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

    async def update_team(self, values: dict, request_id: UUID) -> dict:
        """保存团队设置（公司英文名、公司介绍、产品与常用术语、团队名）。

        提交回执（EA-22，``ReceiptKind.TEAM_UPDATE``，架构师 2026-12-22）：Actor 已由
        ``begin_team_change`` 按固定锁顺序加载，这里第一条业务语句就是占用 ``request_id``：

        - 占用成功：服务层检查管理员，数据库函数 ``update_team_settings`` 内再检查一次；
          被拒（403）时整个事务回滚，回执一起消失，所以成员的保存不会留下回执。
        - 重放（同一 ``request_id`` 已经提交过）：只读团队当前设置返回，不再调用数据库函数，
          ``updated_at`` 不会第二次变化；同一个 ID 用于别的操作时 409。
        - 两个相同请求并发：后到的在回执主键上等先到的事务结束（团队行锁已在 begin_team_change
          里按同一顺序拿到），所以只生效一次，也不死锁。

        为什么重放不检查权限：回执证明这次保存当时已经通过检查并生效，重放只是把结果再告诉
        前端；这期间被降级的管理员拿到的响应里 ``can_edit`` 已是 False。
        """
        actor = self._actor()
        if not await self.repository.claim(request_id, ReceiptKind.TEAM_UPDATE):
            return team_view(await self.repository.team(actor.team_id), actor)
        require_admin(actor)
        if values:
            await self.repository.update_team_settings(values)
        return team_view(await self.repository.team(actor.team_id), actor)

    def _data(self) -> TeamDataPort:
        if self.team_data is None:
            raise RuntimeError("TeamService requires TeamDataPort for member operations")
        return self.team_data

    # ---- 成员列表（任何成员可读，B.5 客户数） ----

    async def members(self) -> dict:
        """有效成员、角色和各自录入的客户数，并按服务端规则给出每行能做的操作（前端不推算）。

        ``can_demote`` 在只剩一位管理员时为 False（“团队至少要有一位管理员”），
        ``can_remove`` 对本人为 False（V1 没有“自己退出团队”）。
        """
        actor = self._actor()
        members = await self.repository.active_members()
        counts = await self._data().customer_counts(actor.team_id)
        admins = sum(1 for member in members if member.role == "admin")
        return {
            "can_manage": actor.is_admin,
            "admin_count": admins,
            "items": [
                {
                    "user_id": member.user_id,
                    "display_name": member.display_name,
                    "role": member.role,
                    "is_me": member.user_id == actor.user_id,
                    "customer_count": counts.get(member.user_id, 0),
                    "can_promote": actor.is_admin and member.role == "member",
                    "can_demote": actor.is_admin and member.role == "admin" and admins > 1,
                    "can_remove": actor.is_admin and member.user_id != actor.user_id,
                }
                for member in members
            ],
        }

    # ---- 邀请链接（只限管理员；Q8） ----

    async def invite_status(self) -> dict:
        """当前是否有可用链接及其有效期；令牌只在生成时出现一次，这里永远不返回。"""
        require_admin(self._actor())
        invite = await self.repository.open_invite()
        return {"active": invite is not None, "expires_at": invite and invite["expires_at"]}

    async def create_invite(self) -> dict:
        """生成新链接（旧链接同一事务内失效），返回令牌明文和有效期；令牌只返回这一次。

        32 字节随机数（``secrets.token_urlsafe``，类似 .NET 的 ``RandomNumberGenerator``），
        前端把它放进链接的 ``#t=`` 片段：浏览器不把片段发给服务器，代理和访问日志都不会记录。
        """
        require_admin(self._actor())
        token = secrets.token_urlsafe(32)
        created = await self.repository.create_invite(token_digest(token))
        return {"token": token, "expires_at": created["expires_at"]}

    async def revoke_invite(self) -> None:
        """作废现有链接；没有有效链接时也成功（幂等）。"""
        require_admin(self._actor())
        await self.repository.revoke_invite()

    # ---- 角色和移除（Q9） ----

    async def set_role(self, user_id: UUID, role: str) -> dict:
        """升级或降级；“至少保留一位管理员”由数据库函数在团队行锁下判断（LAST_ADMIN）。

        管理员给自己降级时，本事务开头加载的 Actor 仍是 admin；不更新的话，响应里的
        can_manage/can_* 会按旧角色计算（架构复核）。所以改的是本人时，用新角色替换 Actor。
        """
        actor = self._actor()
        require_admin(actor)
        await self.repository.set_member_role(user_id, role)
        if user_id == actor.user_id:
            self.actor = replace(actor, role=role)
        return await self.members()

    async def remove_member(self, user_id: UUID) -> dict:
        """移除成员并在同一事务里把他未分配的随手记转给本管理员（ADR 0014 第 5 节）。

        - 移除是软删除，历史客户和记录留在团队里、保留录入人名字（规则 4）；
        - 被移除者下一条语句起就不再是成员；他手机上暂存的内容带的是旧 epoch，之后上传返回
          409 ``MEMBERSHIP_EPOCH_MISMATCH``，不会进入团队；
        - 转交失败（更新行数不对）时抛错，整个事务回滚，成员也不会被移除。
        """
        actor = self._actor()
        require_admin(actor)
        if user_id == actor.user_id:
            raise Conflict("不能移除自己。", "CANNOT_REMOVE_SELF")
        await self.repository.remove_member(user_id)
        moved = await self._data().transfer_open_notes(actor, user_id)
        return {"removed_user_id": user_id, "transferred_notes": moved}

    # ---- 接受邀请（第 8 节，增补 B.2；EA-03b 预览） ----

    async def preview_invite(self, token: str) -> dict:
        """接受前的核对（EA-03b）：和接受走同一个 ``_check_invite``，只是不调用 commit。

        返回恰好三项：``team_name``、``status``（``can_join`` | ``already_member``）、
        ``deletes_current_team``（只有调用者是当前团队唯一成员且团队里没有业务数据时为 true）。
        失败与 /invites/accept 完全相同：无效令牌 404 ``INVITE_INVALID``（不带团队名），
        两种 409 带 ``details.team_name``。

        副作用：只在本事务里短暂持有当前团队、目标团队和本人成员行的锁，事务结束（请求结束）
        即释放；不写任何数据。为什么不另写一个不加锁的只读函数：加锁后读到的才是和接受时同一
        口径的结论（等锁期间链接被作废也会得到 404），V1 接受这点短暂的锁等待（架构师约束 5）。
        预览的结论只是提示：真正接受时 ``accept_invite`` 仍在锁内重判全部条件。
        """
        check = await self._check_invite(token_digest(token))
        return {
            "team_name": check.team_name,
            "status": "already_member" if check.already_member else "can_join",
            "deletes_current_team": check.deletes_current_team,
        }

    async def accept_invite(self, token: str) -> dict:
        """接受邀请：``_check_invite``（prepare 加锁 → 判断状态 → 锁内查业务数据）→ commit，
        全部在一个事务里。和预览共用同一个检查方法，保证两边结论一致（架构师约束 1）。

        两个独立维度：调用者当前的团队（none/same/sole_member/not_switchable）和他在目标团队的
        成员行（none/removed）。返回值和两种 409 都带目标团队名 ``team_name``（只给已登录、
        持有有效链接的人）；令牌无效时统一 404 ``INVITE_INVALID``，不带团队名。
        """
        digest = token_digest(token)
        check = await self._check_invite(digest)
        if check.already_member:
            return {"team_name": check.team_name, "status": "already_member"}
        await self.repository.accept_invite_commit(digest, check.no_business_data)
        return {"team_name": check.team_name, "status": "joined"}

    async def _check_invite(self, digest: bytes) -> InviteCheck:
        """预览和接受共用：prepare（校验令牌并加锁）→ 判断当前团队状态 → 锁内查业务数据。

        “当前团队有没有业务数据”必须在 prepare 拿到全部锁之后检查：同一用户在另一台设备上的
        上传持有成员行的共享锁，prepare 会等它提交；先查后锁会让判断过时，
        把有数据的团队当成空团队删掉。被拒绝时直接抛 409（带目标团队名）。
        """
        state = await self.repository.accept_invite_prepare(digest)
        name = state["team_name"]
        current = state["current_state"]
        if current == "same":
            return InviteCheck(name, already_member=True)
        if current == "not_switchable":
            raise self._switch_blocked(state["current_reason"] or "HAS_OTHER_MEMBERS", name)
        if current == "sole_member":
            if await self._data().current_team_has_business_data():
                raise self._switch_blocked("HAS_CUSTOMER_DATA", name)
            return InviteCheck(name, deletes_current_team=True)
        # none：没有有效团队（新用户还没读过 /me，或已被原团队移除），接受时不删除任何团队。
        return InviteCheck(name)

    @staticmethod
    def _switch_blocked(reason: str, team_name: str) -> Conflict:
        return Conflict(
            team_switch_message(reason, team_name),
            reason,
            {"team_name": team_name},
        )


def team_view(team: dict, actor: Actor) -> dict:
    """团队设置响应：成员只读，can_edit 由服务端按 Q5 计算，前端不再自行推导权限。"""
    return {**team, "can_edit": actor.is_admin}
