"""OpenAI 兼容 Chat Completions 的公共 HTTP 部分，供 DeepSeek 与百炼复用。

只负责：Bearer 鉴权、POST /chat/completions、把 choices/usage 转成统一四元组。
各供应商差异（端点、response_format、思考开关）由子类的 request_body 提供。
类似 .NET 中抽象基类实现模板方法（Template Method）；Python 没有 abstract 关键字强制，
这里沿用父类 raise NotImplementedError 的约定，测试覆盖每个子类。
"""

import httpx
from pydantic import SecretStr

from app.modules.leads.infrastructure.json_model import JsonModelAdapter, post_json


class OpenAICompatibleAdapter(JsonModelAdapter):
    """持有单一供应商密钥；密钥只发往 endpoint，不跨供应商复用。

    失败语义沿用 JsonModelAdapter/structured：非 2xx 变成 ProviderHTTPError，
    429/5xx/网络错误有界重试，其余直接 PROVIDER_UNAVAILABLE，不泄露响应正文。
    """

    def __init__(
        self,
        api_key: SecretStr,
        model_id: str,
        prompt_version: str = "lead-extraction-v1",
    ):
        super().__init__(model_id, prompt_version)
        self.api_key = api_key

    @property
    def endpoint(self) -> str:
        """子类返回完整 HTTPS 端点。"""
        raise NotImplementedError

    def configured(self) -> bool:
        return super().configured() and bool(self.api_key.get_secret_value())

    def request_body(self, messages: list[dict], schema: dict, max_tokens: int) -> dict:
        """子类返回供应商请求体；必须关闭流式输出。"""
        raise NotImplementedError

    async def complete(
        self, client: httpx.AsyncClient, messages: list[dict], schema: dict, max_tokens: int
    ) -> tuple[str, str, dict, bool]:
        """一次 HTTP；finish_reason 不是 stop（如 length 截断）视为不完整，交给修复流程。"""
        data = await post_json(
            client,
            self.endpoint,
            self.request_body(messages, schema, max_tokens),
            {"Authorization": f"Bearer {self.api_key.get_secret_value()}"},
        )
        choice = data["choices"][0]
        usage = data.get("usage") or {}
        counts = {
            "input_tokens": usage.get("prompt_tokens", 0),
            "output_tokens": usage.get("completion_tokens", 0),
        }
        counts["total_tokens"] = counts["input_tokens"] + counts["output_tokens"]
        return (
            choice["message"].get("content") or "",
            data.get("model") or self.model_id,
            counts,
            choice.get("finish_reason") == "stop",
        )
