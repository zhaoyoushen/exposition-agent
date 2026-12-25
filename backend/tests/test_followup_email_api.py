"""EA-10 接口和数据库：发件人英文姓名（tb0011）和 ``POST /leads/{id}/followup-email``。

真实 Auth、真实 ``app_runtime`` 连接；模型是替身（``Writer``），只记下收到的输入，不代表模型质量。
生成规则（守卫、重写、占位符、超时）在 test_followup_email.py，不需要数据库。
"""

import os
from dataclasses import asdict
from uuid import uuid4

import psycopg
import pytest
from team_support import as_admin, sqlstate
from test_team_permissions import env  # noqa: F401
from test_workspace_integration import local_users  # noqa: F401

from app.modules.leads.application.followup_email import (
    EmailCopyV1,
    EmailWriteFailed,
    WrittenCopy,
)

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")


class Writer:
    """替身：记下发给模型的事实，以及调用时数据库连接池里借出的连接数。"""

    def __init__(self, app, failure=None):
        self.app, self.failure = app, failure
        self.seen, self.connections = [], []

    async def write(self, facts, feedback):
        self.seen.append(asdict(facts))
        self.connections.append(self.app.state.session_factory.kw["bind"].pool.checkedout())
        if self.failure:
            raise EmailWriteFailed(self.failure)
        copy = EmailCopyV1(
            subject="Follow-up on cotton bags",
            paragraphs=["Thank you for asking about our cotton bags at <SHOW>."],
            used_fields=["product"],
        )
        return WrittenCopy(copy, "stand-in", {"total_tokens": 1})


@pytest.fixture
def mail(env):  # noqa: F811
    world, api = env
    writer = Writer(api.client.app)
    api.client.app.state.email_writer = writer
    return world, api, writer


def draft_of(api, user, lead_id):
    return api("GET", f"/leads/{lead_id}", user)["draft"]


def confirmed(api, user, fair_id, **values):
    """建客户、记一条、整理，改成给定的字段后确认。"""
    lead = api.lead(user, fair_id)
    message = api.message(user, lead["conversation_id"])
    api.process(user, message["id"])
    draft = draft_of(api, user, lead["id"])
    fields = {**draft["candidate_data"], **values}
    path = f"/lead-drafts/{draft['id']}"
    draft = api("PATCH", path, user, {"revision": draft["revision"], "fields": fields})
    body = {"revision": draft["revision"], "base_version": 0}
    api("POST", f"{path}/confirm", user, body)
    return lead


def write(api, user, lead_id, status=200):
    return api("POST", f"/leads/{lead_id}/followup-email", user, status=status)


def everything(world, team_id):
    """团队里会被邮件用到的表和回执的全部内容，用来断言生成邮件没有写库。"""
    with as_admin(world.settings) as conn:
        rows = {
            table: conn.execute(
                f"SELECT to_jsonb(t) AS row FROM app.{table} t WHERE t.{key} = %s ORDER BY 1",
                [team_id],
            ).fetchall()
            for table, key in (
                ("teams", "id"),
                ("team_members", "team_id"),
                ("exhibitions", "team_id"),
                ("leads", "team_id"),
                ("lead_drafts", "team_id"),
                ("messages", "team_id"),
                ("processing_runs", "team_id"),
            )
        }
        for table in ("profiles", "sync_receipts"):
            rows[table] = conn.execute(
                f"SELECT to_jsonb(t) AS row FROM app.{table} t WHERE t.user_id IN "
                "(SELECT user_id FROM app.team_members WHERE team_id = %s) ORDER BY 1",
                [team_id],
            ).fetchall()
    return rows


def test_sender_name_is_saved_only_for_the_caller(env):  # noqa: F811
    world, api = env
    a1, a2 = world.a1, world.a2
    before = api("GET", "/profile", a1)
    assert before["sender_name"] == ""

    saved = api("PATCH", "/profile", a1, {"sender_name": "  Amy Wang \n"})
    assert saved == {**before, "sender_name": "Amy Wang"}
    # 没带这个字段：不变；改其他字段也不影响它。
    assert api("PATCH", "/profile", a1, {"name": "王小雨"})["sender_name"] == "Amy Wang"
    assert api("PATCH", "/profile", a1, {"sender_name": None})["sender_name"] == "Amy Wang"
    assert api("GET", "/profile", a2)["sender_name"] == ""
    cleared = api("PATCH", "/profile", a1, {"sender_name": ""})
    assert cleared["sender_name"] == "" and cleared["name"] == "王小雨"


def test_set_my_sender_name_null_changes_nothing(env):  # noqa: F811
    """架构师要求：NULL 表示不改，也不报错；还没有资料行时建一行空的。没有身份时拒绝。"""
    world, api = env
    a1 = world.a1
    api("PATCH", "/profile", a1, {"sender_name": "Amy Wang"})

    def call(user, value):
        with world.sql(user) as conn:
            conn.execute("SELECT app.set_my_sender_name(%s::text)", [value])

    call(a1, None)
    assert api("GET", "/profile", a1)["sender_name"] == "Amy Wang"
    with as_admin(world.settings) as conn:
        conn.execute("DELETE FROM app.profiles WHERE user_id = %s", [a1["id"]])
    call(a1, None)
    assert api("GET", "/profile", a1)["sender_name"] == ""
    with pytest.raises(psycopg.Error) as error:
        call(None, "Mallory")
    assert sqlstate(error.value) == "EA403"


def test_any_member_writes_with_their_own_details_and_nothing_is_changed(mail):
    """同事建的客户也能写；落款只用本人的资料和团队的公司英文名；不写库；调用模型时不占连接。"""
    world, api, writer = mail
    a1, a2 = world.a1, world.a2
    api("PATCH", "/team", a1, {"company_name": "Nordwind Trading"})
    api("PATCH", "/profile", a1, {"company_background": "BACKGROUND", "sender_name": "Admin One"})
    api("PATCH", "/profile", a2, {"sender_name": "Amy Wang", "email_signature": "Sales Manager"})
    fair = api.exhibition(a1, "Spring Home Fair")
    lead = confirmed(
        api,
        a1,
        fair["id"],
        contact_name="Klaus Weber",
        contact_details="+49 000, k.weber@example.com",
        product="cotton bags",
        notes="INTERNAL",
    )
    before = everything(world, a1["team_id"])

    email = write(api, a2, lead["id"])

    assert email == {
        "to": "k.weber@example.com",
        "subject": "Follow-up on cotton bags",
        "body": "Dear Klaus Weber,\n\nThank you for asking about our cotton bags "
        "at Spring Home Fair.\n\n"
        "Best regards,\nAmy Wang\nNordwind Trading\nSales Manager",
        "placeholders": [],
        "used_fields": ["contact_name", "product"],
    }
    assert everything(world, a1["team_id"]) == before
    assert writer.connections == [0]
    (facts,) = writer.seen
    sent = str(facts)
    for private in (
        "Spring Home Fair",
        "BACKGROUND",
        "INTERNAL",
        "k.weber",
        "Klaus",
        "Amy",
        "Nordwind",
        "Sales",
    ):
        assert private not in sent


def test_missing_sender_details_become_placeholders(mail):
    """本人和团队都没填：显示名、公司背景都不顶替。"""
    world, api, _ = mail
    a1 = world.a1
    api("PATCH", "/profile", a1, {"name": "王小雨", "company_background": "Nordwind makes bags"})
    lead = confirmed(api, a1, api.exhibition(a1)["id"], product="cotton bags")
    email = write(api, a1, lead["id"])
    assert email["placeholders"] == ["[Your Name]", "[Company Name]", "[Your Signature]"]
    assert email["body"].endswith("[Your Name]\n[Company Name]\n[Your Signature]")
    assert email["to"] is None


def test_other_team_and_unconfirmed_leads_never_reach_the_model(mail):
    world, api, writer = mail
    a1 = world.a1
    fair = api.exhibition(a1)
    lead = confirmed(api, a1, fair["id"], product="cotton bags")
    write(api, world.b1, lead["id"], 404)
    write(api, a1, uuid4(), 404)
    # 只有待确认草稿、还没确认过。
    fresh = api.lead(a1, fair["id"])
    message = api.message(a1, fresh["conversation_id"])
    api.process(a1, message["id"])
    assert write(api, a1, fresh["id"], 409)["error"]["code"] == "LEAD_NOT_CONFIRMED"
    assert writer.seen == []


def test_pending_draft_is_not_used(mail):
    """已确认的客户又有新草稿：邮件仍只用已确认的那一版。"""
    world, api, writer = mail
    a1 = world.a1
    lead = confirmed(api, a1, api.exhibition(a1)["id"], product="cotton bags")
    draft = api("POST", f"/leads/{lead['id']}/drafts", a1, {"base_version": 1})
    fields = {**draft["candidate_data"], "product": "NOT CONFIRMED"}
    body = {"revision": draft["revision"], "fields": fields}
    api("PATCH", f"/lead-drafts/{draft['id']}", a1, body)
    write(api, a1, lead["id"])
    assert writer.seen[0]["product"] == "cotton bags"


def test_invalid_stored_data_has_its_own_sentence_only_for_email(mail):
    """错误码相同；写邮件用自己的说法，其他接口仍是原来那句（Designer）。"""
    world, api, writer = mail
    a1 = world.a1
    fair, lead_id = api.exhibition(a1), uuid4()
    # 用迁移角色直接写入（模拟绕过服务层的历史数据），同 test_team_permissions.py。
    with as_admin(world.settings) as conn:
        conn.execute(
            "INSERT INTO app.leads(id,team_id,created_by,exhibition_id,confirmed_data,version) "
            "VALUES (%s,%s,%s,%s,'{\"company\": 123}'::jsonb,1)",
            [lead_id, a1["team_id"], a1["id"], fair["id"]],
        )
        conn.execute(
            "INSERT INTO app.conversations(id,team_id,created_by,kind,exhibition_id,lead_id) "
            "VALUES (%s,%s,%s,'lead',%s,%s)",
            [uuid4(), a1["team_id"], a1["id"], fair["id"], lead_id],
        )
    email = write(api, a1, lead_id, 409)["error"]
    edit = api("POST", f"/leads/{lead_id}/drafts", a1, {"base_version": 1}, 409)["error"]
    assert email["code"] == edit["code"] == "STORED_DATA_INVALID"
    assert email["message"] == "这位客户已保存的资料格式不正确，暂时写不了邮件，请联系管理员处理。"
    assert "写不了邮件" not in edit["message"] and edit["message"] != email["message"]
    assert writer.seen == []


def test_model_failure_is_a_retryable_503(mail):
    world, api, writer = mail
    a1 = world.a1
    lead = confirmed(api, a1, api.exhibition(a1)["id"], product="cotton bags")
    writer.failure = "PROVIDER_TIMEOUT"
    before = everything(world, a1["team_id"])
    error = write(api, a1, lead["id"], 503)["error"]
    assert error["code"] == "EMAIL_GENERATION_TIMEOUT" and error["retryable"] is True
    assert everything(world, a1["team_id"]) == before
