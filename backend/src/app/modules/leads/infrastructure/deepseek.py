"""DeepSeek 官网直连：JSON mode 配合本地 Pydantic 校验，非服务端严格 schema。

复用现有 httpx，不新增 SDK。密钥只发往固定官网 HTTPS 地址，禁止跨供应商复用。
"""

from app.modules.leads.infrastructure.openai_compatible import OpenAICompatibleAdapter


class DeepSeekAdapter(OpenAICompatibleAdapter):
    """实现 LeadExtractor 和 HistorySummarizer；输入输出与现有 OpenRouter 适配器一致。"""

    endpoint = "https://api.deepseek.com/chat/completions"

    def request_body(self, messages: list[dict], schema: dict, max_tokens: int) -> dict:
        """JSON 请求并关闭思考模式；schema 只在提示词中，服务端不强制。"""
        return {
            "model": self.model_id,
            "messages": messages,
            "response_format": {"type": "json_object"},
            "thinking": {"type": "disabled"},
            "temperature": 0,
            "max_tokens": max_tokens,
            "stream": False,
        }
