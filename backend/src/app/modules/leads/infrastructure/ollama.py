"""Ollama 原生 /api/chat：本地 JSON Schema 生成，模型和服务需事先安装启动。"""

import httpx

from app.modules.leads.infrastructure.json_model import JsonModelAdapter, post_json
from app.shared.infrastructure.outbound import OutboundHttp, Purpose


class OllamaAdapter(JsonModelAdapter):
    """不下载模型、不传云端密钥；上下文窗口显式配置，硬件不足时可能超时。"""

    purpose = Purpose.OWN_SERVER  # 自己的服务器：永远不走代理

    def __init__(
        self,
        base_url: str,
        model_id: str,
        prompt_version: str = "lead-extraction-v1",
        num_ctx: int = 16384,
        *,
        http: OutboundHttp | None = None,
    ):
        super().__init__(model_id, prompt_version, http=http)
        self.base_url, self.num_ctx = base_url.rstrip("/"), num_ctx

    async def complete(
        self,
        client: httpx.AsyncClient,
        messages: list[dict],
        schema: dict,
        max_tokens: int,
        *,
        temperature: float = 0,
    ) -> tuple[str, str, dict, bool]:
        """schema 约束生成格式，但不能保证事实；关闭流式/思考，统一返回 token 计数。"""
        data = await post_json(
            client,
            f"{self.base_url}/api/chat",
            {
                "model": self.model_id,
                "messages": messages,
                "format": generation_schema(schema),
                "stream": False,
                "think": False,
                "options": {
                    "temperature": temperature,
                    "num_predict": max_tokens,
                    "num_ctx": self.num_ctx,
                },
            },
            {},
        )
        counts = {
            "input_tokens": data.get("prompt_eval_count", 0),
            "output_tokens": data.get("eval_count", 0),
        }
        counts["total_tokens"] = counts["input_tokens"] + counts["output_tokens"]
        return (
            data["message"].get("content") or "",
            data.get("model") or self.model_id,
            counts,
            data.get("done") is True and data.get("done_reason") == "stop",
        )


def generation_schema(value):
    """简化生成语法，完整契约仍留在提示词和 Pydantic 校验中。

    本机 Ollama 0.34.0 无法编译当前字段 schema 的语法。生成侧仅约束对象、
    必填项、类型、null 和枚举；长度/日期留给后端校验，避免巨大字符串语法展开。
    不修改原 schema，DeepSeek/OpenRouter 不受此兼容处理影响。
    """
    if isinstance(value, dict):
        return {
            key: generation_schema(item)
            for key, item in value.items()
            if key not in {"maxLength", "minLength", "format", "title", "description"}
        }
    if isinstance(value, list):
        return [generation_schema(item) for item in value]
    return value
