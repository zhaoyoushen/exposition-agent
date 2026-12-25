"""三家模型共用的输出校验和有界重试，不包含供应商 HTTP 协议。

输入是真实 LangChain Runnable 和业务快照，输出为已校验业务结果。
仅 ainvoke 触发模型调用；格式失败修复一次。

瞬态错误（网络、429、5xx）的处理由 ``transient_retries`` 决定
（QA EA-QA-17 D1，架构师和 PO 2026-12-23）：
- 关闭（默认；应用里的后台整理走这条，各适配器的 ``retry_transient`` 也默认关闭）：
  一次提取请求失败就结束
  这次尝试，下一次尝试由运行自己的自动重试负责（5 秒、30 秒，``processing.py``）。这样一条记录
  一轮自动重试最多 3 次尝试，每次尝试最多“摘要（历史长时）+ 一次提取 + 校验失败后一次修复”。
- 打开（只给离线评估脚本用，它显式设置适配器的 ``retry_transient``）：同一次调用里最多三次请求，
  按 Retry-After 或 1、2 秒等待。

供应商明确拒绝（QA D2，PO 2026-12-23 决定放进 PR #41）：401/403 → ``MODEL_NOT_CONFIGURED``
（密钥或权限问题，不自动重试，界面显示“AI 服务暂时用不了”）；429 以外的其他 4xx →
``PROVIDER_REJECTED``（不自动重试，失败类别 temporary）。两者都不在请求内重试。
"""

import asyncio
import json
import logging
from dataclasses import asdict

import httpx
from pydantic import ValidationError

from app.modules.leads.application.contracts import (
    ExtractionFailed,
    ExtractionInput,
    ExtractionResult,
    LeadFieldsV1,
    output_model,
)
from app.modules.leads.application.dates import resolve_follow_up_date
from app.modules.leads.application.summaries import (
    HistorySummaryV1,
    SummaryFailed,
    SummaryInput,
    SummaryResult,
)

logger = logging.getLogger("uvicorn.error")


def rejection_code(status: object) -> str | None:
    """供应商明确拒绝的错误码；不是 4xx 拒绝（或是 429）时返回 None。"""
    if not isinstance(status, int) or not 400 <= status < 500 or status == 429:
        return None
    return "MODEL_NOT_CONFIGURED" if status in (401, 403) else "PROVIDER_REJECTED"


async def invoke_extraction(
    chain,
    source: ExtractionInput,
    model_id: str,
    *,
    transient_retries: bool = False,
    detect: bool = False,
) -> ExtractionResult:
    """执行真实 Runnable；测试可注入网络传输替身来检查解析和调用次数。

    ``transient_retries``：默认 False，瞬态错误不在这里重试（后台整理，见模块说明）；
    只有离线评估脚本经适配器的 ``retry_transient`` 打开。
    ``detect``：EA-12 v2 输出（多一个 ``customers``）。按 v2 schema 校验，``customers`` 剥出来
    放进 ``ExtractionResult.customers``，字段部分仍按 ``LeadFieldsV1`` 校验，存储不受影响。
    ``customers`` 缺失、null 或不是列表时，``customers`` 为 None（不出提示），照常返回字段，
    记一条不含内容的警告；列表里不合格的项单独丢掉、重复的客户合并，只剩一位时同样不出提示
    （见 ``contracts.lenient_mentions``）。
    """
    feedback, repaired, usage = "无。", False, {}
    for call in range(1, 4):
        try:
            result = await chain.ainvoke(
                {
                    "source": json.dumps(asdict(source), ensure_ascii=False, default=str),
                    "feedback": feedback,
                }
            )
        except Exception as exc:
            # 供应商 SDK 使用 status_code；只重试网络错误/429/5xx。
            status = getattr(exc, "status_code", None)
            if (rejected := rejection_code(status)) is not None:
                raise ExtractionFailed(rejected, calls=call, token_usage=usage) from None
            transient = isinstance(exc, (httpx.TransportError, TimeoutError)) or (
                isinstance(status, int) and (status == 429 or status >= 500)
            )
            if transient and not transient_retries:
                code = "PROVIDER_RETRY_LATER" if status == 429 else "PROVIDER_UNAVAILABLE"
                raise ExtractionFailed(code, calls=call, token_usage=usage) from None
            if transient and call < 3:
                response = getattr(exc, "response", None)
                retry_after = getattr(response, "headers", {}).get("Retry-After", "")
                try:
                    delay = float(retry_after) if retry_after else float(call)
                except ValueError:
                    delay = float(call)
                if delay > 10:
                    raise ExtractionFailed(
                        "PROVIDER_RETRY_LATER", calls=call, token_usage=usage
                    ) from None
                await asyncio.sleep(max(0, delay))
                continue
            raise ExtractionFailed("PROVIDER_UNAVAILABLE", calls=call, token_usage=usage) from None
        raw = result["raw"]
        for key in ("input_tokens", "output_tokens", "total_tokens"):
            usage[key] = usage.get(key, 0) + (raw.usage_metadata or {}).get(key, 0)
        try:
            if result.get("parsing_error") or result.get("parsed") is None:
                raise ValueError("Invalid structured output")
            changes, customers = None, None
            parsed = output_model(detect, source.baseline is not None).model_validate(
                result["parsed"]
            )
            if detect and parsed.customers_invalid:
                # 打开 v2 前必须修好的第 2 条：customers 缺失或不合格时照常生成草稿、不出提示，
                # 不触发格式修复（字段部分已经合格）。日志只写事件名，不写模型输出内容。
                logger.warning("extraction_customers_invalid treated_as=no_prompt")
            elif detect:
                if parsed.customers_dropped:
                    # 名单里不合格的项单独丢掉（PO 2026-12-24），只记条数，不记内容。
                    logger.warning(
                        "extraction_customers_items_dropped count=%d", parsed.customers_dropped
                    )
                customers = tuple(mention.model_dump(mode="json") for mention in parsed.customers)
            if source.baseline is not None:
                changes = tuple(parsed.changed_fields)
            fields = LeadFieldsV1.model_validate(
                parsed.model_dump(exclude={"changed_fields", "customers"})
            )
            return ExtractionResult(
                resolve_follow_up_date(source, fields, changes),
                raw.response_metadata.get("model_name")
                or raw.response_metadata.get("model")
                or model_id,
                usage,
                call,
                changes,
                customers,
            )
        except (ValidationError, ValueError):
            if repaired or call == 3:
                raise ExtractionFailed(
                    "INVALID_MODEL_OUTPUT", calls=call, token_usage=usage
                ) from None
            # 不回传可能含注入指令的原始模型错误；只要求一次按契约重建。
            feedback = "上次结果未通过结构校验。请重新检查所有字段、null、日期和额外字段。"
            repaired = True
    raise ExtractionFailed()


async def invoke_summary(chain, source: SummaryInput, model_id: str) -> SummaryResult:
    """校验模型输出后返回正文和用量；失败仅返回安全错误，不回传原始响应。"""
    try:
        result = await chain.ainvoke(
            {"source": json.dumps(asdict(source), ensure_ascii=False, default=str)}
        )
        if result.get("parsing_error") or result.get("parsed") is None:
            raise SummaryFailed("SUMMARY_INVALID_OUTPUT")
        parsed = HistorySummaryV1.model_validate(result["parsed"])
        raw = result["raw"]
        model = raw.response_metadata.get("model_name") or raw.response_metadata.get("model")
        return SummaryResult(parsed.content, model or model_id, raw.usage_metadata or {})
    except SummaryFailed:
        raise
    except Exception:
        raise SummaryFailed() from None
