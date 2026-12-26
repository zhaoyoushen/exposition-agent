"""DeepSeek 官网直连：JSON mode 配合本地 Pydantic 校验，非服务端严格 schema。

复用现有 httpx，不新增 SDK。密钥只发往固定官网 HTTPS 地址，禁止跨供应商复用。
"""

import httpx
from pydantic import SecretStr

from app.modules.leads.infrastructure.json_model import JsonModelAdapter, post_json
from app.shared.infrastructure.outbound import OutboundHttp, Purpose

_ENDPOINT = "https://api.deepseek.com/chat/completions"


class DeepSeekAdapter(JsonModelAdapter):
    """实现 LeadExtractor 和 HistorySummarizer；输入输出与现有 OpenRouter 适配器一致。"""

    purpose = Purpose.PROVIDER

    def __init__(
        self,
        api_key: SecretStr,
        model_id: str,
        prompt_version: str = "lead-extraction-v1",
        *,
        http: OutboundHttp | None = None,
    ):
        super().__init__(model_id, prompt_version, http=http)
        self.api_key = api_key

    def configured(self) -> bool:
        return super().configured() and bool(self.api_key.get_secret_value())

    async def complete(
        self,
        client: httpx.AsyncClient,
        messages: list[dict],
        schema: dict,
        max_tokens: int,
        *,
        temperature: float = 0,
    ) -> tuple[str, str, dict, bool]:
        """发送 JSON 请求并关闭思考模式；原始供应商错误不离开共享安全边界。"""
        data = await post_json(
            client,
            _ENDPOINT,
            {
                "model": self.model_id,
                "messages": messages,
                "response_format": {"type": "json_object"},
                "thinking": {"type": "disabled"},
                "temperature": temperature,
                "max_tokens": max_tokens,
                "stream": False,
            },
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
