"""存活与数据库就绪探针；不调用认证、Storage 或付费模型。"""

import asyncio
import logging
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from app.presentation.errors import not_servable_response
from app.shared.infrastructure.db_availability import DatabaseUnreachable
from app.shared.infrastructure.role_check import (
    DatabaseNotServable,
    assert_runtime_role,
    describe_for_log,
)

logger = logging.getLogger("uvicorn.error")

router = APIRouter(prefix="/api/v1", tags=["health"])


class HealthResponse(BaseModel):
    """定义响应结构，并为 OpenAPI 生成 schema，类似带契约的响应 DTO。"""

    status: Literal["ok"]
    service: str
    version: str
    timestamp: datetime
    request_id: str


@router.get("/health", response_model=HealthResponse)
async def get_health(request: Request) -> HealthResponse:
    """返回本次真实请求的信息，无数据库和外部网络副作用。"""
    return HealthResponse(
        status="ok",
        service=request.app.state.settings.app_name,
        version=request.app.version,
        timestamp=datetime.now(UTC),
        request_id=request.state.request_id,
    )


@router.get("/ready", response_model=None)
async def get_ready(request: Request) -> dict | JSONResponse:
    """三秒内检查受限数据库连接、运行角色和当前基线表可查询；不会读取客户行。

    类似 .NET readiness health check，区别于仅检查进程的 /health。
    运行角色不安全（role_check.ROLE_FLAGS 里任何一项），或库的迁移 revision 不是代码期望的
    head（旧基线或未迁移）时返回 503（ADR 0014 第 1 节）。revision 不对时响应里写明
    “数据库修订号为 X，程序需要 Y”，和业务接口的 503 是同一句（QA EA-QA-37 2-2：上云后靠
    ``/ready`` 排查时要看得出原因）；角色不安全时响应只有通用的一句，原因和角色名只进日志。
    LIMIT 0 检查权限/表存在而不绕过 RLS；成功不代表外部供应商或全部业务验收通过。
    """
    factory = request.app.state.session_factory
    if factory is None:
        raise HTTPException(503)
    try:
        async with asyncio.timeout(3), factory() as session:
            await assert_runtime_role(session)
            await session.execute(text("SELECT 1 FROM app.sync_receipts LIMIT 0"))
    except DatabaseNotServable as exc:
        logger.error("readiness_failed %s", describe_for_log(exc))
        return not_servable_response(request, exc)
    except (SQLAlchemyError, DatabaseUnreachable, OSError, TimeoutError):
        raise HTTPException(503) from None
    return {"status": "ready", "database": "ok", "request_id": request.state.request_id}
