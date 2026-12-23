"""阿里云百炼（DashScope）OpenAI 兼容模式文本模型，默认 qwen-flash。

使用 response_format=json_schema（strict）让服务端按 Pydantic 生成的 schema 约束输出；
服务端约束只减少格式错误，最终仍以本地 Pydantic 校验为准，失败走共享有限修复。
密钥 DASHSCOPE_API_KEY 与转写共用；地域由 base_url 决定（北京默认，新加坡需对应地域的 Key）。
"""

import re

from pydantic import SecretStr

from app.modules.leads.infrastructure.openai_compatible import OpenAICompatibleAdapter

DASHSCOPE_BEIJING_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1"
DEFAULT_DASHSCOPE_MODEL = "qwen-flash"


class DashScopeAdapter(OpenAICompatibleAdapter):
    """实现 LeadExtractor 和 HistorySummarizer；只把密钥发往配置的百炼 HTTPS 地址。"""

    def __init__(
        self,
        api_key: SecretStr,
        model_id: str,
        prompt_version: str = "lead-extraction-v1",
        base_url: str = DASHSCOPE_BEIJING_BASE_URL,
    ):
        super().__init__(api_key, model_id, prompt_version)
        self.base_url = base_url.rstrip("/")

    @property
    def endpoint(self) -> str:
        return f"{self.base_url}/chat/completions"

    def request_body(self, messages: list[dict], schema: dict, max_tokens: int) -> dict:
        """json_schema 结构化输出要求非思考模式，因此显式 enable_thinking=False。

        name 取 schema 标题（如 LeadFieldsV1），只允许字母数字下划线连字符。
        """
        name = re.sub(r"[^A-Za-z0-9_-]", "_", schema.get("title") or "output")[:64]
        return {
            "model": self.model_id,
            "messages": messages,
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": name, "strict": True, "schema": schema},
            },
            "enable_thinking": False,
            "temperature": 0,
            "max_tokens": max_tokens,
            "stream": False,
        }
