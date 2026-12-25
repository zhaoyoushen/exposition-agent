"""工作区 HTTP 契约；DTO 只允许业务字段，拒绝 team_id/created_by 等额外输入。

创建展会是“创建内容”的写接口，必须带 ``X-Membership-Epoch``（ADR 0014 第 7 节）。
"""

from datetime import date, datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Query
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    model_validator,
)

from app.modules.exhibitions.application.service import TEAM_COMPAT_FIELDS, WorkspaceService
from app.presentation.dependencies import ProfileUpdate, profile_update_service, workspace_service

router = APIRouter(prefix="/api/v1", tags=["workspace"])
# function scope 使事务在响应发送前提交；提交失败不能先给用户一个成功响应。
Service = Annotated[WorkspaceService, Depends(workspace_service, scope="function")]
ProfileWriter = Annotated[ProfileUpdate, Depends(profile_update_service, scope="function")]


class ExhibitionFields(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=120)
    timezone: str = Field(default="Europe/Paris", min_length=1, max_length=100)
    start_date: date | None = None
    end_date: date | None = None
    default_owner_name: str | None = Field(default=None, max_length=120)


class CreateExhibition(ExhibitionFields):
    """``id`` 由前端生成（EA-22）：直接作为展会 id，也是提交回执的 ID；重试同一次新建时复用。"""

    id: UUID


class UpdateExhibition(BaseModel):
    """``request_id``：这次修改的提交回执 ID（EA-22），重试同一次保存时复用，新的保存用新的。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    request_id: UUID
    name: str | None = Field(default=None, min_length=1, max_length=120)
    timezone: str | None = Field(default=None, min_length=1, max_length=100)
    start_date: date | None = None
    end_date: date | None = None
    default_owner_name: str | None = Field(default=None, max_length=120)

    @model_validator(mode="after")
    def reject_null_required_fields(self) -> "UpdateExhibition":
        for key in ("name", "timezone"):
            if key in self.model_fields_set and getattr(self, key) is None:
                raise ValueError(f"{key} cannot be null")
        return self


#: 新写入的签名最多 500 个码点，先去首尾空白再计（EA-10）。以前存下的更长的签名照常读取和使用；
#: 只在请求带这一项时检查，所以有旧签名的用户仍能单独保存别的字段。
EmailSignature = Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]


def one_line(value: str) -> str:
    """英文姓名是落款里的一行：有换行就会多出一行，看起来像公司名或签名。"""
    if len(value.splitlines()) > 1:
        raise ValueError("sender_name must be one line")
    return value


SenderName = Annotated[
    str, StringConstraints(strip_whitespace=True, max_length=100), AfterValidator(one_line)
]


class UpdateProfile(BaseModel):
    """个人资料：显示名、邮件落款用的英文姓名和签名（EA-10）、上次打开的展会（member_preferences）。

    company_background/product_glossary 是兼容字段：实际存放在团队上，修改只限管理员（Q5）；
    设置表单迁到 /team 之后（EA-16/EA-20）删除。
    """

    model_config = ConfigDict(extra="forbid")
    name: str | None = Field(default=None, max_length=120)
    sender_name: SenderName | None = None
    email_signature: EmailSignature | None = None
    company_background: str | None = Field(default=None, max_length=5000)
    product_glossary: str | None = Field(default=None, max_length=5000)
    last_exhibition_id: UUID | None = None


class ProfileResponse(BaseModel):
    name: str
    sender_name: str
    email_signature: str
    company_background: str
    product_glossary: str
    last_exhibition_id: UUID | None
    can_edit_team_settings: bool


class ExhibitionResponse(ExhibitionFields):
    id: UUID
    team_id: UUID
    created_by: UUID
    created_at: datetime
    updated_at: datetime
    can_edit: bool


class ExhibitionPage(BaseModel):
    items: list[ExhibitionResponse]
    next_offset: int | None


@router.get("/exhibitions", response_model=ExhibitionPage)
async def list_exhibitions(
    service: Service, offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)
) -> dict:
    rows = await service.list(offset, limit + 1)
    return {
        "items": [service.view(row) for row in rows[:limit]],
        "next_offset": offset + limit if len(rows) > limit else None,
    }


@router.post("/exhibitions", status_code=201, response_model=ExhibitionResponse)
async def create_exhibition(
    body: CreateExhibition,
    service: Service,
    membership_epoch: Annotated[UUID, Header(alias="X-Membership-Epoch")],
) -> dict:
    values = body.model_dump(exclude={"id"})
    return service.view(await service.create(body.id, values, membership_epoch))


@router.get("/exhibitions/{exhibition_id}", response_model=ExhibitionResponse)
async def get_exhibition(exhibition_id: UUID, service: Service) -> dict:
    return service.view(await service.get(exhibition_id))


@router.patch("/exhibitions/{exhibition_id}", response_model=ExhibitionResponse)
async def update_exhibition(exhibition_id: UUID, body: UpdateExhibition, service: Service) -> dict:
    values = body.model_dump(exclude_unset=True, exclude={"request_id"})
    return service.view(await service.update(exhibition_id, values, body.request_id))


@router.get("/profile", response_model=ProfileResponse)
async def get_profile(service: Service) -> dict:
    return await service.profile()


@router.patch("/profile", response_model=ProfileResponse)
async def update_profile(body: UpdateProfile, writer: ProfileWriter) -> dict:
    values = body.model_dump(exclude_unset=True)
    # 文本字段的 null 与“缺省”同义（不变）；last_exhibition_id 的 null 表示清空。
    values = {k: v for k, v in values.items() if v is not None or k == "last_exhibition_id"}
    # 带团队字段时会调用 update_team_settings，必须先按成员关系变更的顺序加锁（防死锁）。
    service = await writer.service(team_change=any(k in values for k in TEAM_COMPAT_FIELDS))
    return await service.update_profile(values)
