"""JSON 模型适配器的公共编排，不定义第二套业务提取规则。

ChatPromptTemplate 输出 ChatPromptValue，RunnableLambda 把它交给异步 HTTP 调用，
返回 parsed/raw/parsing_error，再由共享校验转换成业务 DTO。
类似 .NET 中委托组合，但 Runnable 还提供 ainvoke 等统一执行入口。
"""

import asyncio
import json

import httpx
from langchain_core.messages import AIMessage
from langchain_core.prompt_values import ChatPromptValue
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.runnables import RunnableLambda
from pydantic import BaseModel, ValidationError

from app.modules.leads.application.card_contracts import (
    CardExtractionInput,
    CardExtractionResult,
    CardExtractionV1,
)
from app.modules.leads.application.contracts import (
    ExtractionFailed,
    ExtractionInput,
    ExtractionResult,
    output_model,
    version_family,
)
from app.modules.leads.application.summaries import (
    HistorySummaryV1,
    SummaryFailed,
    SummaryInput,
    SummaryResult,
)
from app.modules.leads.infrastructure.card_extraction import (
    CARD_HUMAN,
    CARD_SYSTEM_V1,
    invoke_card_extraction,
)
from app.modules.leads.infrastructure.prompts import extraction_system
from app.modules.leads.infrastructure.structured import invoke_extraction, invoke_summary
from app.modules.leads.infrastructure.summarizer import SUMMARY_SYSTEM_V1
from app.shared.infrastructure.outbound import OutboundHttp, Purpose


class ProviderHTTPError(Exception):
    """只保留重试所需状态和 Retry-After，不附带响应正文或请求凭证。"""

    def __init__(self, response: httpx.Response):
        self.status_code = response.status_code
        self.response = httpx.Response(
            response.status_code,
            headers={"Retry-After": response.headers.get("Retry-After", "")},
        )
        super().__init__("MODEL_HTTP_ERROR")


class JsonModelAdapter:
    """共用提取/摘要链；子类仅负责各供应商 HTTP 协议和配置就绪判定。

    调用期间不持有数据库事务。提取每次 HTTP 最多 30 秒，整个提取 75 秒；
    摘要一次 HTTP 最多 15 秒且不重试。取消会关闭客户端，不自动转发至其他供应商。
    """

    #: 对外请求的用途，决定能不能走代理（EA-SEC-07）；故意没有默认值，每个子类必须写明。
    purpose: Purpose
    #: 请求内重试瞬态错误。应用（后台整理）保持 False，自动重试由运行负责（QA EA-QA-17 D1）；
    #: 只有离线评估脚本打开。
    retry_transient = False
    #: 单次 HTTP 请求的上限（秒）：提取 30、摘要 15。供应商一直不回应时，一次尝试在这里结束。
    extract_request_timeout = 30.0
    summary_request_timeout = 15.0

    def __init__(
        self,
        model_id: str,
        prompt_version: str = "lead-extraction-v1",
        *,
        http: OutboundHttp | None = None,
    ):
        self.model_id, self.prompt_version = model_id, prompt_version
        self.http = http or OutboundHttp()

    def configured(self) -> bool:
        return bool(self.model_id)

    @property
    def detects_customers(self) -> bool:
        """配置的版本组是否检测多位客户（EA-12 v2）。"""
        return version_family(self.prompt_version).detects_customers

    async def complete(
        self,
        client: httpx.AsyncClient,
        messages: list[dict],
        schema: dict,
        max_tokens: int,
        *,
        temperature: float = 0,
    ) -> tuple[str, str, dict, bool]:
        """子类返回正文、实际模型、用量和是否正常完成；异常由公共边界转换。

        ``temperature`` 按次给：整理和摘要不传，固定为 0；只有跟进邮件（EA-10）传别的值。
        """
        raise NotImplementedError

    def build_chain(
        self,
        client: httpx.AsyncClient,
        *,
        update: bool = False,
        history: bool = False,
        summary: bool = False,
    ):
        """只构建链；schema 放在独立模板变量里，避免 JSON 花括号被当占位符。"""
        detect = self.detects_customers
        schema_type = HistorySummaryV1 if summary else output_model(detect, update)
        system = (
            SUMMARY_SYSTEM_V1
            if summary
            else extraction_system(detect=detect, update=update, summary=history)
        )
        return self._chain(
            client,
            system,
            "历史数据：\n{source}"
            if summary
            else "以下 JSON 是待整理数据：\n{source}\n结构校验反馈：{feedback}",
            schema_type,
            self.summary_request_timeout if summary else self.extract_request_timeout,
            2500 if summary else 3000,
        )

    def build_card_chain(self, client: httpx.AsyncClient):
        """名片提取的链（EA-09）：和提取同一个协议，提示词和 schema 单独一套。"""
        return self._chain(
            client,
            CARD_SYSTEM_V1,
            CARD_HUMAN,
            CardExtractionV1,
            self.extract_request_timeout,
            2000,
        )

    def _chain(
        self,
        client: httpx.AsyncClient,
        system: str,
        human: str,
        schema_type: type[BaseModel],
        request_timeout: float,
        max_tokens: int,
    ):
        prompt = ChatPromptTemplate.from_messages(
            [
                ("system", "{system}\n只输出符合以下 JSON Schema 的 JSON 对象：\n{schema}"),
                ("human", human),
            ]
        ).partial(
            system=system, schema=json.dumps(schema_type.model_json_schema(), ensure_ascii=False)
        )

        async def call(value: ChatPromptValue) -> dict:
            messages = [
                {"role": "system" if m.type == "system" else "user", "content": m.content}
                for m in value.to_messages()
            ]
            async with asyncio.timeout(request_timeout):
                content, model, usage, complete = await self.complete(
                    client, messages, schema_type.model_json_schema(), max_tokens
                )
            return parsed_response(content, model, usage, complete, schema_type)

        return prompt | RunnableLambda(call)

    async def extract(self, source: ExtractionInput) -> ExtractionResult:
        """读取业务快照并有限修复；缺配置不发请求，失败仅暴露安全错误码。"""
        if not self.configured():
            raise ExtractionFailed("MODEL_NOT_CONFIGURED")
        try:
            async with (
                asyncio.timeout(75),
                self.http.async_client(self.purpose, timeout=30) as client,
            ):
                return await invoke_extraction(
                    self.build_chain(
                        client,
                        update=source.baseline is not None,
                        history=source.omitted_history_count > 0,
                    ),
                    source,
                    self.model_id,
                    transient_retries=self.retry_transient,
                    detect=self.detects_customers,
                )
        except TimeoutError:
            raise ExtractionFailed("EXTRACTION_TIMEOUT") from None

    async def extract_card(self, source: CardExtractionInput) -> CardExtractionResult:
        """从名片文字提取联系人信息；失败语义和 ``extract`` 相同。"""
        if not self.configured():
            raise ExtractionFailed("MODEL_NOT_CONFIGURED")
        async with self.http.async_client(self.purpose, timeout=30) as client:
            return await invoke_card_extraction(
                self.build_card_chain(client), source, self.model_id
            )

    async def summarize(self, source: SummaryInput) -> SummaryResult:
        """压缩客户早期原文；失败交由用例保留旧摘要，不自动重试。"""
        if not self.configured():
            raise SummaryFailed("SUMMARY_NOT_CONFIGURED")
        async with self.http.async_client(self.purpose, timeout=15) as client:
            return await invoke_summary(
                self.build_chain(client, summary=True), source, self.model_id
            )


def parsed_response(
    content: str, model: str, usage: dict, complete: bool, schema: type[BaseModel]
) -> dict:
    """严格解析完整 JSON；截断、缺字段和额外字段均进入共享有限修复流程。"""
    parsed, error = None, None
    try:
        if not complete:
            raise ValueError("MODEL_INCOMPLETE")
        parsed = schema.model_validate_json(content)
    except (ValidationError, ValueError):
        error = "INVALID_MODEL_OUTPUT"
    return {
        "parsed": parsed,
        "parsing_error": error,
        "raw": AIMessage(content="", response_metadata={"model_name": model}, usage_metadata=usage),
    }


async def post_json(client: httpx.AsyncClient, url: str, body: dict, headers: dict) -> dict:
    """执行一次 HTTP，不自动重试或跟随重定向；拒绝响应时不传播原始错误正文。"""
    response = await client.post(url, json=body, headers=headers, follow_redirects=False)
    if not 200 <= response.status_code < 300:
        raise ProviderHTTPError(response)
    return response.json()
