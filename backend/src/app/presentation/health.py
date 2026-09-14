"""存活与数据库就绪探针；不调用认证、Storage 或付费模型。"""

import asyncio
from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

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


@router.get("/ready")
async def get_ready(request: Request) -> dict:
    """三秒内检查受限数据库连接及当前摘要表可查询；不会读取客户行。

    类似 .NET readiness health check，区别于仅检查进程的 /health。
    LIMIT 0 检查权限/表存在而不绕过 RLS；成功不代表外部供应商或全部业务验收通过。
    """
    factory = request.app.state.session_factory
    if factory is None:
        raise HTTPException(503)
    try:
        async with asyncio.timeout(3), factory() as session:
            await session.execute(text("SELECT 1 FROM app.conversation_summaries LIMIT 0"))
    except (SQLAlchemyError, OSError, TimeoutError):
        raise HTTPException(503) from None
    return {"status": "ready", "database": "ok", "request_id": request.state.request_id}
