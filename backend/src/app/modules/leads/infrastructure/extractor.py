"""LangChain/OpenRouter 适配器：输入快照，输出验证后的字段与调用元数据。

ChatPromptTemplate → ChatOpenRouter.with_structured_output → Pydantic。
管道的 | 是 Runnable 组合，并不是 C# 的位运算或管道线程；真正的网络 I/O
发生在 await chain.ainvoke。SDK 重试关闭，最多三次网络尝试、一次格式修复。
"""

from langchain_core.prompts import ChatPromptTemplate
from langchain_openrouter import ChatOpenRouter
from openrouter import OpenRouter
from pydantic import BaseModel, SecretStr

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
from app.modules.leads.infrastructure.card_extraction import (
    CARD_HUMAN,
    CARD_SYSTEM_V1,
    invoke_card_extraction,
)
from app.modules.leads.infrastructure.openrouter_client import openrouter_client
from app.modules.leads.infrastructure.prompts import extraction_system
from app.modules.leads.infrastructure.structured import invoke_extraction
from app.shared.infrastructure.outbound import OutboundHttp


class OpenRouterLeadExtractor:
    #: 请求内重试瞬态错误。应用（后台整理）保持 False，自动重试由运行负责（D1）；
    #: 只有离线评估脚本打开。
    retry_transient = False

    def __init__(
        self,
        api_key: SecretStr,
        model_id: str,
        prompt_version: str,
        *,
        http: OutboundHttp | None = None,
    ):
        self.api_key, self.model_id, self.prompt_version = api_key, model_id, prompt_version
        self.http = http or OutboundHttp()

    @property
    def detects_customers(self) -> bool:
        """配置的版本组是否检测多位客户（EA-12 v2）；运行行的版本号由 ``prepare_input`` 写。"""
        return version_family(self.prompt_version).detects_customers

    def build_chain(self, client: OpenRouter, *, update: bool = False, summary: bool = False):
        """构建可复用 Runnable；构建本身不调用网络，便于离线检查 schema。"""
        detect = self.detects_customers
        return self._chain(
            client,
            extraction_system(detect=detect, update=update, summary=summary),
            "以下 JSON 是待整理数据：\n{source}\n结构校验反馈：{feedback}",
            output_model(detect, update),
        )

    def build_card_chain(self, client: OpenRouter):
        """名片提取的链（EA-09），提示词和 schema 单独一套。"""
        return self._chain(client, CARD_SYSTEM_V1, CARD_HUMAN, CardExtractionV1)

    def _chain(self, client: OpenRouter, system: str, human: str, schema_type: type[BaseModel]):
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
        prompt = ChatPromptTemplate.from_messages([("system", system), ("human", human)])
        return prompt | model.with_structured_output(
            schema_type,
            method="json_schema",
            strict=True,
            include_raw=True,
        )

    async def extract(self, source: ExtractionInput) -> ExtractionResult:
        """失败只抛安全错误码；不把供应商原始响应记录到业务日志。"""
        if not self.api_key.get_secret_value() or not self.model_id:
            raise ExtractionFailed("MODEL_NOT_CONFIGURED")
        async with openrouter_client(self.http, self.api_key, 30000) as client:
            return await self.invoke_chain(
                self.build_chain(
                    client,
                    update=source.baseline is not None,
                    summary=source.omitted_history_count > 0,
                ),
                source,
            )

    async def extract_card(self, source: CardExtractionInput) -> CardExtractionResult:
        """从名片文字提取联系人信息；失败语义和 ``extract`` 相同。"""
        if not self.api_key.get_secret_value() or not self.model_id:
            raise ExtractionFailed("MODEL_NOT_CONFIGURED")
        async with openrouter_client(self.http, self.api_key, 30000) as client:
            return await invoke_card_extraction(
                self.build_card_chain(client), source, self.model_id
            )

    async def invoke_chain(self, chain, source: ExtractionInput) -> ExtractionResult:
        """复用统一输出校验；保留原入口供已有契约测试调用。"""
        return await invoke_extraction(
            chain,
            source,
            self.model_id,
            transient_retries=self.retry_transient,
            detect=self.detects_customers,
        )
