"""团队隔离与权限（ADR 0014 第 12 节第 2–7、12–16 项）：真实 Auth、真实 app_runtime 连接。

每个测试新建一套 World（团队 A：a1 管理员、a2/a3 成员；团队 B：b1；无团队的 c），
API 断言走 FastAPI 全链路，SQL 断言直接以 app_runtime 身份执行，验证数据库是第二道防线。
AI 端口是明确的测试替身，不调用真实模型。
"""

import os
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from io import BytesIO
from uuid import UUID, uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from processing_support import run_all, unfinished
from submission_ids import REVIEW, review_body
from team_support import Api, World, as_admin, sqlstate
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1
from app.modules.leads.application.service import LeadService
from app.modules.leads.application.summaries import SummaryResult
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")

BUSINESS = (
    "exhibitions",
    "member_preferences",
    "leads",
    "conversations",
    "messages",
    "lead_drafts",
    "processing_runs",
    "conversation_summaries",
)


class Model:
    """确定性的提取替身：每次返回同一组字段，notes 带上原文，便于区分草稿。"""

    model_id, prompt_version = "team-test-only", "lead-extraction-v1"

    async def extract(self, source):
        fields = {**sample_fields(), "notes": source.content}
        changed = tuple(LeadFieldsV1.model_fields) if source.baseline is not None else None
        return ExtractionResult(LeadFieldsV1.model_validate(fields), self.model_id, {}, 1, changed)


@pytest.fixture
def env(local_users):  # noqa: F811
    settings, _ = local_users
    world = World(settings)
    app = create_app(settings)
    app.state.extractor = Model()
    try:
        with TestClient(app) as client:
            yield world, Api(client)
    finally:
        world.auth.cleanup()


def sql_fails(world, user, statement, params=(), state=None):
    with pytest.raises(psycopg.Error) as error:
        with world.sql(user) as conn:
            conn.execute(statement, params)
    if state:
        assert sqlstate(error.value) == state, error.value
    return error.value


def confirmed_lead(api, user, fair_id):
    """建客户、提交、整理并确认，返回 (客户, 记录, 草稿)。"""
    lead = api.lead(user, fair_id)
    message = api.message(user, lead["conversation_id"])
    api.process(user, message["id"])
    draft = api("GET", f"/leads/{lead['id']}", user)["draft"]
    api("POST", f"/lead-drafts/{draft['id']}/confirm", user, {"revision": 1, "base_version": 0})
    return lead, message, draft


def test_cross_team_api_returns_404(env):
    world, api = env
    a1, b1 = world.a1, world.b1
    fair = api.exhibition(a1)
    lead, message, draft = confirmed_lead(api, a1, fair["id"])
    run = api.run_for(a1, message["id"])
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", a1)
    note = api.message(a1, notes["id"], "随手记")
    for method, path, body in [
        ("GET", f"/exhibitions/{fair['id']}", None),
        ("PATCH", f"/exhibitions/{fair['id']}", {"name": "stolen"}),
        ("GET", f"/exhibitions/{fair['id']}/leads", None),
        ("GET", f"/exhibitions/{fair['id']}/export.xlsx", None),
        ("GET", f"/exhibitions/{fair['id']}/conversation", None),
        ("POST", f"/exhibitions/{fair['id']}/leads", {"client_lead_id": str(uuid4())}),
        ("GET", f"/leads/{lead['id']}", None),
        ("DELETE", f"/leads/{lead['id']}", None),
        ("POST", f"/leads/{lead['id']}/drafts", {"base_version": 1}),
        ("GET", f"/conversations/{lead['conversation_id']}/messages", None),
        (
            "POST",
            f"/conversations/{lead['conversation_id']}/messages",
            {"client_message_id": str(uuid4()), "content": "越权"},
        ),
        ("POST", f"/leads/{lead['id']}/process", {"attempt_id": str(uuid4())}),
        ("DELETE", f"/lead-messages/{message['id']}", None),
        ("POST", REVIEW, review_body(note, "note")),
        ("DELETE", f"/public-messages/{note['id']}", None),
        ("GET", f"/processing-runs/{run['id']}", None),
        ("PATCH", f"/lead-drafts/{draft['id']}", {"revision": 2, "fields": sample_fields()}),
        ("POST", f"/lead-drafts/{draft['id']}/confirm", {"revision": 2, "base_version": 1}),
    ]:
        api(method, path, b1, body, 404)
    assert api("GET", "/exhibitions", b1)["items"] == []
    api("PATCH", "/profile", b1, {"last_exhibition_id": fair["id"]}, status=404)
    assert api("GET", "/team", b1)["id"] == world.b1["team_id"]


def test_cross_team_sql_is_isolated(env):
    world, api = env
    fair = api.exhibition(world.a1)
    lead, _, _ = confirmed_lead(api, world.a1, fair["id"])
    b_fair = api.exhibition(world.b1)
    with world.sql(world.b1) as conn:
        for table in BUSINESS:
            rows = conn.execute(
                f"SELECT count(*) AS n FROM app.{table} WHERE team_id = %s", [world.a1["team_id"]]
            ).fetchone()
            assert rows["n"] == 0, table
        for table in ("teams", "team_members", "team_invites"):
            column = "id" if table == "teams" else "team_id"
            rows = conn.execute(
                f"SELECT count(*) AS n FROM app.{table} WHERE {column} = %s",
                [world.a1["team_id"]],
            ).fetchone()
            assert rows["n"] == 0, table
    insert = (
        "INSERT INTO app.exhibitions(id,team_id,created_by,name,timezone,created_at,updated_at) "
        "VALUES (%s,%s,%s,'x','Europe/Paris',now(),now())"
    )
    sql_fails(world, world.b1, insert, [uuid4(), world.a1["team_id"], world.b1["id"]], "42501")
    sql_fails(world, world.b1, insert, [uuid4(), world.b1["team_id"], world.a1["id"]], "42501")
    # 把 B 的客户挂到 A 的展会：复合外键 (team_id, exhibition_id) 拒绝。
    sql_fails(
        world,
        world.b1,
        "INSERT INTO app.leads(id,team_id,created_by,exhibition_id) VALUES (%s,%s,%s,%s)",
        [uuid4(), world.b1["team_id"], world.b1["id"], fair["id"]],
        "23503",
    )
    with world.sql(world.b1) as conn:
        assert (
            conn.execute(
                "UPDATE app.leads SET updated_at = now() WHERE id = %s", [lead["id"]]
            ).rowcount
            == 0
        )
        assert conn.execute("DELETE FROM app.leads WHERE id = %s", [lead["id"]]).rowcount == 0
    assert b_fair["team_id"] == world.b1["team_id"]


def test_record_and_customer_delete_rules(env):
    """第 4 项：记录由录入人或管理员删除；客户由创建人或管理员删除；删除后的草稿、摘要和空号。"""
    world, api = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)
    lead, m1, _ = confirmed_lead(api, a1, fair["id"])
    confirmed = api("GET", f"/leads/{lead['id']}", a1)["confirmed_data"]
    m2 = api.message(a2, lead["conversation_id"], "a2 补记：改成 800 个")
    api.process(a2, m2["id"])
    detail = api("GET", f"/leads/{lead['id']}", a2)
    assert [m["can_delete"] for m in detail["messages"]] == [False, True]
    pending = detail["draft"]
    assert pending["confirmer_id"] == a2["id"] and pending["can_confirm"] is True
    # 摘要指向第一条记录（a1 的 SQL 写入，满足 updated_by = 本人）。
    with world.sql(a1) as conn:
        conn.execute(
            "INSERT INTO app.conversation_summaries(team_id,conversation_id,content,"
            "through_sequence,through_message_id,version,model_id,prompt_version,updated_by) "
            "VALUES (%s,%s,'摘要',1,%s,1,'m','p',%s)",
            [a1["team_id"], lead["conversation_id"], m1["id"], a1["id"]],
        )
    api("DELETE", f"/lead-messages/{m1['id']}", a2, status=403)
    with world.sql(a2) as conn:
        assert conn.execute("DELETE FROM app.messages WHERE id = %s", [m1["id"]]).rowcount == 0
    api("DELETE", f"/lead-messages/{m2['id']}", a2, status=204)
    after = api("GET", f"/leads/{lead['id']}", a1)
    assert after["draft"] is None and after["confirmed_data"] == confirmed
    with as_admin(world.settings) as conn:
        assert (
            conn.execute(
                "SELECT status FROM app.lead_drafts WHERE id = %s", [pending["id"]]
            ).fetchone()["status"]
            == "superseded"
        )
        assert (
            conn.execute(
                "SELECT count(*) AS n FROM app.conversation_summaries WHERE conversation_id = %s",
                [lead["conversation_id"]],
            ).fetchone()["n"]
            == 0
        )
    # 管理员可以删除别人的记录；删除中间一条留下空号，之后仍能补记和整理。
    m3 = api.message(a2, lead["conversation_id"], "第三条")
    api.process(a2, m3["id"])
    m4 = api.message(a1, lead["conversation_id"], "第四条")
    api.process(a1, m4["id"])
    api("DELETE", f"/lead-messages/{m3['id']}", a1, status=204)
    m5 = api.message(a2, lead["conversation_id"], "第五条")
    run = api.process(a2, m5["id"])
    assert run["status"] == "succeeded", run
    sequences = [m["sequence"] for m in api("GET", f"/leads/{lead['id']}", a2)["messages"]]
    assert sequences == [1, 3, 4]  # 中间留空号，原有序号不变，不重新编号
    page = api("GET", f"/conversations/{lead['conversation_id']}/messages?before=3", a2)
    assert [m["sequence"] for m in page["items"]] == [1] and page["next_before"] is None
    # 客户：a2 删自己创建的；不能删 a1 的；管理员能删 a2 的。
    own = api.lead(a2, fair["id"])
    assert own["can_delete"] is True
    api("DELETE", f"/leads/{own['id']}", a2, status=204)
    api("DELETE", f"/leads/{lead['id']}", a2, status=403)
    other = api.lead(a2, fair["id"])
    api("DELETE", f"/leads/{other['id']}", a1, status=204)
    api("DELETE", f"/leads/{lead['id']}", a1, status=204)


def test_draft_confirmer_rules_and_state_machine(env):
    """第 5 项：确认人是触发记录的录入人；状态机与外键置空兜底。"""
    world, api = env
    a1, a2, a3 = world.a1, world.a2, world.a3
    fair = api.exhibition(a3)
    lead, _, first_draft = confirmed_lead(api, a3, fair["id"])
    m2 = api.message(a2, lead["conversation_id"], "a2 补记")
    api.process(a2, m2["id"])
    draft = api("GET", f"/leads/{lead['id']}", a3)["draft"]
    assert draft["confirmer_id"] == a2["id"] and draft["can_confirm"] is False
    edit = {"revision": 1, "fields": {**draft["candidate_data"], "notes": "a3 改"}}
    api("PATCH", f"/lead-drafts/{draft['id']}", a3, edit, 403)
    api("POST", f"/lead-drafts/{draft['id']}/confirm", a3, {"revision": 1, "base_version": 1}, 403)
    err = sql_fails(
        world,
        a3,
        "UPDATE app.lead_drafts SET candidate_data = '{}'::jsonb WHERE id = %s",
        [draft["id"]],
        "EA402",
    )
    assert "FORBIDDEN_NOT_CREATOR" in str(err)
    edited = api(
        "PATCH",
        f"/lead-drafts/{draft['id']}",
        a2,
        {**edit, "fields": {**edit["fields"], "notes": "a2 改"}},
    )
    assert edited["can_edit"] is True and edited["confirmer_name"]
    api("POST", f"/lead-drafts/{draft['id']}/confirm", a2, {"revision": 2, "base_version": 1})
    # 管理员点“整理” a2 的记录：确认人仍是 a2；管理员也能确认。
    m3 = api.message(a2, lead["conversation_id"], "a2 再补记")
    api.process(a1, m3["id"])
    admin_draft = api("GET", f"/leads/{lead['id']}", a1)["draft"]
    assert admin_draft["confirmer_id"] == a2["id"] and admin_draft["can_confirm"] is True
    confirmed = api(
        "POST", f"/lead-drafts/{admin_draft['id']}/confirm", a1, {"revision": 1, "base_version": 2}
    )
    assert confirmed["version"] == 3 and confirmed["confirmed_by"] == a1["id"]
    with world.sql(a1) as conn:
        stored = conn.execute(
            "SELECT l.confirmed_data = d.candidate_data AS same, l.confirmed_draft_id "
            "FROM app.leads l JOIN app.lead_drafts d ON d.id = %s WHERE l.id = %s",
            [admin_draft["id"], lead["id"]],
        ).fetchone()
    assert stored["same"] and str(stored["confirmed_draft_id"]) == admin_draft["id"]
    # SQL 插入确认人与触发记录作者不一致的草稿：四列外键拒绝。
    sql_fails(
        world,
        a1,
        "INSERT INTO app.lead_drafts(id,team_id,created_by,lead_id,conversation_id,base_version,"
        "candidate_data,trigger_message_id,trigger_message_kind,confirmer_id) "
        "VALUES (%s,%s,%s,%s,%s,3,'{}'::jsonb,%s,'lead',%s)",
        [uuid4(), a1["team_id"], a1["id"], lead["id"], lead["conversation_id"], m3["id"], a1["id"]],
        "23503",
    )
    # 手工草稿：a2 不能对 a3 创建的客户发起（API 403；SQL 被 INSERT 策略拒绝）。
    api("POST", f"/leads/{lead['id']}/drafts", a2, {"base_version": 3}, 403)
    sql_fails(
        world,
        a2,
        "INSERT INTO app.lead_drafts(id,team_id,created_by,lead_id,conversation_id,base_version,"
        "candidate_data,confirmer_id) VALUES (%s,%s,%s,%s,%s,3,'{}'::jsonb,%s)",
        [uuid4(), a1["team_id"], a2["id"], lead["id"], lead["conversation_id"], a2["id"]],
        "42501",
    )
    manual = api("POST", f"/leads/{lead['id']}/drafts", a3, {"base_version": 3})
    assert manual["confirmer_id"] == a3["id"] and manual["trigger_message_id"] is None
    # 状态机：已确认的草稿不能再编辑、不能改状态，也不能回到 pending。
    for statement in (
        "UPDATE app.lead_drafts SET candidate_data = '{}'::jsonb WHERE id = %s",
        "UPDATE app.lead_drafts SET status = 'pending' WHERE id = %s",
        "UPDATE app.lead_drafts SET status = 'superseded' WHERE id = %s",
    ):
        sql_fails(world, a1, statement, [first_draft["id"]], "EA409")
    # app_runtime 没有触发记录两列的 UPDATE 权限。
    sql_fails(
        world,
        a1,
        "UPDATE app.lead_drafts SET trigger_message_id = NULL, trigger_message_kind = NULL "
        "WHERE id = %s",
        [admin_draft["id"]],
        "42501",
    )
    # 删除已确认草稿的触发记录：外键把触发记录置空仍然成功。
    api("DELETE", f"/lead-messages/{m2['id']}", a2, status=204)
    with as_admin(world.settings) as conn:
        row = conn.execute(
            "SELECT status, trigger_message_id FROM app.lead_drafts WHERE id = %s", [draft["id"]]
        ).fetchone()
    assert row == {"status": "confirmed", "trigger_message_id": None}


def test_pending_draft_superseded_when_trigger_deleted_directly(env):
    """第 5 项外键兜底：跳过服务层，直接删除待确认草稿的触发记录。"""
    world, api = env
    fair = api.exhibition(world.a1)
    lead = api.lead(world.a1, fair["id"])
    message = api.message(world.a2, lead["conversation_id"])
    api.process(world.a2, message["id"])
    draft = api("GET", f"/leads/{lead['id']}", world.a2)["draft"]
    with world.sql(world.a2) as conn:
        assert conn.execute("DELETE FROM app.messages WHERE id = %s", [message["id"]]).rowcount == 1
    with as_admin(world.settings) as conn:
        row = conn.execute(
            "SELECT status, trigger_message_id FROM app.lead_drafts WHERE id = %s", [draft["id"]]
        ).fetchone()
    assert row == {"status": "superseded", "trigger_message_id": None}
    api(
        "POST",
        f"/lead-drafts/{draft['id']}/confirm",
        world.a1,
        {"revision": 1, "base_version": 0},
        409,
    )
    sql_fails(
        world,
        world.a1,
        "UPDATE app.lead_drafts SET status = 'confirmed' WHERE id = %s",
        [draft["id"]],
        "EA409",
    )


def test_lead_confirm_trigger_rejects_direct_writes(env):
    """第 16 项与第 5 项“确认顺序和内容”：客户资料只能经刚确认的草稿逐字写入。"""
    world, api = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)
    lead, _, old_draft = confirmed_lead(api, a1, fair["id"])
    for statement, params, state in [
        ("UPDATE app.leads SET confirmed_data = '{}'::jsonb WHERE id = %s", [lead["id"]], "EA409"),
        (
            "UPDATE app.leads SET confirmed_data = '{}'::jsonb, version = version + 2 "
            "WHERE id = %s",
            [lead["id"]],
            "EA409",
        ),
        (
            "UPDATE app.leads SET version = version + 1, confirmed_draft_id = %s WHERE id = %s",
            [old_draft["id"], lead["id"]],
            "EA409",
        ),
        ("UPDATE app.leads SET confirmed_by = %s WHERE id = %s", [a2["id"], lead["id"]], "42501"),
    ]:
        sql_fails(world, a2, statement, params, state)
    # 确认顺序与内容：草稿已确认，但写入客户的内容与草稿不同 → 拒绝。
    message = api.message(a1, lead["conversation_id"], "再补充")
    api.process(a1, message["id"])
    draft = api("GET", f"/leads/{lead['id']}", a1)["draft"]
    with pytest.raises(psycopg.Error) as error:
        with world.sql(a1) as conn:
            conn.execute(
                "UPDATE app.lead_drafts SET status = 'confirmed' WHERE id = %s", [draft["id"]]
            )
            conn.execute(
                "UPDATE app.leads SET confirmed_data = '{}'::jsonb, version = version + 1, "
                "confirmed_draft_id = %s WHERE id = %s",
                [draft["id"], lead["id"]],
            )
    assert sqlstate(error.value) == "EA409"
    # 先改客户、后确认草稿（旧顺序）同样被拒绝。
    with pytest.raises(psycopg.Error) as error:
        with world.sql(a1) as conn:
            conn.execute(
                "UPDATE app.leads l SET confirmed_data = d.candidate_data, version = l.version + 1,"
                " confirmed_draft_id = d.id FROM app.lead_drafts d WHERE d.id = %s AND l.id = %s",
                [draft["id"], lead["id"]],
            )
    assert sqlstate(error.value) == "EA409"


def test_exhibitions_and_team_settings(env):
    """第 6 项：展会创建人或管理员修改；团队设置只有管理员能改；成员能打开同事的展会。"""
    world, api = env
    a1, a2 = world.a1, world.a2
    own = api.exhibition(a2, "a2 的展会")
    assert own["created_by"] == a2["id"] and own["can_edit"] is True
    api("PATCH", f"/exhibitions/{own['id']}", a2, {"name": "a2 改名"})
    admins = api.exhibition(a1, "a1 的展会")
    opened = api("GET", f"/exhibitions/{admins['id']}", a2)
    assert opened["can_edit"] is False
    api("PATCH", f"/exhibitions/{admins['id']}", a2, {"name": "越权"}, 403)
    with world.sql(a2) as conn:
        assert (
            conn.execute(
                "UPDATE app.exhibitions SET name = 'x' WHERE id = %s", [admins["id"]]
            ).rowcount
            == 0
        )
    api("PATCH", f"/exhibitions/{own['id']}", a1, {"name": "管理员改名"})
    api("DELETE", f"/exhibitions/{own['id']}", a1, status=405)
    sql_fails(world, a1, "DELETE FROM app.exhibitions WHERE id = %s", [own["id"]], "42501")
    lead = api.lead(a2, admins["id"])
    api.message(a2, lead["conversation_id"], "在同事的展会里补记")
    names = {row["name"] for row in api("GET", "/exhibitions", a2)["items"]}
    assert names == {"管理员改名", "a1 的展会"}
    team = api("GET", "/team", a2)
    assert team["can_edit"] is False
    api("PATCH", "/team", a2, {"company_background": "越权"}, 403)
    api("PATCH", "/profile", a2, {"company_background": "越权"}, 403)
    sql_fails(world, a2, "SELECT app.update_team_settings('x', NULL, NULL, NULL)", (), "EA401")
    updated = api("PATCH", "/team", a1, {"company_name": "ACME", "product_glossary": "PP 袋"})
    assert updated["company_name"] == "ACME" and updated["can_edit"] is True
    assert api("GET", "/profile", a2)["product_glossary"] == "PP 袋"


def test_private_notes_and_assignment(env):
    """第 7、14 项：随手记只有持有人能看；分配后变成团队共享，录入人和时间不变。"""
    world, api = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", a1)
    captured = (datetime.now(UTC) - timedelta(days=2)).isoformat()
    note = api.message(a1, notes["id"], "a1 的随手记", client_captured_at=captured)
    a2_notes = api("GET", f"/exhibitions/{fair['id']}/conversation", a2)
    assert a2_notes["id"] != notes["id"] and a2_notes["messages"] == []
    api("GET", f"/conversations/{notes['id']}/messages", a2, status=404)
    api.message(a2, a2_notes["id"], "a2 的随手记")
    assert len(api("GET", f"/conversations/{notes['id']}/messages", a1)["items"]) == 1
    api("GET", f"/conversations/{a2_notes['id']}/messages", a1, status=404)  # 管理员也看不到
    for viewer, owner_conv in ((a2, notes), (a1, a2_notes)):
        with world.sql(viewer) as conn:
            assert (
                conn.execute(
                    "SELECT count(*) AS n FROM app.messages WHERE conversation_id = %s",
                    [owner_conv["id"]],
                ).fetchone()["n"]
                == 0
            )
    # 第 14 项：往别人的随手记会话插入记录被拒绝（EXISTS 与持有人检查）。
    for holder in (a1["id"], a2["id"]):
        sql_fails(
            world,
            a2,
            "INSERT INTO app.messages(id,team_id,created_by,conversation_id,conversation_kind,"
            "notes_holder_id,client_message_id,content,original_content,capture_kind,sequence,"
            "captured_at) VALUES (%s,%s,%s,%s,'notes',%s,%s,'x','x','text',9,now())",
            [uuid4(), a1["team_id"], a2["id"], notes["id"], holder, uuid4()],
        )
    a2_lead = api.lead(a2, fair["id"])
    routed = api.review(a1, note, "existing", a2_lead["id"])
    copy = api("GET", f"/leads/{a2_lead['id']}", a2)["messages"][0]
    assert copy["id"] == routed["records"][0]["routed_message_id"]
    assert copy["created_by"] == a1["id"] and copy["recorded_at"] == note["recorded_at"]
    for key in ("client_captured_at", "captured_at", "captured_at_corrected"):
        assert copy[key] == note[key], key
    assert copy["can_delete"] is False  # a2 不是录入人也不是管理员
    api("GET", f"/conversations/{notes['id']}/messages", a2, status=404)  # 原文仍是私人的


def test_profile_names_and_capture_time(env):
    """第 12 项：自动建团队、个人资料隔离、显示名、采集时间校正。"""
    world, api = env
    a1, a2, c = world.a1, world.a2, world.c
    # c 第一次调用 /me 就得到团队并成为管理员；并发调用只建一个团队。
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: api("GET", "/me", c), range(2)))
    assert results[0]["team"]["id"] == results[1]["team"]["id"]
    assert results[0]["role"] == "admin" and results[0]["team"]["can_edit"] is True
    with as_admin(world.settings) as conn:
        assert (
            conn.execute(
                "SELECT count(*) AS n FROM app.team_members WHERE user_id = %s", [c["id"]]
            ).fetchone()["n"]
            == 1
        )
    me = api("GET", "/me", a2)
    assert me["team"]["id"] == a1["team_id"] and me["role"] == "member"
    assert me["membership_epoch"] == a2["epoch"]
    with world.sql(a2) as conn:
        assert (
            conn.execute(
                "SELECT count(*) AS n FROM app.profiles WHERE user_id = %s", [a1["id"]]
            ).fetchone()["n"]
            == 0
        )
        names = {
            r["user_id"]: r["display_name"]
            for r in conn.execute("SELECT * FROM app.team_member_names()").fetchall()
        }
    assert names[uuid_of(a1)] == a1["email"].split("@")[0]
    saved = api("PATCH", "/profile", a1, {"name": "Alice Zhang", "email_signature": "Best"})
    assert saved["name"] == "Alice Zhang" and saved["email_signature"] == "Best"
    assert api("GET", "/me", a1)["display_name"] == "Alice Zhang"
    fair = api.exhibition(a1)
    lead = api.lead(a1, fair["id"])
    process_draft = api.message(a1, lead["conversation_id"])
    api.process(a1, process_draft["id"])
    assert api("GET", f"/leads/{lead['id']}", a1)["draft"]["confirmer_name"] == "Alice Zhang"
    # 采集时间：范围内原样采用；早于 90 天（EA-02b 起，原为 7 天）或晚于 5 分钟改用接收时间并标记，
    # 原始值保留。
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", a1)
    now = datetime.now(UTC)
    cases = [
        (now - timedelta(days=1), False),
        (now - timedelta(days=8), False),
        (now - timedelta(days=91), True),
        (now + timedelta(minutes=10), True),
        (None, False),
    ]
    for value, corrected in cases:
        extra = {"client_captured_at": value.isoformat()} if value else {}
        row = api.message(a1, notes["id"], "采集时间", **extra)
        assert row["captured_at_corrected"] is corrected
        if value is None:
            assert row["client_captured_at"] is None and row["captured_at"] == row["recorded_at"]
        elif corrected:
            assert row["captured_at"] == row["recorded_at"] and row["client_captured_at"]
        else:
            assert datetime.fromisoformat(row["captured_at"]) == value
    api(
        "POST",
        f"/conversations/{notes['id']}/messages",
        a1,
        {
            "client_message_id": str(uuid4()),
            "content": "x",
            "client_captured_at": "2026-12-21T10:00:00",
        },
        422,
    )


def uuid_of(user):
    from uuid import UUID

    return UUID(user["id"])


def test_no_identity_or_no_team_sees_nothing(env):
    """第 13 项：没有 app.user_id 或还没有团队时，业务表读出 0 行、写入被拒绝。"""
    world, api = env
    fair = api.exhibition(world.a1)
    api.lead(world.a1, fair["id"])
    for user in (None, world.c):
        with world.sql(user) as conn:
            for table in BUSINESS + ("teams", "team_members", "sync_receipts"):
                assert conn.execute(f"SELECT count(*) AS n FROM app.{table}").fetchone()["n"] == 0
            if user is None:
                assert (
                    conn.execute("SELECT status FROM app.load_actor()").fetchone()["status"]
                    == "none"
                )
        sql_fails(
            world,
            user,
            "INSERT INTO app.exhibitions(id,team_id,created_by,name,timezone,created_at,updated_at)"
            " VALUES (%s,%s,%s,'x','Europe/Paris',now(),now())",
            [uuid4(), world.a1["team_id"], user["id"] if user else world.a1["id"]],
            "42501",
        )
    no_team = {**world.c, "headers": dict(world.c["headers"])}
    api("GET", "/exhibitions", no_team, status=403)


def test_derived_rows_only_point_at_customer_conversations(env):
    """第 15 项：processing_runs/conversation_summaries 不能指向随手记会话或其中的记录。"""
    world, api = env
    a1 = world.a1
    fair = api.exhibition(a1)
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", a1)
    note = api.message(a1, notes["id"], "随手记")
    sql_fails(
        world,
        a1,
        "INSERT INTO app.processing_runs(id,team_id,created_by,message_id,message_kind,"
        "attempt_id,status,model_id,prompt_version) "
        "VALUES (%s,%s,%s,%s,'notes',%s,'running','m','p')",
        [uuid4(), a1["team_id"], a1["id"], note["id"], uuid4()],
        "23514",
    )
    sql_fails(
        world,
        a1,
        "INSERT INTO app.processing_runs(id,team_id,created_by,message_id,"
        "attempt_id,status,model_id,prompt_version) VALUES (%s,%s,%s,%s,%s,'running','m','p')",
        [uuid4(), a1["team_id"], a1["id"], note["id"], uuid4()],
        "23503",
    )
    sql_fails(
        world,
        a1,
        "INSERT INTO app.conversation_summaries(team_id,conversation_id,content,through_sequence,"
        "through_message_id,version,model_id,prompt_version,updated_by) "
        "VALUES (%s,%s,'x',1,%s,1,'m','p',%s)",
        [a1["team_id"], notes["id"], note["id"], a1["id"]],
        "23503",
    )


def test_inserts_cannot_bypass_confirm_trigger_or_draft_state_machine(env):
    """复核修复 2：两个触发器都只管 UPDATE，INSERT 策略要求新客户空白、新草稿 pending。"""
    world, api = env
    a1 = world.a1
    fair = api.exhibition(a1)
    lead, _, draft = confirmed_lead(api, a1, fair["id"])
    for columns, values in [
        ("confirmed_data", "'{}'::jsonb"),
        ("version", "1"),
        ("confirmed_by", f"'{a1['id']}'::uuid"),
        ("confirmed_at", "now()"),
        ("confirmed_draft_id", f"'{draft['id']}'::uuid"),
    ]:
        sql_fails(
            world,
            a1,
            f"INSERT INTO app.leads(id,team_id,created_by,exhibition_id,{columns}) "
            f"VALUES (%s,%s,%s,%s,{values})",
            [uuid4(), a1["team_id"], a1["id"], fair["id"]],
            "42501",
        )
    for columns, values in [
        ("status", "'confirmed'"),
        ("status", "'superseded'"),
        ("confirmed_at", "now()"),
    ]:
        sql_fails(
            world,
            a1,
            "INSERT INTO app.lead_drafts(id,team_id,created_by,lead_id,conversation_id,"
            f"base_version,candidate_data,confirmer_id,{columns}) "
            f"VALUES (%s,%s,%s,%s,%s,1,'{{}}'::jsonb,%s,{values})",
            [uuid4(), a1["team_id"], a1["id"], lead["id"], lead["conversation_id"], a1["id"]],
            "42501",
        )


def test_deleted_last_record_sequence_is_reused_with_correct_draft_and_summary(local_users):  # noqa: F811
    """ADR 复核：删除最后一条后，下一条复用该序号；整理生成的草稿和滚动摘要仍然正确。"""
    settings, (alice, _) = local_users
    app = create_app(settings)
    batches = []

    class Summarizer:
        model_id = "summary-test-only"

        async def summarize(self, data):
            batches.append([m["sequence"] for m in data.messages])
            return SummaryResult("早期摘要", self.model_id, {})

    with TestClient(app) as client:

        async def verify():
            unit = SqlLeadUnitOfWork(app.state.session_factory, UUID(alice["id"]))
            service = LeadService(unit, Model(), Summarizer())
            async with unit() as repo:
                fair = await repo.one(
                    "INSERT INTO app.exhibitions"
                    "(id,team_id,created_by,name,timezone,created_at,updated_at) "
                    "VALUES(:id,:team,:me,'复用序号','Europe/Paris',now(),now()) RETURNING *",
                    id=uuid4(),
                )
                lead = await repo.create(fair["id"], uuid4())
                for n in range(1, 13):
                    last = await repo.one(
                        "INSERT INTO app.messages(id,team_id,created_by,conversation_id,"
                        "conversation_kind,client_message_id,content,original_content,capture_kind,"
                        "sequence,captured_at) VALUES(:id,:team,:me,:conv,'lead',:key,:content,"
                        ":content,'text',:seq,now()) RETURNING *",
                        id=uuid4(),
                        conv=lead["conversation_id"],
                        key=uuid4(),
                        content=f"记录{n}",
                        seq=n,
                    )
                # 已确认草稿包含前 11 条，只剩第 12 条要整理（EA-06b 按记录集合判断）。
                rows = await repo.messages(lead["conversation_id"])
                confirmed = await repo.new_draft(
                    lead, sample_fields(), included=[str(m["id"]) for m in rows[:11]]
                )
                await repo.confirm(lead["id"], confirmed["id"])
            await service.retry(lead["id"], uuid4())
            assert (await run_all(service, unit, lead["id"]))["status"] == "succeeded"
            assert batches == [[1]]
            details = await service.details(lead["id"])
            assert details["messages"][-1]["delete_effect"] == "discard"
            await service.delete_lead_message(last["id"])
            async with unit() as repo:
                assert await repo.summary(lead["conversation_id"]) is None
            # 第 12 条只在待确认草稿里：删除后草稿作废；其余记录都在已确认资料里，不登记运行。
            details = await service.details(lead["id"])
            assert details["draft"] is None and details["processing"]["state"] == "idle"
            assert await unfinished(unit, lead["id"]) is None
            # 验收第 21 项：新记录复用第 12 号，但它是新的记录 ID，不算已整理，有自己的运行。
            reused = await service.submit(lead["conversation_id"], uuid4(), "新的第十二条")
            assert reused["sequence"] == 12 and reused["processing_state"] == "processing"
            run = await run_all(service, unit, lead["id"])
            assert run["status"] == "succeeded"
            assert run["context_snapshot"]["input_message_ids"] == [str(reused["id"])]
            details = await service.details(lead["id"])
            assert details["draft"]["trigger_message_id"] == reused["id"]
            assert details["draft"]["candidate_data"]["notes"] == "新的第十二条"
            assert [m["sequence"] for m in details["messages"]] == list(range(1, 13))
            assert {m["processing_state"] for m in details["messages"]} == {"processed"}
            async with unit() as repo:
                summary = await repo.summary(lead["conversation_id"])
            assert summary["through_sequence"] == 1 and summary["covered_count"] == 1
            assert all(batch == [1] for batch in batches)

        client.portal.call(verify)


def test_draft_trigger_must_be_in_the_same_customer(env):
    """QA EA-QA-06 D1：草稿的触发记录必须在同一客户的会话里，由外键保证（不靠策略子查询）。"""
    world, api = env
    a1, a3 = world.a1, world.a3
    fair = api.exhibition(a1)
    victim, _, _ = confirmed_lead(api, a1, fair["id"])
    own = api.lead(a3, fair["id"])
    my_msg = api.message(a3, own["conversation_id"], "a3 自己客户里的记录")
    base = (
        "INSERT INTO app.lead_drafts(id,team_id,created_by,lead_id,{conv}base_version,"
        "candidate_data,confirmer_id,trigger_message_id,trigger_message_kind) "
        "VALUES (%s,%s,%s,%s,{val}1,'{{\"company\":\"FORGED\"}}'::jsonb,%s,%s,'lead')"
    )
    # QA 原始复现（不带 conversation_id）：第一条 INSERT 就失败。
    sql_fails(
        world,
        a3,
        base.format(conv="", val=""),
        [uuid4(), a1["team_id"], a3["id"], victim["id"], a3["id"], my_msg["id"]],
        "23502",
    )
    # 带上受害客户的会话：触发记录不在这个会话里，五列外键拒绝。
    sql_fails(
        world,
        a3,
        base.format(conv="conversation_id,", val="%s,"),
        [
            uuid4(),
            a1["team_id"],
            a3["id"],
            victim["id"],
            victim["conversation_id"],
            a3["id"],
            my_msg["id"],
        ],
        "23503",
    )
    # 带上自己客户的会话：会话与草稿的客户不对应，三列外键拒绝。
    sql_fails(
        world,
        a3,
        base.format(conv="conversation_id,", val="%s,"),
        [
            uuid4(),
            a1["team_id"],
            a3["id"],
            victim["id"],
            own["conversation_id"],
            a3["id"],
            my_msg["id"],
        ],
        "23503",
    )
    detail = api("GET", f"/leads/{victim['id']}", a1)
    assert detail["version"] == 1 and detail["confirmed_data"]["company"] is None
    # 正常流程不受影响：同客户触发的 AI 草稿记下客户会话；删除触发记录后草稿被替代。
    api.process(a3, my_msg["id"])
    draft = api("GET", f"/leads/{own['id']}", a3)["draft"]
    assert draft["conversation_id"] == own["conversation_id"]
    api("DELETE", f"/lead-messages/{my_msg['id']}", a3, status=204)
    with as_admin(world.settings) as conn:
        row = conn.execute(
            "SELECT status, trigger_message_id, conversation_id FROM app.lead_drafts WHERE id = %s",
            [draft["id"]],
        ).fetchone()
    assert row["status"] == "superseded" and row["trigger_message_id"] is None
    assert str(row["conversation_id"]) == own["conversation_id"]
    sql_fails(
        world,
        a3,
        "UPDATE app.lead_drafts SET conversation_id = %s WHERE id = %s",
        [victim["conversation_id"], draft["id"]],
        "42501",
    )


def test_malformed_confirmed_data_is_tolerated(env):
    """QA EA-QA-06 D1 连带：数据库只保证是 JSON 对象；不合规的已存资料不让列表、详情、导出 500。"""
    world, api = env
    a1 = world.a1
    fair = api.exhibition(a1)
    good, _, _ = confirmed_lead(api, a1, fair["id"])
    bad_id, conversation_id = uuid4(), uuid4()
    # 用迁移角色直接写入（模拟绕过服务层的历史数据）：是 JSON 对象，但字段类型不对。
    with as_admin(world.settings) as conn:
        conn.execute(
            "INSERT INTO app.leads(id,team_id,created_by,exhibition_id,confirmed_data,version) "
            'VALUES (%s,%s,%s,%s,\'{"company": 123, "unknown": true}\'::jsonb,1)',
            [bad_id, a1["team_id"], a1["id"], fair["id"]],
        )
        conn.execute(
            "INSERT INTO app.conversations(id,team_id,created_by,kind,exhibition_id,lead_id) "
            "VALUES (%s,%s,%s,'lead',%s,%s)",
            [conversation_id, a1["team_id"], a1["id"], fair["id"], bad_id],
        )
        for statement in (
            "UPDATE app.leads SET confirmed_data = '[1,2]'::jsonb WHERE id = %s",
            "INSERT INTO app.lead_drafts(id,team_id,created_by,lead_id,conversation_id,"
            "base_version,candidate_data,confirmer_id) VALUES (gen_random_uuid(),%s,%s,%s,%s,1,"
            "'\"text\"'::jsonb,%s)",
        ):
            with pytest.raises(psycopg.Error) as error:
                with conn.transaction():
                    params = (
                        [bad_id]
                        if statement.startswith("UPDATE")
                        else [a1["team_id"], a1["id"], bad_id, conversation_id, a1["id"]]
                    )
                    conn.execute(statement, params)
            assert sqlstate(error.value) in ("23514", "EA409"), error.value
    items = api("GET", f"/exhibitions/{fair['id']}/leads", a1)["items"]
    assert {row["id"] for row in items} == {good["id"], str(bad_id)}
    assert api("GET", f"/leads/{bad_id}", a1)["confirmed_data"]["company"] == 123
    response = api.client.get(
        f"/api/v1/exhibitions/{fair['id']}/export.xlsx", headers=a1["headers"]
    )
    assert response.status_code == 200 and response.headers["X-Export-Skipped-Rows"] == "1"
    assert load_workbook(BytesIO(response.content)).active.max_row == 2  # 表头 + 正常客户
    manual = api("POST", f"/leads/{bad_id}/drafts", a1, {"base_version": 1}, 409)
    assert manual["error"]["code"] == "STORED_DATA_INVALID"
    # EA-05/06：建运行输入失败不让提交失败。运行在同一事务写成 failed（不调用模型），
    # 客户显示“整理失败”，失败类型 data_invalid；手动重试同样在建输入时失败。
    message = api.message(a1, str(conversation_id), "补记")
    assert message["processing"]["state"] == "failed"
    assert message["processing"]["failure_kind"] == "data_invalid"
    processed = api.process(a1, message["id"])
    assert processed["status"] == "failed" and processed["error_code"] == "STORED_DATA_INVALID"
    retried = api.retry(a1, str(bad_id))
    assert retried["run"]["error_code"] == "STORED_DATA_INVALID"
    assert retried["processing"]["failure_kind"] == "data_invalid"
