"""工作区 HTTP 契约；DTO 只允许业务字段，拒绝 owner_id 等额外输入。"""

from dataclasses import asdict
from datetime import date, datetime
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.modules.exhibitions.application.service import WorkspaceService
from app.presentation.dependencies import workspace_service

router = APIRouter(prefix="/api/v1", tags=["workspace"])
# function scope 使事务在响应发送前提交；提交失败不能先给用户一个成功响应。
Service = Annotated[WorkspaceService, Depends(workspace_service, scope="function")]


class CreateExhibition(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=120)
    timezone: str = Field(default="Europe/Paris", min_length=1, max_length=100)
    start_date: date | None = None
    end_date: date | None = None
    default_owner_name: str | None = Field(default=None, max_length=120)


class UpdateExhibition(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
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


class UpdateProfile(BaseModel):
    model_config = ConfigDict(extra="forbid")
    company_background: str = Field(default="", max_length=5000)
    product_glossary: str = Field(default="", max_length=5000)
    last_exhibition_id: UUID | None = None


class ExhibitionResponse(CreateExhibition):
    id: UUID
    owner_id: UUID
    created_at: datetime
    updated_at: datetime


class ExhibitionPage(BaseModel):
    items: list[ExhibitionResponse]
    next_offset: int | None


@router.get("/exhibitions", response_model=ExhibitionPage)
async def list_exhibitions(
    service: Service, offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)
) -> dict:
    rows = await service.list(offset, limit + 1)
    return {
        "items": [asdict(row) for row in rows[:limit]],
        "next_offset": offset + limit if len(rows) > limit else None,
    }


@router.post("/exhibitions", status_code=201, response_model=ExhibitionResponse)
async def create_exhibition(body: CreateExhibition, service: Service) -> dict:
    return asdict(await service.create(body.model_dump()))


@router.get("/exhibitions/{exhibition_id}", response_model=ExhibitionResponse)
async def get_exhibition(exhibition_id: UUID, service: Service) -> dict:
    return asdict(await service.get(exhibition_id))


@router.patch("/exhibitions/{exhibition_id}", response_model=ExhibitionResponse)
async def update_exhibition(exhibition_id: UUID, body: UpdateExhibition, service: Service) -> dict:
    return asdict(await service.update(exhibition_id, body.model_dump(exclude_unset=True)))


@router.get("/profile", response_model=UpdateProfile)
async def get_profile(service: Service) -> dict:
    return await service.profile()


@router.patch("/profile", response_model=UpdateProfile)
async def update_profile(body: UpdateProfile, service: Service) -> dict:
    return await service.update_profile(body.model_dump(exclude_unset=True))
