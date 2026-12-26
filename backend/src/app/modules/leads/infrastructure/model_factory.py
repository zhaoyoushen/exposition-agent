"""启动时按配置装配模型端口，类似 .NET 在 Program.cs 选择 DI 实现。

显式选择供应商，失败不跨供应商回退；摘要沿用同一供应商，模型可单独指定。
"""

from app.modules.leads.application.contracts import LeadExtractor
from app.modules.leads.application.followup_email import EmailWriter
from app.modules.leads.application.summaries import HistorySummarizer
from app.modules.leads.infrastructure.deepseek import DeepSeekAdapter
from app.modules.leads.infrastructure.email_writer import JsonEmailWriter, OpenRouterEmailWriter
from app.modules.leads.infrastructure.extractor import OpenRouterLeadExtractor
from app.modules.leads.infrastructure.ollama import OllamaAdapter
from app.modules.leads.infrastructure.summarizer import OpenRouterHistorySummarizer
from app.shared.infrastructure.config import Settings
from app.shared.infrastructure.outbound import OutboundHttp


def model_configured(settings: Settings) -> bool:
    """仅检查所选供应商必填项，不联网验证余额或模型存在性。"""
    key = {"openrouter": settings.openrouter_api_key, "deepseek": settings.deepseek_api_key}
    return bool(settings.extraction_model) and (
        settings.ai_provider == "ollama" or bool(key[settings.ai_provider].get_secret_value())
    )


def create_models(
    settings: Settings, http: OutboundHttp | None = None
) -> tuple[LeadExtractor, HistorySummarizer]:
    """创建无网络副作用的独立实例；不缓存密钥，不把配置写进业务快照。

    ``http`` 省略时（离线脚本）按同一份配置建一个工厂，代理规则和 API 相同。
    """
    http = http or OutboundHttp(settings.provider_http_proxy)
    model, summary = settings.extraction_model, settings.summary_model or settings.extraction_model
    if settings.ai_provider == "deepseek":
        return (
            DeepSeekAdapter(settings.deepseek_api_key, model, settings.prompt_version, http=http),
            DeepSeekAdapter(settings.deepseek_api_key, summary, http=http),
        )
    if settings.ai_provider == "ollama":
        return (
            OllamaAdapter(
                settings.ollama_base_url,
                model,
                settings.prompt_version,
                settings.ollama_num_ctx,
                http=http,
            ),
            OllamaAdapter(
                settings.ollama_base_url, summary, num_ctx=settings.ollama_num_ctx, http=http
            ),
        )
    return (
        OpenRouterLeadExtractor(
            settings.openrouter_api_key, model, settings.prompt_version, http=http
        ),
        OpenRouterHistorySummarizer(settings.openrouter_api_key, summary, http=http),
    )


def create_email_writer(settings: Settings, http: OutboundHttp | None = None) -> EmailWriter:
    """跟进邮件（EA-10）：同一供应商、同一模型（``EXTRACTION_MODEL``），单独一个对象，方便测试替换。

    ``http`` 和 ``create_models`` 的规则相同。
    """
    http = http or OutboundHttp(settings.provider_http_proxy)
    model = settings.extraction_model
    if settings.ai_provider == "deepseek":
        return JsonEmailWriter(DeepSeekAdapter(settings.deepseek_api_key, model, http=http))
    if settings.ai_provider == "ollama":
        return JsonEmailWriter(
            OllamaAdapter(
                settings.ollama_base_url, model, num_ctx=settings.ollama_num_ctx, http=http
            )
        )
    return OpenRouterEmailWriter(settings.openrouter_api_key, model, http=http)
