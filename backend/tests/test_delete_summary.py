"""EA-20 C17：删除客户前确认面板读取的数字 ``GET /leads/{id}/delete-summary``。

真实 Auth、app_runtime、RLS。

架构师 2026-12-23 定的形状和规则：
- 权限和删除相同：客户创建人或管理员，其他成员 403；别的团队看不到这位客户 → 404；
- ``record_count``、``others_record_count``（不是本人录的）、``other_recorders``（当前显示名，
  含已移除成员，按条数从多到少，最多 5 个）、``other_recorder_count``（人数，前端写“等 N 人”）；
- 只读：不改任何数据，DELETE 不变，删除时不传回这些数字。
"""

import os

import pytest
from test_team_permissions import env  # noqa: F401
from test_workspace_integration import local_users  # noqa: F401

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")


def rename(api, user, name):
    api("PATCH", "/profile", user, {"name": name, "email_signature": ""})


def test_delete_summary_counts_permissions_and_removed_names(env):  # noqa: F811
    world, api = env
    a1, a2, a3, b1 = world.a1, world.a2, world.a3, world.b1
    for user, name in ((a1, "陈一"), (a2, "王小雨"), (a3, "李强")):
        rename(api, user, name)
    fair = api.exhibition(a1)
    empty = api.lead(a2, fair["id"])
    assert api("GET", f"/leads/{empty['id']}/delete-summary", a2) == {
        "record_count": 0,
        "others_record_count": 0,
        "other_recorder_count": 0,
        "other_recorders": [],
    }
    lead = api.lead(a2, fair["id"])
    conversation = lead["conversation_id"]
    for user, n in ((a2, 2), (a1, 1), (a3, 3)):
        for i in range(n):
            api.message(user, conversation, f"虚构的第 {i + 1} 条")
    path = f"/leads/{lead['id']}/delete-summary"
    # 创建人：别人录的 4 条，按条数从多到少列出录入人。
    assert api("GET", path, a2) == {
        "record_count": 6,
        "others_record_count": 4,
        "other_recorder_count": 2,
        "other_recorders": ["李强", "陈一"],
    }
    # 管理员：本人只录了 1 条，别人的 5 条。
    assert api("GET", path, a1)["other_recorders"] == ["李强", "王小雨"]
    assert api("GET", path, a1)["others_record_count"] == 5
    # 不是创建人也不是管理员：和删除一样 403；别的团队：404。
    api("GET", path, a3, status=403)
    api("DELETE", f"/leads/{lead['id']}", a3, status=403)
    api("GET", path, b1, status=404)
    # 被移除的成员仍按当前显示名列出（team_member_names 含已移除成员）。
    api("DELETE", f"/team/members/{a3['id']}", a1)
    assert api("GET", path, a2)["other_recorders"] == ["李强", "陈一"]
    # 只读：读完后记录数不变，删除照常（DELETE 不需要这些数字）。
    assert api("GET", f"/leads/{lead['id']}", a2)["id"] == lead["id"]
    api("DELETE", f"/leads/{lead['id']}", a2, status=204)
    api("GET", path, a2, status=404)


def test_delete_summary_lists_at_most_five_names(env):  # noqa: F811
    """人数由 other_recorder_count 给出。团队里只有 3 位成员，只能验证“少于 5 个时全列出”；
    超过 5 个的截断在服务层，由 test_team_unit.py 的单元测试覆盖。"""
    world, api = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)
    lead = api.lead(a1, fair["id"])
    api.message(a2, lead["conversation_id"], "虚构")
    summary = api("GET", f"/leads/{lead['id']}/delete-summary", a1)
    assert summary["other_recorder_count"] == 1 and len(summary["other_recorders"]) == 1
