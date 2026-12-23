"""客户 HTTP 边界：验证 DTO 并装配用例，处理期间没有请求级长事务。

创建内容的写接口（新建客户、提交记录、分配随手记）必须带 ``X-Membership-Epoch``：
手机暂存内容时记下的 /me epoch；与本事务加锁后读到的 epoch 不一致时返回
409 ``MEMBERSHIP_EPOCH_MISMATCH``（ADR 0014 第 7 节）。
"""

import logging
from datetime import datetime
from time import perf_counter
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator
from starlette.concurrency import run_in_threadpool

from app.modules.identity.application.ports import Principal
from app.modules.leads.application.contracts import LeadFieldsV1
from app.modules.leads.application.service import LeadService
from app.modules.leads.infrastructure.export import export_workbook
from app.modules.leads.infrastructure.repository import (
    MAX_RECEIPT_IDS,
    SqlLeadUnitOfWork,
    accepted_client_ids,
)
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
        request.app.state.processing,
    )


Service = Annotated[LeadService, Depends(lead_service)]
Epoch = Annotated[UUID, Header(alias="X-Membership-Epoch")]


class RequestBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CreateLead(RequestBody):
    client_lead_id: UUID


class SubmitMessage(RequestBody):
    """client_captured_at：手机首次暂存的时间（带时区）；超出 [-90 天, +5 分钟] 时服务端校正。

    EA-08 之前前端不发送，记录时间就是服务器接收时间。
    """

    client_message_id: UUID
    content: str = Field(min_length=1, max_length=12000, pattern=r"\S")
    client_captured_at: datetime | None = None

    @model_validator(mode="after")
    def aware_capture_time(self):
        if self.client_captured_at is not None and self.client_captured_at.tzinfo is None:
            raise ValueError("client_captured_at must include a timezone offset")
        return self


class ReceiptQuery(RequestBody):
    client_ids: list[UUID] = Field(max_length=MAX_RECEIPT_IDS)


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
    """``request_id``：提交回执 ID（EA-22），重试同一次保存时复用，新的保存用新的。"""

    request_id: UUID
    revision: int = Field(ge=1)
    fields: LeadFieldsV1


class BaseVersion(RequestBody):
    base_version: int = Field(ge=0)


class ConfirmDraft(BaseVersion):
    """``request_id``：提交回执 ID（EA-22），重试同一次确认时复用。"""

    request_id: UUID
    revision: int = Field(ge=1)


#: 客户列表筛选（EA-19，架构师 Q11），与 repository.LEAD_FILTERS 一致。
LeadFilter = Literal["all", "pending", "confirmed", "mine"]


def search_text(q: str | None = Query(None)) -> str | None:
    """客户搜索词（EA-07 D3）：去掉首尾空白后 1–100 个码点，否则 422；不带时为 None。

    与 EA-08 分支同名函数一致，两边后合并的一方合成一份。
    """
    if q is None:
        return None
    value = q.strip()
    if not 1 <= len(value) <= 100:
        raise HTTPException(422, "搜索词需要 1 到 100 个字。")
    return value


@router.post("/exhibitions/{exhibition_id}/leads", status_code=201)
async def create_lead(
    exhibition_id: UUID, body: CreateLead, service: Service, membership_epoch: Epoch
) -> dict:
    return await service.create(exhibition_id, body.client_lead_id, membership_epoch)


@router.get("/exhibitions/{exhibition_id}/leads")
async def list_leads(
    exhibition_id: UUID,
    service: Service,
    offset: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    q: Annotated[str | None, Depends(search_text)] = None,
    lead_filter: Annotated[LeadFilter, Query(alias="filter")] = "all",
) -> dict:
    """客户列表（EA-19 卡片）。``filter`` 是 all / pending / confirmed / mine，其他值 422；
    ``q`` 按公司名和联系人搜索（EA-07 D3），两者同时给出时取交集，行和分页不变。"""
    return await service.list(exhibition_id, offset, limit, q, lead_filter)


@router.get("/exhibitions/{exhibition_id}/conversation")
async def public_conversation(exhibition_id: UUID, service: Service) -> dict:
    return await service.public_conversation(exhibition_id)


@router.post("/messages/{message_id}/resolve")
async def resolve_message(
    message_id: UUID, body: ResolveMessage, service: Service, membership_epoch: Epoch
) -> dict:
    return await service.resolve(message_id, body.target, body.lead_id, membership_epoch)


@router.delete("/public-messages/{message_id}", status_code=204)
async def delete_public_message(message_id: UUID, service: Service) -> Response:
    await service.delete_public_message(message_id)
    return Response(status_code=204)


@router.delete("/lead-messages/{message_id}", status_code=204)
async def delete_lead_message(message_id: UUID, service: Service) -> Response:
    """删除客户会话中的一条记录：录入人或管理员（Q1）。"""
    await service.delete_lead_message(message_id)
    return Response(status_code=204)


@router.get("/leads/{lead_id}")
async def get_lead(lead_id: UUID, service: Service) -> dict:
    return await service.details(lead_id)


@router.get("/leads/{lead_id}/delete-summary")
async def delete_summary(lead_id: UUID, service: Service) -> dict:
    """删除客户的确认面板打开时读取（EA-20 C17）：记录数、别人录的条数和录入人。权限同删除。"""
    return await service.delete_preview(lead_id)


@router.delete("/leads/{lead_id}", status_code=204)
async def delete_lead(lead_id: UUID, service: Service) -> Response:
    await service.delete(lead_id)
    return Response(status_code=204)


@router.get("/conversations/{conversation_id}/messages")
async def get_messages(
    conversation_id: UUID, service: Service, before: int | None = Query(None, ge=1)
) -> dict:
    items = await service.messages(conversation_id, before)
    older = bool(items) and await service.has_older(conversation_id, items[0]["sequence"])
    return {"items": items, "next_before": items[0]["sequence"] if older else None}


@router.post("/conversations/{conversation_id}/messages", status_code=201)
async def submit_message(
    conversation_id: UUID,
    body: SubmitMessage,
    service: Service,
    membership_epoch: Epoch,
    request: Request,
) -> dict:
    """提交一条记录；客户会话里同时登记后台整理，不等待模型（EA-05）。"""
    started = perf_counter()
    message = await service.submit(
        conversation_id,
        body.client_message_id,
        body.content,
        membership_epoch,
        body.client_captured_at,
    )
    # 服务端耗时单独记一行（只有 ID 和状态，不记原文），慢的提交能对上是哪一次（QA 测 P90）。
    logger.info(
        "submit_message request_id=%s message_id=%s processing=%s duration_ms=%.1f",
        request.state.request_id,
        message["id"],
        (message.get("processing") or {}).get("state", "none"),
        (perf_counter() - started) * 1000,
    )
    return message


@router.post("/sync/receipts")
async def sync_receipts(
    body: ReceiptQuery,
    request: Request,
    principal: Annotated[Principal, Depends(current_user)],
) -> dict:
    """只回答哪些客户端 ID 已入库（不返回内容）；被移除的成员也能查询自己的回执。"""
    if request.app.state.session_factory is None:
        raise HTTPException(503)
    accepted = await accepted_client_ids(
        request.app.state.session_factory, principal.user_id, body.client_ids
    )
    return {"accepted": accepted}


@router.post("/leads/{lead_id}/process", status_code=202)
async def process_lead(
    lead_id: UUID, body: ProcessMessage, service: Service, request: Request
) -> dict:
    """手动“重新整理”：登记一个运行处理这位客户所有未整理的记录，不等待模型（EA-05/06）。

    ``POST /messages/{id}/process`` 已删除：提交记录时服务器自己登记整理。
    """
    result = await service.retry(lead_id, body.attempt_id)
    run = result["run"]
    # 只记录诊断字段，不把包含上下文快照的运行写入日志。
    logger.info(
        "processing_retry request_id=%s run_id=%s status=%s state=%s",
        request.state.request_id,
        run["id"] if run else "none",
        run["status"] if run else "none",
        result["processing"]["state"],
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
    return await service.edit(draft_id, body.revision, body.fields, body.request_id)


@router.post("/lead-drafts/{draft_id}/confirm")
async def confirm_draft(draft_id: UUID, body: ConfirmDraft, service: Service) -> dict:
    return await service.confirm(draft_id, body.revision, body.base_version, body.request_id)


@router.get("/exhibitions/{exhibition_id}/export/summary")
async def export_summary(exhibition_id: UUID, service: Service) -> dict:
    """导出前的计数（EA-19）：``exportable`` 已确认的客户数，``unconfirmed`` 从没确认过的客户数。"""
    return await service.export_summary(exhibition_id)


@router.get("/exhibitions/{exhibition_id}/export.xlsx")
async def export_leads(exhibition_id: UUID, service: Service) -> Response:
    rows, skipped, timezone = await service.export_rows(exhibition_id)
    # 文件生成是同步 CPU/内存工作，转入线程避免阻塞 API 的事件循环。
    content = await run_in_threadpool(export_workbook, rows, timezone)
    return Response(
        content,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": 'attachment; filename="confirmed-leads.xlsx"',
            # 实际写进表里的客户数：界面的“已导出 M 位”用它，不用导出前读的计数
            # （两次读取之间可能有人确认或删除客户，架构师 EA-19 Q11）。
            "X-Export-Rows": str(len(rows)),
            # 格式不合规而跳过的客户数（EA-19 提示“另有 K 位客户的资料有问题”）。
            "X-Export-Skipped-Rows": str(skipped),
        },
    )
