"""固定列 Excel；只接受已确认字段，显式文本单元格防止公式执行。

EA-02b 在最后加三列：记录时间（展会当地时间）、展会名称、录入人（PO 2026-12-23：放在“备注”之后）。
列的顺序只在 ``COLUMNS`` 里定义，改顺序只改这里。

记录时间的写法（架构师决定）：
- 第一条记录的 ``captured_at`` 按展会时区换算，**值**截断到分钟（不只是显示到分钟），
  去掉时区后写成真正的日期时间单元格，格式 ``yyyy-mm-dd hh:mm``，在 Excel 里能按时间排序和筛选；
- 不标“时间已校正”（Q13）；客户没有记录时单元格留空；
- 列宽固定为能放下 ``YYYY-MM-DD HH:mm`` 的宽度，不会显示成 ``####``。

.NET 类比：``zoneinfo.ZoneInfo`` 相当于 ``TimeZoneInfo.FindSystemTimeZoneById`` 加 IANA 数据库；
``datetime.astimezone`` 相当于 ``TimeZoneInfo.ConvertTime``，夏令时由时区数据处理。
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from io import BytesIO
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from openpyxl import Workbook
from openpyxl.cell import WriteOnlyCell
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.utils import get_column_letter

from app.modules.leads.application.contracts import ExportRow

logger = logging.getLogger("uvicorn.error")

RECORD_TIME = "record_time"
EXHIBITION_NAME = "exhibition_name"
RECORDER_NAME = "recorder_name"
RECORD_TIME_FORMAT = "yyyy-mm-dd hh:mm"
# "2026-03-12 10:14" 是 16 个字符；留出余量，Excel 的默认字体下也不会显示 ####。
RECORD_TIME_WIDTH = 18

COLUMNS = [
    ("company", "公司"),
    ("contact_name", "联系人"),
    ("country", "国家"),
    ("city", "城市"),
    ("contact_details", "联系方式"),
    ("business_type", "业务类型"),
    ("product", "产品"),
    ("requirements", "需求"),
    ("quantity", "数量"),
    ("moq", "起订量"),
    ("target_price", "目标价格"),
    ("delivery_requirement", "交付要求"),
    ("next_action", "下一步"),
    ("owner_name", "负责人"),
    ("follow_up_date", "跟进日期"),
    ("follow_up_date_raw", "跟进日期原话"),
    ("notes", "备注"),
    (RECORD_TIME, "记录时间（展会当地时间）"),
    (EXHIBITION_NAME, "展会名称"),
    (RECORDER_NAME, "录入人"),
]


def exhibition_zone(timezone: str) -> ZoneInfo:
    """展会时区；写入时已校验 IANA 名，库里仍是非法值时退回 UTC 并记日志，不让导出 500。"""
    try:
        return ZoneInfo(timezone)
    except (ZoneInfoNotFoundError, ValueError):
        logger.warning("export_invalid_timezone fallback=UTC")
        return ZoneInfo("UTC")


def local_minute(moment: datetime | None, zone: ZoneInfo) -> datetime | None:
    """换算到展会时区，截断到分钟（不四舍五入），去掉时区信息（Excel 单元格不存时区）。"""
    if moment is None:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    return moment.astimezone(zone).replace(second=0, microsecond=0, tzinfo=None)


def text_cell(sheet, value: str | None) -> WriteOnlyCell:
    cell = WriteOnlyCell(sheet, value=ILLEGAL_CHARACTERS_RE.sub("", value or ""))
    cell.data_type = "s"  # 包括以 =、+、-、@ 开头的外部文本，绝不生成公式。
    return cell


def export_workbook(rows: list[ExportRow], timezone: str = "UTC") -> bytes:
    workbook = Workbook(write_only=True)
    sheet = workbook.create_sheet("已确认客户")
    keys = [key for key, _ in COLUMNS]
    # 只写模式下列宽要在写第一行之前设置。
    letter = get_column_letter(keys.index(RECORD_TIME) + 1)
    sheet.column_dimensions[letter].width = RECORD_TIME_WIDTH
    sheet.append([label for _, label in COLUMNS])
    zone = exhibition_zone(timezone)
    for row in rows:
        cells = []
        for key in keys:
            if key == RECORD_TIME:
                cell = WriteOnlyCell(sheet, value=local_minute(row.record_time, zone))
                cell.number_format = RECORD_TIME_FORMAT
            elif key == EXHIBITION_NAME:
                cell = text_cell(sheet, row.exhibition_name)
            elif key == RECORDER_NAME:
                cell = text_cell(sheet, row.recorder_name)
            else:
                cell = text_cell(sheet, row.fields[key])
            cells.append(cell)
        sheet.append(cells)
    stream = BytesIO()
    workbook.save(stream)
    return stream.getvalue()
