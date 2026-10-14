"""公司公开资料调查入口：先验证客户归属和确认字段，再调用外部搜索。"""

import json
from typing import Annotated
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from app.modules.identity.application.ports import Principal
from app.modules.leads.infrastructure.company_research import (
    MODEL,
    DeepSeekCompanyResearch,
    ResearchUnavailable,
)
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork
from app.presentation.dependencies import current_user

router = APIRouter(prefix="/api/v1/leads", tags=["company-research"])


class ResearchRequest(BaseModel):
    """客户端生成调用标识；网络重试复用它，避免重复付费调用。"""

    request_id: UUID


def unit(request: Request, principal: Principal) -> SqlLeadUnitOfWork:
    if request.app.state.session_factory is None:
        raise HTTPException(503)
    return SqlLeadUnitOfWork(request.app.state.session_factory, principal.user_id)


async def latest(repo, lead_id: UUID) -> dict | None:
    """先确认归属再取最近调查；隐藏其他用户的客户与调查是否存在。"""
    await repo.lead(lead_id)
    rows = await repo.rows(
        """SELECT id,request_id,company,country,status,summary,sources,model_id,searched_at
        FROM app.company_research WHERE owner_id=:owner AND lead_id=:lead
        ORDER BY searched_at DESC,id DESC LIMIT 1""",
        lead=lead_id,
    )
    return rows[0] if rows else None


@router.get("/{lead_id}/company-research")
async def get_company_research(
    lead_id: UUID,
    request: Request,
    principal: Annotated[Principal, Depends(current_user)],
) -> dict | None:
    async with unit(request, principal)() as repo:
        return await latest(repo, lead_id)


@router.post("/{lead_id}/company-research")
async def create_company_research(
    lead_id: UUID,
    body: ResearchRequest,
    request: Request,
    principal: Annotated[Principal, Depends(current_user)],
) -> dict:
    """短事务预留调用，事务外联网，再短事务保存；失败不碰正式客户资料。

    与 .NET 的工作单元类似。request_id 在数据库唯一，浏览器超时后重试不会
    再次发起付费调用；运行中返回当前状态，用户可稍后刷新。
    """
    work = unit(request, principal)
    async with work() as repo:
        lead = await repo.lead(lead_id, lock=True)
        fields = lead["confirmed_data"] or {}
        company = (fields.get("company") or "").strip()
        country = (fields.get("country") or "").strip() or None
        if not company:
            raise HTTPException(409, "请先确认客户公司名称，再发起调查。")
        existing = await repo.rows(
            """SELECT id,lead_id,request_id,company,country,status,summary,sources,
            model_id,searched_at
            FROM app.company_research WHERE owner_id=:owner AND request_id=:request_id""",
            request_id=body.request_id,
        )
        if existing:
            if existing[0]["lead_id"] != lead_id:
                raise HTTPException(409, "调用标识已用于其他调查。")
            return existing[0]
        counts = await repo.one(
            """SELECT count(*) FILTER(WHERE lead_id=:lead) AS lead_calls,
            count(*) AS owner_calls FROM app.company_research
            WHERE owner_id=:owner AND status<>'failed'
            AND searched_at > now() - interval '24 hours'""",
            lead=lead_id,
        )
        if counts["lead_calls"] >= 3 or counts["owner_calls"] >= 20:
            raise HTTPException(429, "公开信息调查次数已达今日上限，请稍后再试。")
        run_id = uuid4()
        await repo.one(
            """INSERT INTO app.company_research
            (id,owner_id,lead_id,request_id,company,country,status,model_id)
            VALUES(:id,:owner,:lead,:request_id,:company,:country,'running',:model)
            RETURNING id""",
            id=run_id,
            lead=lead_id,
            request_id=body.request_id,
            company=company,
            country=country,
            model=MODEL,
        )
    researcher = DeepSeekCompanyResearch(
        request.app.state.http_client,
        request.app.state.settings.deepseek_api_key.get_secret_value(),
    )
    try:
        summary, sources = await researcher.research(company, country)
        status = "succeeded" if sources else "no_evidence"
    except ResearchUnavailable as exc:
        summary, sources, status = exc.code, [], "failed"
    async with work() as repo:
        rows = await repo.rows(
            """UPDATE app.company_research SET status=:status,summary=:summary,
            sources=CAST(:sources AS jsonb),searched_at=now()
            WHERE owner_id=:owner AND id=:id AND status='running'
            RETURNING id,request_id,company,country,status,summary,sources,model_id,searched_at""",
            id=run_id,
            status=status,
            summary=summary,
            sources=json.dumps(sources),
        )
        return rows[0]
