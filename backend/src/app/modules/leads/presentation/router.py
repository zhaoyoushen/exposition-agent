"""客户 HTTP 边界：验证 DTO 并装配用例，处理期间没有请求级长事务。"""

import logging
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator
from starlette.concurrency import run_in_threadpool

from app.modules.identity.application.ports import Principal
from app.modules.leads.application.contracts import LeadFieldsV1
from app.modules.leads.application.service import LeadService
from app.modules.leads.infrastructure.export import export_workbook
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork
from app.presentation.dependencies import current_user

router = APIRouter(prefix="/api/v1", tags=["leads"])
logger = logging.getLogger("uvicorn.error")


def lead_service(
    request: Request, principal: Annotated[Principal, Depends(current_user)]
) -> LeadService:
    if request.app.state.session_factory is None:
        raise HTTPException(503)
    return LeadService(
        SqlLeadUnitOfWork(request.app.state.session_factory, principal.user_id),
        request.app.state.extractor,
        request.app.state.summarizer,
    )


Service = Annotated[LeadService, Depends(lead_service)]


class RequestBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CreateLead(RequestBody):
    client_lead_id: UUID


class CreateLeadWithMessage(CreateLead):
    client_message_id: UUID
    content: str = Field(min_length=1, max_length=12000, pattern=r"\S")


class SubmitMessage(RequestBody):
    client_message_id: UUID
    content: str = Field(min_length=1, max_length=12000, pattern=r"\S")


class ProcessMessage(RequestBody):
    attempt_id: UUID


class ResolveMessage(RequestBody):
    """客户 ID 对 new 表示客户端生成的新 ID，对 existing 表示已选客户。"""

    target: Literal["note", "new", "existing"]
    lead_id: UUID | None = None

    @model_validator(mode="after")
    def valid_target(self):
        if (self.target == "note") != (self.lead_id is None):
            raise ValueError("笔记不能携带客户 ID；分配客户必须提供客户 ID。")
        return self


class EditDraft(RequestBody):
    revision: int = Field(ge=1)
    fields: LeadFieldsV1


class BaseVersion(RequestBody):
    base_version: int = Field(ge=0)


class ConfirmDraft(BaseVersion):
    revision: int = Field(ge=1)


@router.post("/exhibitions/{exhibition_id}/leads", status_code=201)
async def create_lead(exhibition_id: UUID, body: CreateLead, service: Service) -> dict:
    return await service.create(exhibition_id, body.client_lead_id)


@router.post("/exhibitions/{exhibition_id}/leads/with-message", status_code=201)
async def create_lead_with_message(
    exhibition_id: UUID, body: CreateLeadWithMessage, service: Service
) -> dict:
    """首次提交内容才建客户；创建客户和首条原文在同一事务内完成。"""
    return await service.create_with_message(
        exhibition_id, body.client_lead_id, body.client_message_id, body.content
    )


@router.get("/exhibitions/{exhibition_id}/leads")
async def list_leads(
    exhibition_id: UUID,
    service: Service,
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    q: str = Query("", max_length=100),
) -> dict:
    return await service.list(exhibition_id, offset, limit, q.strip())


@router.get("/exhibitions/{exhibition_id}/conversation")
async def public_conversation(exhibition_id: UUID, service: Service) -> dict:
    return await service.public_conversation(exhibition_id)


@router.post("/messages/{message_id}/resolve")
async def resolve_message(message_id: UUID, body: ResolveMessage, service: Service) -> dict:
    return await service.resolve(message_id, body.target, body.lead_id)


@router.delete("/public-messages/{message_id}", status_code=204)
async def delete_public_message(message_id: UUID, service: Service) -> Response:
    await service.delete_public_message(message_id)
    return Response(status_code=204)


@router.get("/leads/{lead_id}")
async def get_lead(lead_id: UUID, service: Service) -> dict:
    return await service.details(lead_id)


@router.delete("/leads/{lead_id}", status_code=204)
async def delete_lead(lead_id: UUID, service: Service) -> Response:
    await service.delete(lead_id)
    return Response(status_code=204)


@router.get("/conversations/{conversation_id}/messages")
async def get_messages(
    conversation_id: UUID, service: Service, before: int | None = Query(None, ge=1)
) -> dict:
    items = await service.messages(conversation_id, before)
    return {
        "items": items,
        "next_before": items[0]["sequence"] if items and items[0]["sequence"] > 1 else None,
    }


@router.post("/conversations/{conversation_id}/messages", status_code=201)
async def submit_message(conversation_id: UUID, body: SubmitMessage, service: Service) -> dict:
    return await service.submit(conversation_id, body.client_message_id, body.content)


@router.post("/messages/{message_id}/process")
async def process_message(
    message_id: UUID, body: ProcessMessage, service: Service, request: Request
) -> dict:
    # 运行失败也是一个已持久化的结果，前端根据 status/error_code 展示可重试状态。
    result = await service.process(message_id, body.attempt_id)
    # 使用实际返回的运行 ID：成功缓存/幂等重放可能返回较早的运行。
    # 只记录诊断字段，不把包含上下文快照的整个结果写入日志。
    logger.info(
        "processing_result request_id=%s run_id=%s status=%s error_code=%s",
        request.state.request_id,
        result["id"],
        result["status"],
        result.get("error_code") or "none",
    )
    return result


@router.get("/processing-runs/{run_id}")
async def get_run(run_id: UUID, service: Service) -> dict:
    return await service.run(run_id)


@router.post("/leads/{lead_id}/drafts")
async def manual_draft(lead_id: UUID, body: BaseVersion, service: Service) -> dict:
    return await service.manual_draft(lead_id, body.base_version)


@router.patch("/lead-drafts/{draft_id}")
async def edit_draft(draft_id: UUID, body: EditDraft, service: Service) -> dict:
    return await service.edit(draft_id, body.revision, body.fields)


@router.post("/lead-drafts/{draft_id}/confirm")
async def confirm_draft(draft_id: UUID, body: ConfirmDraft, service: Service) -> dict:
    return await service.confirm(draft_id, body.revision, body.base_version)


@router.get("/exhibitions/{exhibition_id}/export.xlsx")
async def export_leads(exhibition_id: UUID, service: Service) -> Response:
    rows = await service.export_rows(exhibition_id)
    # 文件生成是同步 CPU/内存工作，转入线程避免阻塞 API 的事件循环。
    content = await run_in_threadpool(export_workbook, rows)
    return Response(
        content,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="confirmed-leads.xlsx"'},
    )
