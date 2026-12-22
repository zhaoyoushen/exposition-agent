"""有界滚动摘要：只覆盖最早的一段消息，摘要失败不阻塞当前资料整理。

删除记录后 sequence 留空号（ADR 0014 第 6 节），所以这里一律按“实际存在的条数”比较：
摘要行的 ``covered_count`` 是覆盖范围内的实际条数，``omitted_history_count`` 是窗口外的条数；
``through_sequence`` 只用于定位“从哪一号之后继续摘要”。

单次最多 20 条/12000 字符输入和 3000 字符摘要；积压逐批追赶，不循环耗尽预算。
摘要是有损背景，原文不删；baseline 和当前输入的权限高于摘要。
"""

import asyncio
from dataclasses import asdict, dataclass, replace
from typing import Protocol
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from app.modules.leads.application.contracts import ExtractionInput
from app.modules.leads.application.ports import LeadRepository, LeadUnitOfWork
from app.shared.domain.errors import Conflict

SUMMARY_PROMPT_VERSION = "lead-history-summary-v1"


class HistorySummaryV1(BaseModel):
    """模型只写摘要正文，覆盖序号和版本必须由可信仓储生成。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    content: str = Field(min_length=1, max_length=3000)


@dataclass(frozen=True)
class SummaryInput:
    previous_summary: str | None
    messages: tuple[dict, ...]


@dataclass(frozen=True)
class SummaryResult:
    content: str
    model_id: str
    token_usage: dict


class SummaryFailed(Exception):
    """仅携带安全错误码；不把供应商原文带入日志。"""

    def __init__(self, code: str = "SUMMARY_UNAVAILABLE"):
        self.code = code
        super().__init__(code)


class HistorySummarizer(Protocol):
    model_id: str

    async def summarize(self, source: SummaryInput) -> SummaryResult: ...


@dataclass(frozen=True)
class SummaryPlan:
    previous: dict | None
    messages: tuple[dict, ...]


def attach_summary(source: ExtractionInput, row: dict | None) -> ExtractionInput:
    """只接纳完全位于最近窗口之前的摘要，避免把近期更正再次压缩。"""
    covered = row["covered_count"] if row is not None else 0
    if row is None or covered > source.omitted_history_count:
        return source
    return replace(
        source,
        history_summary=row["content"],
        summary_through_sequence=row["through_sequence"],
        summary_version=row["version"],
        unsummarized_history_count=source.omitted_history_count - covered,
    )


async def prepare_summary(
    repo: LeadRepository,
    conversation_id: UUID,
    source: ExtractionInput,
) -> tuple[ExtractionInput, SummaryPlan]:
    """在已有客户短锁内读取同会话摘要及下一批连续消息，不调用模型。"""
    previous = await repo.summary(conversation_id)
    source = attach_summary(source, previous)
    if previous and previous["covered_count"] > source.omitted_history_count:
        return source, SummaryPlan(previous, ())
    after = previous["through_sequence"] if previous else 0
    rows = await repo.summary_messages(conversation_id, after, source.omitted_history_count)
    selected, remaining = [], 12000
    for row in rows:
        # 只要求严格递增：删除记录留下的空号是正常的，不能因此拒绝生成摘要。
        last = selected[-1]["sequence"] if selected else after
        if row["sequence"] <= last:
            raise Conflict("历史序号顺序异常，请检查记录后重试，不能跳过原文生成摘要。")
        if len(row["content"]) > remaining:
            break
        selected.append(row)
        remaining -= len(row["content"])
    return source, SummaryPlan(previous, tuple(selected))


async def update_summary(
    unit: LeadUnitOfWork,
    summarizer: HistorySummarizer | None,
    lead_id: UUID,
    conversation_id: UUID,
    run_id: UUID,
    source: ExtractionInput,
    plan: SummaryPlan,
) -> ExtractionInput:
    """摘要调用最多 20 秒；短锁核对运行和缓存版本，结果先落库便于提取失败重试复用。"""
    status, error, result = "cached" if source.history_summary else "not_needed", None, None
    summary_record = plan.previous if source.history_summary else None
    if plan.messages and summarizer is not None:
        try:
            async with asyncio.timeout(20):
                result = await summarizer.summarize(
                    SummaryInput(
                        plan.previous["content"] if plan.previous else None,
                        tuple(
                            {key: row[key] for key in ("sequence", "recorded_at", "content")}
                            for row in plan.messages
                        ),
                    )
                )
            # 端口实现或测试替身也必须遵守相同正文边界。
            result = replace(result, content=HistorySummaryV1(content=result.content).content)
            status = "updated"
        except TimeoutError:
            error, status = "SUMMARY_TIMEOUT", "failed"
        except (SummaryFailed, ValueError) as exc:
            error, status = getattr(exc, "code", "SUMMARY_INVALID_OUTPUT"), "failed"
            result = None
    elif plan.messages:
        status = "disabled"
    async with unit() as repo:
        await repo.lead(lead_id, lock=True)
        if (await repo.run(run_id))["status"] != "running":
            raise Conflict("本次处理已过期，请加载最新处理结果。")
        if result is not None:
            last = plan.messages[-1]
            saved = await repo.save_summary(
                conversation_id,
                plan.previous["version"] if plan.previous else 0,
                last["id"],
                last["sequence"],
                result.content,
                result.model_id,
                SUMMARY_PROMPT_VERSION,
                result.token_usage,
            )
            source = attach_summary(source, saved)
            summary_record = saved
        await repo.update_run_context(
            run_id,
            {
                **asdict(source),
                "context_strategy": "recent-with-summary-v1",
                "summary_provenance": {
                    key: summary_record[key]
                    for key in ("model_id", "prompt_version", "through_message_id", "updated_at")
                }
                if summary_record
                else None,
                "summary_processing": {
                    "status": status,
                    "error_code": error,
                    "requested_model_id": summarizer.model_id if summarizer else None,
                    "model_id": result.model_id if result else None,
                    "prompt_version": SUMMARY_PROMPT_VERSION,
                    "token_usage": result.token_usage if result else {},
                    "attempted": bool(plan.messages and summarizer is not None),
                },
            },
        )
    return source
