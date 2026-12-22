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
    set_identity,
)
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
        yield TeamService(SqlIdentityRepository(session), actor)
