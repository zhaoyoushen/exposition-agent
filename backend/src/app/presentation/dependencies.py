"""请求级装配：先验证身份，再在短事务中设置 RLS 上下文并加载 Actor。

Depends 类似依赖注入，但它在这里管理的是请求依赖图。
yield 前创建事务，成功退出时 commit，异常时 rollback；SET LOCAL 的用户身份
随事务结束清除，不会随连接池复用泄漏到下一个账号。

数据库抛出的权限/状态错误（自定义 SQLSTATE、RLS 拒绝）在这里统一翻译成领域异常，
再由 presentation/errors.py 变成 403/404/409，避免变成 500。
"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.exhibitions.application.service import WorkspaceService
from app.modules.exhibitions.infrastructure.repository import SqlWorkspaceRepository
from app.modules.identity.application.ports import (
    AuthenticationUnavailable,
    InvalidToken,
    Principal,
)
from app.modules.identity.application.service import TeamService
from app.modules.identity.infrastructure.repository import (
    SqlIdentityRepository,
    begin_actor,
    begin_team_change,
    set_identity,
)
from app.modules.leads.infrastructure.team_data import SqlTeamData
from app.shared.infrastructure.db_errors import translate_db_error

bearer = HTTPBearer(auto_error=False)


async def current_user(
    request: Request,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
) -> Principal:
    if credentials is None:
        raise HTTPException(401)
    try:
        return await request.app.state.verifier.verify(credentials.credentials)
    except InvalidToken as exc:
        raise HTTPException(401) from exc
    except AuthenticationUnavailable as exc:
        raise HTTPException(503) from exc


@asynccontextmanager
async def transaction(request: Request) -> AsyncIterator[AsyncSession]:
    """一个请求一个短事务；数据库权限错误翻译为领域异常（见 db_errors）。"""
    factory = request.app.state.session_factory
    if factory is None:
        raise HTTPException(503)
    try:
        async with factory() as session, session.begin():
            yield session
    except DBAPIError as exc:
        translated = translate_db_error(exc)
        if translated is None:
            raise
        raise translated from None


async def workspace_service(
    request: Request, principal: Annotated[Principal, Depends(current_user)]
) -> AsyncIterator[WorkspaceService]:
    async with transaction(request) as session:
        actor = await begin_actor(session, principal.user_id)
        yield WorkspaceService(
            SqlWorkspaceRepository(session, actor), SqlIdentityRepository(session), actor
        )


async def me_service(
    request: Request, principal: Annotated[Principal, Depends(current_user)]
) -> AsyncIterator[TeamService]:
    """/me 专用：不要求已有团队（load_actor 为 none/removed 时由用例自动建团队）。"""
    async with transaction(request) as session:
        await set_identity(session, principal.user_id)
        yield TeamService(SqlIdentityRepository(session))


async def team_service(
    request: Request, principal: Annotated[Principal, Depends(current_user)]
) -> AsyncIterator[TeamService]:
    async with transaction(request) as session:
        actor = await begin_actor(session, principal.user_id)
        yield TeamService(SqlIdentityRepository(session), actor, SqlTeamData(session))


async def team_change_service(
    request: Request, principal: Annotated[Principal, Depends(current_user)]
) -> AsyncIterator[TeamService]:
    """团队设置等成员关系变更：只设身份，Actor 取自 load_actor_for_team_change（固定锁顺序）。

    不能复用 team_service：它先调用 load_actor() 对本人成员行加 FOR SHARE，
    之后 definer 函数再锁团队行、升级成员行，同一用户两个并发请求会死锁。
    EA-03 的生成/撤销邀请、改角色、移除接口都用这个依赖。
    """
    async with transaction(request) as session:
        actor = await begin_team_change(session, principal.user_id)
        yield TeamService(
            SqlIdentityRepository(session, principal.user_id), actor, SqlTeamData(session)
        )


async def invite_accept_service(
    request: Request, principal: Annotated[Principal, Depends(current_user)]
) -> AsyncIterator[TeamService]:
    """接受邀请和接受前的核对（/invites/preview）：只设身份，不加载 Actor，不调用 load_actor()。

    为什么不用 team_change_service：要锁的目标团队只能从令牌查出来。``accept_invite_prepare``
    在数据库里先查身份、再查令牌，然后用 ``load_actor_for_team_change(目标团队)`` 把
    “当前团队 + 目标团队”按 id 顺序一起锁住，再锁本人成员行。如果这里先锁当前团队、
    函数里再锁目标团队，两个方向相反的接受请求就可能互相等待（死锁）。
    调用者可能还没有团队（新用户）或已被移除，这两种情况也必须能接受邀请。
    """
    async with transaction(request) as session:
        await set_identity(session, principal.user_id)
        yield TeamService(SqlIdentityRepository(session), team_data=SqlTeamData(session))


async def profile_update_service(
    request: Request, principal: Annotated[Principal, Depends(current_user)]
) -> AsyncIterator["ProfileUpdate"]:
    """PATCH /profile：请求体里有团队字段时走成员关系变更的加锁顺序，否则走普通 load_actor。"""
    async with transaction(request) as session:
        await set_identity(session, principal.user_id)
        yield ProfileUpdate(session, principal)


class ProfileUpdate:
    """按请求内容选择入口后再构造 WorkspaceService；身份已在本事务设置。"""

    def __init__(self, session: AsyncSession, principal: Principal):
        self.session, self.principal = session, principal

    async def service(self, team_change: bool) -> WorkspaceService:
        begin = begin_team_change if team_change else begin_actor
        actor = await begin(self.session, self.principal.user_id)
        return WorkspaceService(
            SqlWorkspaceRepository(self.session, actor), SqlIdentityRepository(self.session), actor
        )
