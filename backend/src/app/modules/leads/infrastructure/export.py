"""固定列 Excel；只接受已确认字段，显式文本单元格防止公式执行。"""

from io import BytesIO

from openpyxl import Workbook
from openpyxl.cell import WriteOnlyCell
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE

from app.modules.leads.application.contracts import LeadFieldsV1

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
]


def export_workbook(rows: list[dict]) -> bytes:
    workbook = Workbook(write_only=True)
    sheet = workbook.create_sheet("已确认客户")
    sheet.append([label for _, label in COLUMNS])
    for row in rows:
        data = LeadFieldsV1.model_validate(row).model_dump(mode="json")
        cells = []
        for key, _ in COLUMNS:
            value = data[key]
            cell = WriteOnlyCell(sheet, value=ILLEGAL_CHARACTERS_RE.sub("", value or ""))
            cell.data_type = "s"  # 包括以 =、+、-、@ 开头的外部文本，绝不生成公式。
            cells.append(cell)
        sheet.append(cells)
    stream = BytesIO()
    workbook.save(stream)
    return stream.getvalue()
