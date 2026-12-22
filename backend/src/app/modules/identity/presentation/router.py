"""团队 HTTP 契约：GET /me（自动建团队）、GET/PATCH /team（Q5）。"""

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field

from app.modules.identity.application.service import TeamService
from app.presentation.dependencies import me_service, team_change_service, team_service

router = APIRouter(prefix="/api/v1", tags=["team"])
# function scope 使事务在响应发送前提交；提交失败不能先给用户一个成功响应。
MeService = Annotated[TeamService, Depends(me_service, scope="function")]
Service = Annotated[TeamService, Depends(team_service, scope="function")]
ChangeService = Annotated[TeamService, Depends(team_change_service, scope="function")]


class TeamResponse(BaseModel):
    id: UUID
    name: str
    company_name: str
    company_background: str
    product_glossary: str
    updated_at: datetime
    can_edit: bool


class MeResponse(BaseModel):
    user_id: UUID
    display_name: str
    role: Literal["admin", "member"]
    membership_epoch: UUID
    team: TeamResponse


class UpdateTeam(BaseModel):
    """缺省字段不变；显式传空字符串表示清空（name 除外，团队名称不能为空）。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str | None = Field(default=None, min_length=1, max_length=120)
    company_name: str | None = Field(default=None, max_length=200)
    company_background: str | None = Field(default=None, max_length=5000)
    product_glossary: str | None = Field(default=None, max_length=5000)


@router.get("/me", response_model=MeResponse)
async def get_me(service: MeService) -> dict:
    return await service.me()


@router.get("/team", response_model=TeamResponse)
async def get_team(service: Service) -> dict:
    return await service.team()


@router.patch("/team", response_model=TeamResponse)
async def update_team(body: UpdateTeam, service: ChangeService) -> dict:
    values = {key: value for key, value in body.model_dump(exclude_unset=True).items()}
    # null 与“缺省”同义（不变）；数据库函数用 NULL 表示不改该项。
    return await service.update_team({k: v for k, v in values.items() if v is not None})
