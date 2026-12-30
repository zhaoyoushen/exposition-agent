"""团队 HTTP 契约：GET /me（自动建团队）、GET/PATCH /team（Q5）和 EA-03 的成员与邀请接口。

EA-03 接口一览（ADR 0014 第 7、8 节，增补 B.2、B.5）：

| 方法和路径 | 谁 | 依赖 |
|---|---|---|
| GET /team/members | 任何成员 | team_service（只读） |
| PATCH /team/members/{user_id} | 管理员 | team_change_service |
| DELETE /team/members/{user_id} | 管理员 | team_change_service |
| GET /team/invite | 管理员 | team_service（只读） |
| POST /team/invite | 管理员 | team_change_service |
| DELETE /team/invite | 管理员 | team_change_service |
| POST /invites/preview | 任何已登录用户 | invite_accept_service（只核对，不改数据） |
| POST /invites/accept | 任何已登录用户 | invite_accept_service |

两个 /invites 接口共用按账号的次数限制（每 60 秒 10 次，429 RATE_LIMITED）。
令牌只走请求体，不进 URL（链接里的令牌在 ``#`` 片段中，前端登录后 POST 过来）。
"""

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field

from app.modules.identity.application.service import TeamService
from app.presentation.dependencies import (
    invite_accept_service,
    me_service,
    team_change_service,
    team_service,
)
from app.presentation.rate_limit import RateLimit
from app.shared.infrastructure.data_flow import data_flow

router = APIRouter(prefix="/api/v1", tags=["team"])
# function scope 使事务在响应发送前提交；提交失败不能先给用户一个成功响应。
MeService = Annotated[TeamService, Depends(me_service, scope="function")]
Service = Annotated[TeamService, Depends(team_service, scope="function")]
ChangeService = Annotated[TeamService, Depends(team_change_service, scope="function")]
AcceptService = Annotated[TeamService, Depends(invite_accept_service, scope="function")]
# 核对和接受共用一个次数：每次调用都要锁调用者的团队、目标团队和成员行，不能被一个账号循环调用。
INVITE_LIMIT = RateLimit("invites", limit=10, window=60)


class TeamResponse(BaseModel):
    id: UUID
    name: str
    company_name: str
    company_background: str
    product_glossary: str
    updated_at: datetime
    can_edit: bool


class Destination(BaseModel):
    recipient: Literal["own_server", "third_party"]
    name: str
    outside_mainland_china: bool


class DataFlow(BaseModel):
    """录音和文字会发给谁（Q21）：前端据此选数据去向说明的写法。

    ``card`` 为 null 表示没有配置名片识别，前端不显示“拍名片”（EA-09）。
    """

    transcription: Destination
    extraction: Destination
    card: Destination | None


class MeResponse(BaseModel):
    user_id: UUID
    display_name: str
    role: Literal["admin", "member"]
    membership_epoch: UUID
    team: TeamResponse
    data_flow: DataFlow


class UpdateTeam(BaseModel):
    """缺省字段不变；显式传空字符串表示清空（name 除外，团队名称不能为空）。

    ``request_id`` 必填（EA-20，EA-22 回执）：前端每次“保存”生成一个，结果不明确时用同一个
    重发或按它查询 ``POST /sync/receipts``。长度上限在去掉首尾空白之后计
    （``str_strip_whitespace``）；pydantic 的 ``max_length`` 按 Python 字符串长度，
    即 Unicode 码位，和前端 ``[...text].length`` 一致。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request_id: UUID
    name: str | None = Field(default=None, min_length=1, max_length=120)
    company_name: str | None = Field(default=None, max_length=200)
    company_background: str | None = Field(default=None, max_length=5000)
    product_glossary: str | None = Field(default=None, max_length=5000)


@router.get("/me", response_model=MeResponse)
async def get_me(service: MeService, request: Request) -> dict:
    """当前用户和团队；``data_flow`` 来自服务器配置（``shared/infrastructure/data_flow.py``）。"""
    settings = request.app.state.settings
    return {
        **await service.me(),
        "data_flow": data_flow(
            settings.stt_provider, settings.ai_provider, request.app.state.card_provider
        ),
    }


@router.get("/team", response_model=TeamResponse)
async def get_team(service: Service) -> dict:
    return await service.team()


@router.patch("/team", response_model=TeamResponse)
async def update_team(body: UpdateTeam, service: ChangeService) -> dict:
    values = body.model_dump(exclude_unset=True, exclude={"request_id"})
    # null 与“缺省”同义（不变）；数据库函数用 NULL 表示不改该项。
    changes = {k: v for k, v in values.items() if v is not None}
    return await service.update_team(changes, body.request_id)


class MemberResponse(BaseModel):
    user_id: UUID
    display_name: str
    role: Literal["admin", "member"]
    is_me: bool
    customer_count: int
    can_promote: bool
    can_demote: bool
    can_remove: bool


class MemberList(BaseModel):
    can_manage: bool
    admin_count: int
    items: list[MemberResponse]


class UpdateMember(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["admin", "member"]


class RemovedMember(BaseModel):
    removed_user_id: UUID
    transferred_notes: int


class InviteStatus(BaseModel):
    active: bool
    expires_at: datetime | None


class CreatedInvite(BaseModel):
    """令牌明文只在这里出现一次；之后只能看到有效期，需要再发只能重新生成。"""

    token: str
    expires_at: datetime


class AcceptInvite(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # 不限制长度（QA EA-QA-09）：长度不对的令牌也只是“无效链接”，和过期、作废一样统一 404
    # INVITE_INVALID，不能用 422 让人区分“格式不对”和“不存在”。服务层只对它做 SHA-256，
    # 不存原文；请求体大小由 presentation/body_limit.py 限制。
    token: str


class AcceptedInvite(BaseModel):
    team_name: str
    status: Literal["joined", "already_member"]


@router.get("/team/members", response_model=MemberList)
async def list_members(service: Service) -> dict:
    return await service.members()


@router.patch("/team/members/{user_id}", response_model=MemberList)
async def update_member(user_id: UUID, body: UpdateMember, service: ChangeService) -> dict:
    return await service.set_role(user_id, body.role)


@router.delete("/team/members/{user_id}", response_model=RemovedMember)
async def remove_member(user_id: UUID, service: ChangeService) -> dict:
    return await service.remove_member(user_id)


@router.get("/team/invite", response_model=InviteStatus)
async def invite_status(service: Service) -> dict:
    return await service.invite_status()


@router.post("/team/invite", response_model=CreatedInvite, status_code=201)
async def create_invite(service: ChangeService) -> dict:
    return await service.create_invite()


@router.delete("/team/invite", status_code=204)
async def revoke_invite(service: ChangeService) -> None:
    await service.revoke_invite()


class InvitePreview(BaseModel):
    """接受前的核对结果（EA-03b）：恰好三项，不含团队 ID、成员、公司资料（架构师约束 4）。"""

    team_name: str
    status: Literal["can_join", "already_member"]
    deletes_current_team: bool


@router.post("/invites/preview", response_model=InvitePreview, dependencies=[Depends(INVITE_LIMIT)])
async def preview_invite(body: AcceptInvite, service: AcceptService) -> dict:
    """/join 打开时只调用这里；用户点“加入”才调用 /invites/accept（前端不自动接受）。"""
    return await service.preview_invite(body.token)


@router.post("/invites/accept", response_model=AcceptedInvite, dependencies=[Depends(INVITE_LIMIT)])
async def accept_invite(body: AcceptInvite, service: AcceptService) -> dict:
    return await service.accept_invite(body.token)
