"""EA-19：客户列表的筛选、搜索、卡片字段、计数和导出响应头（真实 Auth、app_runtime、RLS）。

规则（PO 和架构师对 EA-19 提案 64f5228 的答复）：
- ``filter``：all / pending / confirmed / mine，其他值 422；和 ``q`` 同时给出时取交集。
- 待确认 = 有待确认草稿且轮到调用者确认；管理员可以确认任何一份，所以看到全队（Q3、Q11）。
- 已确认又补了一条没确认的，算待确认，不在已确认里（Q2）。
- 我录的 = 卡片上显示的录入人（第一条记录的作者，没有记录时退回创建人，Q12）。
- 卡片名字有草稿取草稿（Q5）；读不懂的值给 null。
- ``counts.pending`` 只在第一页，不受 ``q`` 影响；导出前计数 exportable / unconfirmed；
  导出响应头 ``X-Export-Rows`` 是实际写进表的行数。
- 搜索（EA-07 D3 的规则，EA-19 先落地）：去首尾空白后 1–100 个码点，不分大小写的子串，
  搜公司名和联系人（不搜产品），确认资料和待确认草稿都搜，``%``、``_`` 当普通字符。
"""

import os
from urllib.parse import quote
from uuid import uuid4

import pytest
from team_support import as_admin
from test_team_permissions import env  # noqa: F401
from test_workspace_integration import local_users  # noqa: F401

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")


def customer(api, creator, fair_id, company, contact, *, recorder=None, confirm=False, **extra):
    """建客户；``recorder`` 记第一条并整理，再把草稿的公司和联系人改成给定的值；可选确认。

    ``recorder`` 为 None 时不记录（客户没有草稿，``confirmation_state`` 为 none）。
    """
    lead = api.lead(creator, fair_id)
    if recorder is None:
        return lead
    message = api.message(recorder, lead["conversation_id"], f"{company} 的记录")
    api.process(recorder, message["id"])
    draft = api("GET", f"/leads/{lead['id']}", recorder)["draft"]
    fields = {**draft["candidate_data"], "company": company, "contact_name": contact, **extra}
    body = {"revision": 1, "fields": fields}
    edited = api("PATCH", f"/lead-drafts/{draft['id']}", recorder, body)
    if confirm:
        api(
            "POST",
            f"/lead-drafts/{draft['id']}/confirm",
            recorder,
            {"revision": edited["revision"], "base_version": 0},
        )
    return lead


def page(api, user, fair_id, query=""):
    return api("GET", f"/exhibitions/{fair_id}/leads?limit=100{query}", user)


def ids(result) -> set[str]:
    return {item["id"] for item in result["items"]}


def test_filters_cards_and_counts(env):  # noqa: F811
    world, api = env
    a1, a2, a3 = world.a1, world.a2, world.a3
    fair = api.exhibition(a1)["id"]
    # 待确认，轮到 a2。
    waiting = customer(api, a2, fair, "Nordlicht Haushalt", "Lena Vogt", recorder=a2)
    # 已确认。
    done = customer(api, a2, fair, "Casa Brisa", "Marco Ruiz", recorder=a2, confirm=True)
    # 已确认，a3 又补了一条：新草稿轮到 a3（最新一条的录入人），算待确认（Q2）。
    reopened = customer(api, a2, fair, "Hemma AB", "Jonas Berg", recorder=a2, confirm=True)
    extra = api.message(a3, reopened["conversation_id"], "Jonas 又要了样品")
    api.process(a3, extra["id"])
    # 没有记录：录入人退回创建人 a3。
    empty = customer(api, a3, fair, "", "")
    # a1 建的客户、a2 记的第一条：卡片上的录入人是 a2（Q12）。
    borrowed = customer(api, a1, fair, "Kurashi Store", "Aiko Tanaka", recorder=a2)

    rows = {item["id"]: item for item in page(api, a2, fair)["items"]}
    assert len(rows) == 5
    assert rows[waiting["id"]]["confirmation_state"] == "pending"
    assert rows[done["id"]]["confirmation_state"] == "confirmed"
    assert rows[reopened["id"]]["confirmation_state"] == "pending"
    assert rows[empty["id"]]["confirmation_state"] == "none"
    assert rows[waiting["id"]]["display"] == {
        "company": "Nordlicht Haushalt",
        "contact_name": "Lena Vogt",
        "country": None,
        "product": None,
    }
    assert rows[empty["id"]]["display"] == dict.fromkeys(
        ("company", "contact_name", "country", "product")
    )
    # 名字取草稿：确认资料是 Hemma AB，草稿是替身模型重新整理出来的（公司为空）。
    assert rows[reopened["id"]]["display"]["company"] is None
    assert rows[waiting["id"]]["can_confirm"] is True
    assert rows[reopened["id"]]["can_confirm"] is False  # 轮到 a3
    assert rows[done["id"]]["can_confirm"] is False
    assert "pending_candidate" not in rows[waiting["id"]]
    assert "pending_confirmer_id" not in rows[waiting["id"]]

    # 待确认：成员只看轮到自己的；管理员看全队。
    mine_to_confirm = page(api, a2, fair, "&filter=pending")
    assert ids(mine_to_confirm) == {waiting["id"], borrowed["id"]}
    assert mine_to_confirm["counts"] == {"pending": 2}
    assert mine_to_confirm["filter"] == "pending" and mine_to_confirm["q"] is None
    assert ids(page(api, a3, fair, "&filter=pending")) == {reopened["id"]}
    admin = page(api, a1, fair, "&filter=pending")
    assert ids(admin) == {waiting["id"], reopened["id"], borrowed["id"]}
    assert admin["counts"] == {"pending": 3}
    # 计数不跟着筛选变：在“全部”里也是本人口径的待确认数。
    assert page(api, a3, fair)["counts"] == {"pending": 1}
    # 草稿的 can_confirm 和筛选同一条规则。
    admin_rows = {item["id"]: item for item in page(api, a1, fair)["items"]}
    assert all(admin_rows[i]["can_confirm"] for i in ids(admin))

    # 客户详情带同一套卡片字段（列表轮询时改读详情更新被挤出第一页的卡片）。
    for lead_id, row in rows.items():
        detail = api("GET", f"/leads/{lead_id}", a2)
        for field in ("confirmation_state", "display", "can_confirm", "recorder_name"):
            assert detail[field] == row[field], (field, lead_id)

    # 已确认不含又有新补充的。
    assert ids(page(api, a2, fair, "&filter=confirmed")) == {done["id"]}
    # 我录的：跟显示的录入人走。
    mine = page(api, a2, fair, "&filter=mine")
    assert ids(mine) == {waiting["id"], done["id"], reopened["id"], borrowed["id"]}
    assert {item["recorder_name"] for item in mine["items"]} == {
        rows[waiting["id"]]["recorder_name"]
    }
    assert ids(page(api, a3, fair, "&filter=mine")) == {empty["id"]}
    assert ids(page(api, a1, fair, "&filter=mine")) == set()
    assert ids(page(api, a1, fair, "&filter=all")) == set(rows)

    # 翻页时不再计数。
    first = api("GET", f"/exhibitions/{fair}/leads?limit=2", a1)
    assert first["counts"] == {"pending": 3} and first["next_offset"] == 2
    second = api("GET", f"/exhibitions/{fair}/leads?limit=2&offset=2", a1)
    assert second["counts"] is None
    api("GET", f"/exhibitions/{fair}/leads?filter=draft", a1, status=422)

    # 导出：exportable = 确认过的（含又有新补充的），unconfirmed = 从没确认过的（全队）。
    for user in (a1, a2, a3):
        assert api("GET", f"/exhibitions/{fair}/export/summary", user) == {
            "exportable": 2,
            "unconfirmed": 3,
        }
    response = api.client.get(f"/api/v1/exhibitions/{fair}/export.xlsx", headers=a2["headers"])
    assert response.status_code == 200
    assert response.headers["X-Export-Rows"] == "2"
    assert response.headers["X-Export-Skipped-Rows"] == "0"

    # 别的团队看不到这个展会。
    api("GET", f"/exhibitions/{fair}/leads?filter=pending", world.b1, status=404)
    api("GET", f"/exhibitions/{fair}/export/summary", world.b1, status=404)


def test_search_rules_and_intersection(env):  # noqa: F811
    world, api = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)["id"]
    percent = customer(api, a1, fair, "100% Cotton Ltd", "Ann", recorder=a1, confirm=True)
    underscore = customer(api, a1, fair, "Blue_Sky", "Bo", recorder=a1)
    plain = customer(api, a1, fair, "100 Cotton Mill", "Nordwind Contact", recorder=a2)
    product = customer(api, a1, fair, "Hemma", "Jonas", recorder=a1, product="Nordwind 收纳盒")

    def search(user, text, query=""):
        return ids(page(api, user, fair, f"&q={quote(text)}{query}"))

    # % 和 _ 是普通字符。
    assert search(a1, "0%") == {percent["id"]}
    assert search(a1, "e_s") == {underscore["id"]}
    assert search(a1, "_") == {underscore["id"]}
    # 不分大小写、子串、联系人也搜；不搜产品。
    assert search(a1, "nordWIND") == {plain["id"]}
    assert product["id"] not in search(a1, "收纳盒")
    # 草稿（未确认）和确认资料都搜。
    assert search(a1, "cotton") == {percent["id"], plain["id"]}
    # 去首尾空白后再匹配，回显去空白后的值。
    trimmed = page(api, a1, fair, f"&q={quote('  cotton  ')}")
    assert trimmed["q"] == "cotton" and ids(trimmed) == {percent["id"], plain["id"]}
    # 和筛选取交集；计数不受 q 影响。
    assert search(a1, "cotton", "&filter=confirmed") == {percent["id"]}
    assert search(a2, "cotton", "&filter=pending") == {plain["id"]}
    assert search(a2, "cotton", "&filter=mine") == {plain["id"]}
    narrowed = page(api, a1, fair, "&q=cotton&filter=pending")
    assert narrowed["counts"] == {"pending": 3}
    # 长度：去空白后 1–100 个码点。
    api("GET", f"/exhibitions/{fair}/leads?q={quote('   ')}", a1, status=422)
    api("GET", f"/exhibitions/{fair}/leads?q=", a1, status=422)
    api("GET", f"/exhibitions/{fair}/leads?q={quote('棉' * 101)}", a1, status=422)
    assert search(a1, "棉" * 100) == set()


def test_unreadable_stored_data_gives_null_display(env):  # noqa: F811
    """库里只保证是 JSON 对象：读不懂的字段在卡片上是 null，列表不 500，导出跳过它。

    确认守卫不让普通 UPDATE 改确认资料，所以和 test_malformed_confirmed_data_is_tolerated
    一样用迁移角色直接插入（模拟绕过服务层的历史数据）。
    """
    world, api = env
    a1 = world.a1
    fair = api.exhibition(a1)["id"]
    bad_id = uuid4()
    with as_admin(world.settings) as conn:
        conn.execute(
            "INSERT INTO app.leads(id,team_id,created_by,exhibition_id,confirmed_data,version) "
            "VALUES (%s,%s,%s,%s,"
            """'{"company": 123, "contact_name": "Marco", "country": "  "}'::jsonb,1)""",
            [bad_id, a1["team_id"], a1["id"], fair],
        )
        conn.execute(
            "INSERT INTO app.conversations(id,team_id,created_by,kind,exhibition_id,lead_id) "
            "VALUES (%s,%s,%s,'lead',%s,%s)",
            [uuid4(), a1["team_id"], a1["id"], fair, bad_id],
        )
    item = page(api, a1, fair)["items"][0]
    assert item["confirmation_state"] == "confirmed"
    assert item["display"] == {
        "company": None,
        "contact_name": "Marco",
        "country": None,
        "product": None,
    }
    assert api("GET", f"/exhibitions/{fair}/export/summary", a1)["exportable"] == 1
    response = api.client.get(f"/api/v1/exhibitions/{fair}/export.xlsx", headers=a1["headers"])
    assert response.headers["X-Export-Rows"] == "0"
    assert response.headers["X-Export-Skipped-Rows"] == "1"
