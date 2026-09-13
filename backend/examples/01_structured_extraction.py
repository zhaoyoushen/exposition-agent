"""调用真实 OpenRouter 的学习入口；直接复用业务适配器和 schema。

在 backend/ 执行 python examples/01_structured_extraction.py。
缺配置退出，不使用假结果；实际调用会消耗供应商额度。
"""

import asyncio
import sys
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from app.modules.leads.application.contracts import ExtractionFailed, ExtractionInput  # noqa: E402
from app.modules.leads.infrastructure.extractor import OpenRouterLeadExtractor  # noqa: E402
from app.shared.infrastructure.config import Settings  # noqa: E402


async def main() -> int:
    settings = Settings()
    if not settings.openrouter_api_key.get_secret_value() or not settings.extraction_model:
        print("请先在 backend/.env 配置 OPENROUTER_API_KEY 和 EXTRACTION_MODEL；未调用模型。")
        return 2
    extractor = OpenRouterLeadExtractor(
        settings.openrouter_api_key, settings.extraction_model, settings.prompt_version
    )
    source = ExtractionInput(
        content=(
            "刚才这个客户叫 John，是法国 Lyon 的，主要做礼品批发，对我们的 organic cotton "
            "tote bag 感兴趣，预计每款 500 个，MOQ 300 他可以接受。他想要两个没有 logo "
            "的样品，回去以后 Marie 负责联系，下周二之前给他发 catalogue 和报价。"
        ),
        recorded_at=datetime(2026, 9, 12, 10, tzinfo=UTC),
        timezone="Europe/Paris",
        exhibition_name="学习示例展",
        company_background="我们生产环保购物袋。",
        product_glossary="organic cotton tote bag：有机棉手提袋",
    )
    try:
        async with asyncio.timeout(75):
            result = await extractor.extract(source)
    except (ExtractionFailed, TimeoutError) as exc:
        print(f"提取未完成：{getattr(exc, 'code', 'EXTRACTION_TIMEOUT')}；请检查配置后重试。")
        return 1
    print(result.fields.model_dump_json(indent=2))
    print(f"model={result.model_id}, calls={result.calls}, tokens={result.token_usage}")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
