"""服务存活探针；它不代表数据库、大模型等尚未接入的服务已就绪。"""

from datetime import UTC, datetime
from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel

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
