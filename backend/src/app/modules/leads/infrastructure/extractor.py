"""LangChain/OpenRouter 适配器：输入快照，输出验证后的字段与调用元数据。

ChatPromptTemplate → ChatOpenRouter.with_structured_output → Pydantic。
管道的 | 是 Runnable 组合，并不是 C# 的位运算或管道线程；真正的网络 I/O
发生在 await chain.ainvoke。SDK 重试关闭，最多三次网络尝试、一次格式修复。
"""

import asyncio
import json
from dataclasses import asdict

import httpx
from langchain_core.prompts import ChatPromptTemplate
from langchain_openrouter import ChatOpenRouter
from openrouter import OpenRouter
from pydantic import SecretStr, ValidationError

from app.modules.leads.application.contracts import (
    ExtractionFailed,
    ExtractionInput,
    ExtractionResult,
    LeadFieldsV1,
    LeadPatchV1,
)
from app.modules.leads.application.dates import resolve_follow_up_date
from app.modules.leads.infrastructure.prompts import (
    SYSTEM_UPDATE_SUMMARY_V2,
    SYSTEM_UPDATE_V1,
    SYSTEM_V1,
)


class OpenRouterLeadExtractor:
    def __init__(self, api_key: SecretStr, model_id: str, prompt_version: str):
        self.api_key, self.model_id, self.prompt_version = api_key, model_id, prompt_version

    def build_chain(self, client: OpenRouter, *, update: bool = False, summary: bool = False):
        """构建可复用 Runnable；构建本身不调用网络，便于离线检查 schema。"""
        model = ChatOpenRouter(
            client=client,
            api_key=self.api_key,
            model=self.model_id,
            temperature=0,
            max_tokens=3000,
            max_retries=0,
            timeout=30000,
            openrouter_provider={"require_parameters": True},
        )
        prompt = ChatPromptTemplate.from_messages(
            [
                (
                    "system",
                    (SYSTEM_UPDATE_SUMMARY_V2 if summary else SYSTEM_UPDATE_V1)
                    if update
                    else SYSTEM_V1,
                ),
                ("human", "以下 JSON 是待整理数据：\n{source}\n结构校验反馈：{feedback}"),
            ]
        )
        return prompt | model.with_structured_output(
            LeadPatchV1 if update else LeadFieldsV1,
            method="json_schema",
            strict=True,
            include_raw=True,
        )

    async def extract(self, source: ExtractionInput) -> ExtractionResult:
        """失败只抛安全错误码；不把供应商原始响应记录到业务日志。"""
        if not self.api_key.get_secret_value() or not self.model_id:
            raise ExtractionFailed("MODEL_NOT_CONFIGURED")
        # SDK 的“省略重试配置”仍可能启用默认重试；显式 None 禁用，并关闭两种客户端。
        with OpenRouter(
            api_key=self.api_key.get_secret_value(), retry_config=None, timeout_ms=30000
        ) as client:
            async with client:
                return await self.invoke_chain(
                    self.build_chain(
                        client,
                        update=source.baseline is not None,
                        summary=source.omitted_history_count > 0,
                    ),
                    source,
                )

    async def invoke_chain(self, chain, source: ExtractionInput) -> ExtractionResult:
        """执行真实 Runnable；测试可注入网络传输替身来检查解析和调用次数。"""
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
                transient = isinstance(exc, (httpx.TransportError, TimeoutError)) or (
                    isinstance(status, int) and (status == 429 or status >= 500)
                )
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
                raise ExtractionFailed(
                    "PROVIDER_UNAVAILABLE", calls=call, token_usage=usage
                ) from None
            raw = result["raw"]
            for key in ("input_tokens", "output_tokens", "total_tokens"):
                usage[key] = usage.get(key, 0) + (raw.usage_metadata or {}).get(key, 0)
            try:
                if result.get("parsing_error") or result.get("parsed") is None:
                    raise ValueError("Invalid structured output")
                changes = None
                if source.baseline is not None:
                    patch = LeadPatchV1.model_validate(result["parsed"])
                    changes = tuple(patch.changed_fields)
                    fields = LeadFieldsV1.model_validate(
                        patch.model_dump(exclude={"changed_fields"})
                    )
                else:
                    fields = LeadFieldsV1.model_validate(result["parsed"])
                return ExtractionResult(
                    resolve_follow_up_date(source, fields, changes),
                    raw.response_metadata.get("model_name")
                    or raw.response_metadata.get("model")
                    or self.model_id,
                    usage,
                    call,
                    changes,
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
