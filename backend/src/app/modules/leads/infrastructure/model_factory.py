"""启动时按配置装配模型端口，类似 .NET 在 Program.cs 选择 DI 实现。

显式选择供应商，失败不跨供应商回退；摘要沿用同一供应商，模型可单独指定。
"""

from app.modules.leads.application.contracts import LeadExtractor
from app.modules.leads.application.summaries import HistorySummarizer
from app.modules.leads.infrastructure.dashscope import DEFAULT_DASHSCOPE_MODEL, DashScopeAdapter
from app.modules.leads.infrastructure.deepseek import DeepSeekAdapter
from app.modules.leads.infrastructure.extractor import OpenRouterLeadExtractor
from app.modules.leads.infrastructure.ollama import OllamaAdapter
from app.modules.leads.infrastructure.summarizer import OpenRouterHistorySummarizer
from app.shared.infrastructure.config import Settings

# 只有百炼有默认模型（成本最低的 qwen-flash）；其余供应商仍要求显式 EXTRACTION_MODEL。
_DEFAULT_MODELS = {"dashscope": DEFAULT_DASHSCOPE_MODEL}


def extraction_model(settings: Settings) -> str:
    """返回实际使用的提取模型：显式配置优先，否则取供应商默认值（可能为空）。"""
    return settings.extraction_model or _DEFAULT_MODELS.get(settings.ai_provider, "")


def model_configured(settings: Settings) -> bool:
    """仅检查所选供应商必填项，不联网验证余额或模型存在性。"""
    if not extraction_model(settings):
        return False
    if settings.ai_provider == "ollama":
        return True
    # 只读取所选供应商的密钥字段，例如 dashscope -> dashscope_api_key。
    key = getattr(settings, f"{settings.ai_provider}_api_key")
    return bool(key.get_secret_value())


def create_models(settings: Settings) -> tuple[LeadExtractor, HistorySummarizer]:
    """创建无网络副作用的独立实例；不缓存密钥，不把配置写进业务快照。"""
    model = extraction_model(settings)
    summary = settings.summary_model or model
    if settings.ai_provider == "dashscope":
        key, url = settings.dashscope_api_key, settings.dashscope_base_url
        return (
            DashScopeAdapter(key, model, settings.prompt_version, base_url=url),
            DashScopeAdapter(key, summary, base_url=url),
        )
    if settings.ai_provider == "deepseek":
        return (
            DeepSeekAdapter(settings.deepseek_api_key, model, settings.prompt_version),
            DeepSeekAdapter(settings.deepseek_api_key, summary),
        )
    if settings.ai_provider == "ollama":
        return (
            OllamaAdapter(
                settings.ollama_base_url, model, settings.prompt_version, settings.ollama_num_ctx
            ),
            OllamaAdapter(settings.ollama_base_url, summary, num_ctx=settings.ollama_num_ctx),
        )
    return (
        OpenRouterLeadExtractor(settings.openrouter_api_key, model, settings.prompt_version),
        OpenRouterHistorySummarizer(settings.openrouter_api_key, summary),
    )
