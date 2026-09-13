"""请求级装配：先验证身份，再在短事务中设置 RLS 上下文。

Depends 类似依赖注入，但它在这里管理的是请求依赖图。
yield 前创建事务，成功退出时 commit，异常时 rollback；SET LOCAL 的用户身份
随事务结束清除，不会随连接池复用泄漏到下一个账号。
"""

from collections.abc import AsyncIterator
from typing import Annotated

from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import text

from app.modules.exhibitions.application.service import WorkspaceService
from app.modules.exhibitions.infrastructure.repository import SqlWorkspaceRepository
from app.modules.identity.application.ports import (
    AuthenticationUnavailable,
    InvalidToken,
    Principal,
)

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


async def workspace_service(
    request: Request, principal: Annotated[Principal, Depends(current_user)]
) -> AsyncIterator[WorkspaceService]:
    factory = request.app.state.session_factory
    if factory is None:
        raise HTTPException(503)
    async with factory() as session, session.begin():
        await session.execute(
            text("SELECT set_config('app.user_id', :user_id, true)"),
            {"user_id": str(principal.user_id)},
        )
        yield WorkspaceService(SqlWorkspaceRepository(session), principal.user_id)
