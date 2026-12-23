"""EA-02b：客户行的录入人和记录时间、Excel 最后三列（真实 Auth、真实 app_runtime、真实 xlsx）。

规则（PO 2026-12-23，架构师要求）：
- 客户行的“录入人”和“记录时间”都来自客户会话里 sequence 最小的那条记录（同一个 SQL 片段）；
  没有记录时录入人退回客户创建人，记录时间为空；
- 显示名是当前名字（Q12）；Excel 不标“时间已校正”（Q13）；
- 权限不跟随显示的录入人：删除客户仍看 leads.created_by 或管理员。

对应架构师列出的 5 项：第二个成员补记不改录入人；删第一条后两者一起移到下一条；
删光后退回创建人、时间为空；管理员把被移除成员的随手记分配给新客户；列表和 Excel 一致。
"""

import os
from datetime import UTC, datetime, timedelta
from io import BytesIO
from zoneinfo import ZoneInfo

import pytest
from openpyxl import load_workbook
from test_team_permissions import env  # noqa: F401
from test_workspace_integration import local_users  # noqa: F401

from app.modules.leads.infrastructure.export import COLUMNS, local_minute

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")

LABELS = [label for _, label in COLUMNS]
NOTES_COL = LABELS.index("备注")
TIME_COL = LABELS.index("记录时间（展会当地时间）")
FAIR_COL = LABELS.index("展会名称")
RECORDER_COL = LABELS.index("录入人")


def rename(api, user, name):
    api("PATCH", "/profile", user, {"name": name, "email_signature": ""})


def confirmed(api, user, fair_id, content):
    """建客户、记一条、整理并确认；替身模型把原文写进“备注”，用来在 Excel 里找到这一行。"""
    lead = api.lead(user, fair_id)
    message = api.message(user, lead["conversation_id"], content)
    api.process(user, message["id"])
    draft = api("GET", f"/leads/{lead['id']}", user)["draft"]
    api("POST", f"/lead-drafts/{draft['id']}/confirm", user, {"revision": 1, "base_version": 0})
    return lead, message


def list_row(api, user, fair_id, lead_id):
    page = api("GET", f"/exhibitions/{fair_id}/leads?limit=100", user)
    return page, next(item for item in page["items"] if item["id"] == lead_id)


def excel_row(api, user, fair_id, notes):
    content = api("GET", f"/exhibitions/{fair_id}/export.xlsx", user)
    sheet = load_workbook(BytesIO(content)).active
    assert [cell.value for cell in sheet[1]] == LABELS
    rows = [[cell.value for cell in row] for row in sheet.iter_rows(min_row=2)]
    return next(row for row in rows if row[NOTES_COL] == notes)


def assert_list_matches_excel(api, user, fair, lead_id, notes):
    """第 5 项：同一客户在列表和 Excel 里的录入人、记录时间一致（Excel 按展会时区、截断到分钟）。"""
    page, item = list_row(api, user, fair["id"], lead_id)
    row = excel_row(api, user, fair["id"], notes)
    assert row[RECORDER_COL] == item["recorder_name"]
    assert row[FAIR_COL] == fair["name"]
    expected = (
        local_minute(datetime.fromisoformat(item["first_captured_at"]), ZoneInfo(fair["timezone"]))
        if item["first_captured_at"]
        else None
    )
    assert row[TIME_COL] == expected
    assert page["exhibition_timezone"] == fair["timezone"]
    return item, row


def test_second_member_record_keeps_first_recorder_and_current_names(env):  # noqa: F811
    """第 1、5 项，以及显示名的当前值和校正标记（经接口传 client_captured_at）。"""
    world, api = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1, "春季家居展")
    rename(api, a1, "王小雨")
    lead, first = confirmed(api, a1, fair["id"], "第一条：Lena 要 500 个")
    api.message(a2, lead["conversation_id"], "a2 补记")
    item, _ = assert_list_matches_excel(api, a2, fair, lead["id"], "第一条：Lena 要 500 个")
    assert item["recorder_name"] == "王小雨"
    assert item["first_captured_at"] == first["captured_at"]
    assert item["first_captured_at_corrected"] is False
    assert "recorder_id" not in item
    # 改名后列表和 Excel 立即显示新名字（读取时计算，不存名字）。
    rename(api, a1, "王小雨（华东）")
    item, row = assert_list_matches_excel(api, a2, fair, lead["id"], "第一条：Lena 要 500 个")
    assert item["recorder_name"] == row[RECORDER_COL] == "王小雨（华东）"
    # 详情：客户行同样是第一条的录入人；每条记录各自的录入人。
    detail = api("GET", f"/leads/{lead['id']}", a2)
    assert detail["recorder_name"] == "王小雨（华东）"
    assert detail["exhibition_timezone"] == fair["timezone"]
    assert [m["created_by_name"] for m in detail["messages"]] == [
        "王小雨（华东）",
        a2["email"].split("@")[0],
    ]
    # 校正：早于 90 天的手机时间改用接收时间并标记；89 天内原样采用。
    now = datetime.now(UTC)
    corrected_lead = api.lead(a2, fair["id"])
    api.message(
        a2,
        corrected_lead["conversation_id"],
        "手机时钟错了",
        client_captured_at=(now - timedelta(days=91)).isoformat(),
    )
    _, row = list_row(api, a2, fair["id"], corrected_lead["id"])
    assert row["first_captured_at_corrected"] is True
    ok_lead = api.lead(a2, fair["id"])
    in_range = now - timedelta(days=89)
    api.message(
        a2, ok_lead["conversation_id"], "补传的旧记录", client_captured_at=in_range.isoformat()
    )
    _, row = list_row(api, a2, fair["id"], ok_lead["id"])
    assert row["first_captured_at_corrected"] is False
    assert datetime.fromisoformat(row["first_captured_at"]) == in_range


def test_deleting_first_then_all_records_moves_recorder_and_time(env):  # noqa: F811
    """第 2、3、5 项：删第一条后录入人和记录时间一起移到下一条；删光后退回创建人、时间为空。"""
    world, api = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1, "秋季礼品展")
    rename(api, a1, "陈一")
    rename(api, a2, "李强")
    lead, first = confirmed(api, a1, fair["id"], "陈一的第一条")
    second = api.message(a2, lead["conversation_id"], "李强补记")
    api("DELETE", f"/lead-messages/{first['id']}", a1, status=204)
    item, _ = assert_list_matches_excel(api, a1, fair, lead["id"], "陈一的第一条")
    assert item["recorder_name"] == "李强"
    assert item["first_captured_at"] == second["captured_at"]
    api("DELETE", f"/lead-messages/{second['id']}", a2, status=204)
    item, row = assert_list_matches_excel(api, a1, fair, lead["id"], "陈一的第一条")
    assert item["recorder_name"] == "陈一"  # 没有记录：客户创建人
    assert item["first_captured_at"] is None and item["first_captured_at_corrected"] is False
    assert row[TIME_COL] is None
    detail = api("GET", f"/leads/{lead['id']}", a2)
    assert detail["recorder_name"] == "陈一" and detail["first_captured_at"] is None
    # 权限不跟随显示的录入人：a2 曾是显示的录入人，仍不能删除 a1 的客户。
    assert item["can_delete"] is True  # a1 读取：自己创建的
    _, as_a2 = list_row(api, a2, fair["id"], lead["id"])
    assert as_a2["can_delete"] is False and as_a2["can_start_manual_draft"] is False


def test_admin_assigning_removed_members_note_shows_original_recorder(env):  # noqa: F811
    """第 4 项：管理员把被移除成员 a3 的随手记分配给自己新建的客户。

    行上显示 a3（第一条记录的录入人）；客户创建人是管理员 a1，a1 能删除这个客户，a2 不能。
    """
    world, api = env
    a1, a2, a3 = world.a1, world.a2, world.a3
    fair = api.exhibition(a1, "五金展")
    rename(api, a3, "赵敏")
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", a3)
    note = api.message(a3, notes["id"], "赵敏的随手记")
    removed = api("DELETE", f"/team/members/{a3['id']}", a1)
    assert removed["transferred_notes"] == 1
    target = api.lead(a1, fair["id"])
    api(
        "POST",
        f"/messages/{note['id']}/resolve",
        a1,
        {"target": "existing", "lead_id": target["id"]},
    )
    _, item = list_row(api, a1, fair["id"], target["id"])
    assert item["recorder_name"] == "赵敏"
    assert item["created_by"] == a1["id"] and item["can_delete"] is True
    assert item["first_captured_at"] == note["captured_at"]  # 分配不改记录时间
    _, as_a2 = list_row(api, a2, fair["id"], target["id"])
    assert as_a2["recorder_name"] == "赵敏" and as_a2["can_delete"] is False
    api("DELETE", f"/leads/{target['id']}", a2, status=403)
    api("DELETE", f"/leads/{target['id']}", a1, status=204)


def test_quick_notes_carry_exhibition_timezone(env):  # noqa: F811
    """随手记页面按展会时区显示时间（Q7），所以随手记响应带 exhibition_timezone。"""
    world, api = env
    fair = api.exhibition(world.a1)
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", world.a1)
    assert notes["exhibition_timezone"] == fair["timezone"]
