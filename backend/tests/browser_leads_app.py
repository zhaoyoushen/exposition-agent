"""仅供 Playwright 独立测试进程的 AI 替身。正式 app.main 不导入此文件。

账号、API、PostgreSQL、草稿和 Excel 仍为真实实现；这里的固定字段不代表模型验收。
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from app.main import create_app  # noqa: E402
from app.modules.leads.application.contracts import (  # noqa: E402
    ExtractionFailed,
    ExtractionResult,
    LeadFieldsV1,
)


class BrowserExtractor:
    model_id = "playwright-test-double"
    prompt_version = "lead-extraction-v1"

    async def extract(self, source):
        if "失败测试" in source.content:
            raise ExtractionFailed("MODEL_NOT_CONFIGURED")
        if source.baseline is not None:
            fields = dict.fromkeys(LeadFieldsV1.model_fields)
            fields["quantity"] = "800 个"
            return ExtractionResult(
                LeadFieldsV1.model_validate(fields), self.model_id, {}, 1, ("quantity",)
            )
        fields = dict.fromkeys(LeadFieldsV1.model_fields)
        fields.update(contact_name="John", country="法国", product="棉布袋", quantity="500 个")
        return ExtractionResult(LeadFieldsV1.model_validate(fields), self.model_id, {}, 1)


app = create_app()
app.state.extractor = BrowserExtractor()
