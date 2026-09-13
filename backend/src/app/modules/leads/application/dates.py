"""按原文录入时刻解析有限的相对日期，不读取系统当前时间或调用模型。"""

import re
from datetime import timedelta
from zoneinfo import ZoneInfo

from app.modules.leads.application.contracts import ExtractionInput, LeadFieldsV1

DAY_OFFSETS = {
    "今天": 0,
    "明天": 1,
    "后天": 2,
    "昨天": -1,
    "today": 0,
    "tomorrow": 1,
    "the day after tomorrow": 2,
    "yesterday": -1,
}


def resolve_follow_up_date(
    source: ExtractionInput,
    fields: LeadFieldsV1,
    changed_fields: tuple[str, ...] | None,
) -> LeadFieldsV1:
    """修正模型已选定的简单日期短语，返回新候选对象；仍须人工确认。

    仅处理完整匹配的原话且原话确实出现在本条输入中的情况；不扫描原文猜测
    哪个日期是跟进日期。增量更新必须同时声明日期和原话变更，避免改动旧字段。
    否定、条件和多个日期之间的选择仍由模型理解；复杂短语保持模型候选值。
    无时区的时间戳拒绝处理，避免隐式采用服务器本地时区；无数据库副作用。
    """
    if source.baseline is not None and not {"follow_up_date", "follow_up_date_raw"}.issubset(
        changed_fields or ()
    ):
        return fields
    raw = fields.follow_up_date_raw
    if raw is None or fields.follow_up_date is None:
        return fields
    phrase = raw.casefold()
    if phrase not in DAY_OFFSETS or phrase not in source.content.casefold():
        return fields
    if phrase.isascii() and not re.search(
        rf"(?<!\w){re.escape(phrase)}(?!\w)", source.content.casefold()
    ):
        return fields
    if source.recorded_at.utcoffset() is None:
        raise ValueError("recorded_at must include a timezone")
    local_date = source.recorded_at.astimezone(ZoneInfo(source.timezone)).date()
    # 先转换到展会日历日期再加天数，避免用 UTC 日期跨过当地午夜。
    return fields.model_copy(
        update={"follow_up_date": local_date + timedelta(days=DAY_OFFSETS[phrase])}
    )
