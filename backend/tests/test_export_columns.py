"""EA-02b：Excel 最后三列（记录时间、展会名称、录入人）的纯单元测试，不需要数据库。

覆盖：列顺序与表头、记录时间是真正的日期单元格且值截断到分钟、按展会时区换算（含夏令时切换前后）、
列宽、没有记录时留空、名字以 = 开头仍是文本、库里的时区非法时退回 UTC。
"""

from datetime import UTC, datetime
from io import BytesIO

from openpyxl import load_workbook

from app.modules.leads.application.contracts import ExportRow, LeadFieldsV1
from app.modules.leads.infrastructure.export import (
    COLUMNS,
    RECORD_TIME_FORMAT,
    RECORD_TIME_WIDTH,
    export_workbook,
    local_minute,
)

FIELDS = {
    **dict.fromkeys(LeadFieldsV1.model_fields),
    "company": "Nordlicht Haushalt",
    "notes": "备注",
}


def sheet_for(rows, timezone="Europe/Berlin"):
    return load_workbook(BytesIO(export_workbook(rows, timezone))).active


def test_three_columns_come_last_in_order():
    labels = [label for _, label in COLUMNS]
    assert labels[-4:] == ["备注", "记录时间（展会当地时间）", "展会名称", "录入人"]
    sheet = sheet_for([])
    assert [cell.value for cell in sheet[1]] == labels


def test_record_time_is_a_date_cell_truncated_to_the_minute_in_exhibition_time():
    moment = datetime(2026, 3, 12, 9, 14, 59, 999_000, tzinfo=UTC)  # 柏林 10:14:59.999
    sheet = sheet_for([ExportRow(FIELDS, moment, "春季家居展", "王小雨")])
    cell = sheet["R2"]
    assert cell.value == datetime(2026, 3, 12, 10, 14)  # 值本身截断，不是四舍五入到 10:15
    assert cell.is_date and cell.number_format == RECORD_TIME_FORMAT
    assert sheet.column_dimensions["R"].width == RECORD_TIME_WIDTH
    assert sheet["S2"].value == "春季家居展" and sheet["T2"].value == "王小雨"


def test_daylight_saving_switch_uses_the_offset_of_each_moment():
    berlin_before = datetime(2026, 3, 29, 0, 30, tzinfo=UTC)  # CET +1 → 01:30
    berlin_after = datetime(2026, 3, 29, 1, 30, tzinfo=UTC)  # CEST +2 → 03:30
    rows = [ExportRow(FIELDS, berlin_before, "展", "A"), ExportRow(FIELDS, berlin_after, "展", "B")]
    sheet = sheet_for(rows)
    assert sheet["R2"].value == datetime(2026, 3, 29, 1, 30)
    assert sheet["R3"].value == datetime(2026, 3, 29, 3, 30)


def test_no_record_leaves_the_cell_empty_and_names_stay_text():
    sheet = sheet_for([ExportRow(FIELDS, None, "=1+1", "@王小雨")])
    assert sheet["R2"].value is None
    assert sheet["S2"].data_type == "s" and sheet["S2"].value == "=1+1"
    assert sheet["T2"].data_type == "s" and sheet["T2"].value == "@王小雨"


def test_invalid_stored_timezone_falls_back_to_utc():
    moment = datetime(2026, 3, 12, 9, 14, tzinfo=UTC)
    assert sheet_for([ExportRow(FIELDS, moment, "展", "A")], "Not/AZone")["R2"].value == (
        datetime(2026, 3, 12, 9, 14)
    )


def test_local_minute_handles_none():
    from zoneinfo import ZoneInfo

    assert local_minute(None, ZoneInfo("UTC")) is None
