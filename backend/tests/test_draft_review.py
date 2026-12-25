"""EA-18 + EA-12 验收（ADR 0014 增补 B.1、C）：真实 PostgreSQL、真实 Auth，模型是替身。

覆盖：草稿最后编辑人只由触发器写；AI 原值只随 INSERT 写入；四种冲突原因带“谁、何时”；
重放核对（RECEIPT_MISMATCH）；多位客户提示、确认把关（SPLIT_UNDECIDED）、“不是多位客户”、
拆分（副本归拆分人、记录时间不变、客户按规则删除或保留）；提示表的 RLS、列授权和触发器。

模型替身用 v2 版本组（``lead-extraction-v2``）：原文含“两位客户”时返回两位，否则一位。
这里只验证管道；识别质量要用真实模型跑语料（需要 owner 批准费用），本文件不调用真实模型。
"""

import os
from uuid import UUID, uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from team_support import Api, World, as_admin, sqlstate
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1
from app.modules.leads.application.service import LeadService
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")

TWO = ({"name": "Anna Nowak", "detail": "波兰 · 家居网店"}, {"name": "Piotr", "detail": "超市采购"})
MULTI = "Anna Nowak 要样品；两位客户：旁边的 Piotr 是超市采购，也要报价。"


class Model:
    """v2 替身：原文含“两位客户”时识别到两位买家，否则一位；notes 带上原文便于区分草稿。"""

    model_id = "review-test-only"

    def __init__(self, prompt_version: str = "lead-extraction-v2") -> None:
        self.prompt_version = prompt_version

    async def extract(self, source):
        fields = {**sample_fields(), "notes": source.content[:2000]}
        changed = tuple(LeadFieldsV1.model_fields) if source.baseline is not None else None
        customers = None
        if self.prompt_version == "lead-extraction-v2":
            customers = TWO if "两位客户" in source.content else TWO[:1]
        return ExtractionResult(
            LeadFieldsV1.model_validate(fields), self.model_id, {}, 1, changed, customers
        )


@pytest.fixture
def env(local_users):  # noqa: F811
    settings, _ = local_users
    world = World(settings)
    app = create_app(settings)
    app.state.extractor = Model()
    try:
        with TestClient(app) as client:
            yield world, Api(client), app
    finally:
        world.auth.cleanup()


def processed_lead(api, user, fair_id, content="John 需要 500 个"):
    """建客户、提交一条记录并整理完，返回 (客户, 记录, 待确认草稿)。"""
    lead = api.lead(user, fair_id)
    message = api.message(user, lead["conversation_id"], content)
    api.process(user, message["id"])
    return lead, message, api("GET", f"/leads/{lead['id']}", user)["draft"]


def save(api, user, draft, status=200, **extra):
    body = {"revision": draft["revision"], "fields": draft["candidate_data"], **extra}
    return api("PATCH", f"/lead-drafts/{draft['id']}", user, body, status)


def confirm(api, user, draft, status=200, base_version=0, **extra):
    body = {"revision": draft["revision"], "base_version": base_version, **extra}
    return api("POST", f"/lead-drafts/{draft['id']}/confirm", user, body, status)


def shown(world, prompt_id) -> tuple[UUID, int]:
    """页面显示的那份草稿（拆分请求要带上，QA EA-QA-24）：提示所属客户当前的待确认草稿。

    客户已经不在（被别人的拆分删了）时给一个不存在的 ID：这时提示已决定，服务器在核对草稿之前
    就回答 409 ``SPLIT_PROMPT_DECIDED``。
    """
    with as_admin(world.settings) as conn:
        row = conn.execute(
            """SELECT d.id, d.revision FROM app.lead_drafts d
               JOIN app.split_prompts p ON p.lead_id = d.lead_id AND p.team_id = d.team_id
               WHERE p.id = %s AND d.status = 'pending'""",
            [str(prompt_id)],
        ).fetchone()
    return (row["id"], row["revision"]) if row else (uuid4(), 1)


def split_via(api, world, user, prompt_id, body=None, status=200, *, draft=None):
    """``POST /split-prompts/{id}/split``，带上页面显示的草稿（默认当前的待确认草稿）。"""
    draft_id, revision = shown(world, prompt_id) if draft is None else draft
    body = {"draft_id": str(draft_id), "revision": revision, **(body or {})}
    return api("POST", f"/split-prompts/{prompt_id}/split", user, body, status)


def name_of(api, user) -> str:
    return api("GET", "/me", user)["display_name"]


def details(error: dict) -> dict:
    return error["error"].get("details") or {}


def reason(error: dict) -> str | None:
    return details(error).get("reason")


# ---- EA-18：最后编辑人、AI 原值 ----


def test_editor_is_written_by_the_trigger_and_ai_values_only_on_insert(env):
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a2)
    lead, _, draft = processed_lead(api, a2, fair["id"])
    assert draft["updated_by"] is None and draft["updated_at"] is None
    assert draft["updated_by_name"] is None
    assert draft["ai_candidate_data"] == draft["candidate_data"]

    edited = save(api, a1, {**draft, "candidate_data": {**draft["candidate_data"], "moq": "300"}})
    assert edited["updated_by"] == a1["id"] and edited["updated_at"] is not None
    assert edited["updated_by_name"] == name_of(api, a1)
    assert edited["ai_candidate_data"]["moq"] != "300"  # AI 原值不随编辑变化

    # 应用角色写不了这三列（没有列级 UPDATE 授权）。
    for column, value in (
        ("updated_by", a2["id"]),
        ("updated_at", "2026-01-01T00:00:00Z"),
        ("ai_candidate_data", "{}"),
    ):
        with pytest.raises(psycopg.Error) as error:
            with world.sql(a1) as conn:
                conn.execute(
                    f"UPDATE app.lead_drafts SET {column} = %s WHERE id = %s",
                    [value, draft["id"]],
                )
        assert sqlstate(error.value) == "42501", column

    # 手工草稿（修改已确认资料）没有 AI 原值，界面不标“你改过”。
    confirm(api, a2, edited)
    manual = api("POST", f"/leads/{lead['id']}/drafts", a2, {"base_version": 1})
    assert manual["ai_candidate_data"] is None


# ---- EA-18：四种冲突原因 ----


def test_conflicts_carry_reason_who_and_when(env):
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a2)
    lead, _, draft = processed_lead(api, a2, fair["id"])

    # DRAFT_EDITED：管理员先改了，a2 用旧 revision 保存或确认。
    save(api, a1, draft)
    error = save(api, a2, draft, status=409)
    assert error["error"]["code"] == "DRAFT_STATE_CHANGED"
    assert details(error)["reason"] == "DRAFT_EDITED"
    assert details(error)["by_name"] == name_of(api, a1) and details(error)["by_me"] is False
    assert details(error)["at"]
    assert reason(confirm(api, a2, draft, status=409)) == "DRAFT_EDITED"

    # DRAFT_SUPERSEDED：a2 自己补记，新草稿替代旧草稿；by_me = True（界面不写括号）。
    current = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    message = api.message(a2, lead["conversation_id"], "John 又说数量改成 800")
    api.process(a2, message["id"])
    error = save(api, a2, current, status=409)
    assert details(error)["reason"] == "DRAFT_SUPERSEDED"
    assert details(error)["by_me"] is True and details(error)["by_name"] == name_of(api, a2)

    # LEAD_CONFIRMED：管理员确认了最新草稿，a2 拿着同一份再确认（不是重放，换了编号）。
    latest = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    confirm(api, a1, latest)
    error = confirm(api, a2, latest, status=409)
    assert details(error)["reason"] == "LEAD_CONFIRMED"
    assert details(error)["by_name"] == name_of(api, a1)
    confirmed = api("GET", f"/leads/{lead['id']}", a2)
    assert confirmed["confirmed_by_name"] == name_of(api, a1)

    # RECORD_DELETED：唯一的记录被删，草稿作废、没有新草稿；不带谁和何时。
    other, record, pending = processed_lead(api, a2, fair["id"])
    api("DELETE", f"/lead-messages/{record['id']}", a2, status=204)
    error = save(api, a2, pending, status=409)
    assert details(error) == {
        "reason": "RECORD_DELETED",
        "by_name": None,
        "at": None,
        "by_me": False,
    }


# ---- EA-18 第 9 条：重放核对 ----


def test_replays_pass_and_reused_ids_on_another_draft_are_rejected(env):
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    _, _, first = processed_lead(api, a2, fair["id"])
    _, _, second = processed_lead(api, a2, fair["id"])

    edit_id = str(uuid4())
    saved = save(api, a2, first, request_id=edit_id)
    assert saved["revision"] == 2
    assert save(api, a2, first, request_id=edit_id)["revision"] == 2  # 真正的重放
    error = save(api, a2, second, status=409, request_id=edit_id)  # 另一份草稿 revision 仍是 1
    assert error["error"]["code"] == "RECEIPT_MISMATCH"

    confirm_id = str(uuid4())
    confirm(api, a2, saved, request_id=confirm_id)
    assert confirm(api, a2, saved, request_id=confirm_id)["version"] == 1  # 重放
    error = confirm(api, a2, second, status=409, request_id=confirm_id)  # 另一份仍待确认
    assert error["error"]["code"] == "RECEIPT_MISMATCH"


# ---- EA-12：提示、把关、“不是多位客户” ----


def test_multi_customer_prompt_gates_confirmation_until_not_multiple(env):
    world, api, _ = env
    a1, a2, a3 = world.a1, world.a2, world.a3
    fair = api.exhibition(a2)
    lead, record, draft = processed_lead(api, a2, fair["id"], MULTI)
    prompt = draft["split_prompt"]
    assert prompt["kind"] == "record" and prompt["mentions"] == list(TWO)
    assert prompt["customer_count"] == 2 and prompt["copy_count"] == 2
    assert prompt["can_decide"] and prompt["can_split"] and prompt["deletes_customer"]
    assert prompt["other_recorder_names"] == []

    # 只读查看者（不是确认人、不是管理员）看得到提示，没有按钮。
    seen = api("GET", f"/leads/{lead['id']}", a3)["draft"]["split_prompt"]
    assert seen["id"] == prompt["id"] and not seen["can_decide"] and not seen["can_split"]
    api("POST", f"/split-prompts/{prompt['id']}/decision", a3, {"decision": "not_multiple"}, 403)

    # 没选就确认：409 SPLIT_UNDECIDED；存草稿不挡。
    error = confirm(api, a2, draft, status=409)
    assert error["error"]["code"] == "SPLIT_UNDECIDED"
    draft = save(api, a2, draft)
    assert draft["split_prompt"]["id"] == prompt["id"]

    decided = api(
        "POST", f"/split-prompts/{prompt['id']}/decision", a2, {"decision": "not_multiple"}
    )
    assert decided["draft"]["split_prompt"] is None
    # 同一个选择的重试原样成功；之后不能再拆。
    api("POST", f"/split-prompts/{prompt['id']}/decision", a2, {"decision": "not_multiple"})
    error = split_via(api, world, a2, prompt["id"], {}, 409)
    assert error["error"]["code"] == "SPLIT_PROMPT_DECIDED"
    confirm(api, a2, draft)

    with as_admin(world.settings) as conn:
        row = conn.execute(
            "SELECT * FROM app.split_prompts WHERE id = %s", [prompt["id"]]
        ).fetchone()
    # 已决定的行不留客户姓名，记下谁、何时（误报统计）。
    assert row["decision"] == "not_multiple" and row["mentions"] is None
    assert str(row["decided_by"]) == a2["id"] and row["decided_at"] is not None
    assert row["prompt_version"] == "lead-extraction-v2"
    assert [str(i) for i in row["message_ids"]] == [record["id"]]
    assert a1  # 管理员在别的用例里覆盖


def test_supplement_prompt_and_v1_never_prompts(env):
    world, api, app = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, _, draft = processed_lead(api, a2, fair["id"])
    assert draft["split_prompt"] is None
    message = api.message(a2, lead["conversation_id"], "John 说他朋友，两位客户之一的 Piotr 也要货")
    api.process(a2, message["id"])
    draft = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    assert draft["split_prompt"]["kind"] == "supplement"

    # v1（默认配置）：不检测，没有提示、没有把关。
    app.state.extractor = Model("lead-extraction-v1")
    other, _, plain = processed_lead(api, a2, fair["id"], MULTI)
    assert plain["split_prompt"] is None
    confirm(api, a2, plain)


# ---- EA-12：拆分 ----


def notes_of(api, user, fair_id) -> list[dict]:
    notes = api("GET", f"/exhibitions/{fair_id}/conversation", user)
    return notes["messages"]


def test_split_only_record_deletes_customer_and_keeps_record_time(env):
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, record, draft = processed_lead(api, a2, fair["id"], MULTI)
    prompt = draft["split_prompt"]
    request_id = str(uuid4())
    result = split_via(api, world, a2, prompt["id"], {"request_id": request_id})
    assert result["lead_deleted"] is True and result["holder_name"] == name_of(api, a2)
    assert len(result["copies"]) == 2
    for copy in result["copies"]:
        assert copy["content"] == MULTI and copy["created_by"] == a2["id"]
        assert copy["conversation_kind"] == "notes" and copy["resolution"] == "needs_selection"
        assert copy["captured_at"] == record["captured_at"]
        assert copy["recorded_at"] == record["recorded_at"]
    api("GET", f"/leads/{lead['id']}", a2, status=404)
    assert len(notes_of(api, a2, fair["id"])) == 2

    # 重放：原样成功；同一个编号用在别的提示上 → RECEIPT_MISMATCH。
    replay = split_via(api, world, a2, prompt["id"], {"request_id": request_id})
    assert replay["replayed"] is True
    _, _, other = processed_lead(api, a2, fair["id"], MULTI)
    error = split_via(api, world, a2, other["split_prompt"]["id"], {"request_id": request_id}, 409)
    assert error["error"]["code"] == "RECEIPT_MISMATCH"

    # 日志行在客户删除后仍然在（没有外键），不含姓名。
    with as_admin(world.settings) as conn:
        row = conn.execute(
            "SELECT * FROM app.split_prompts WHERE id = %s", [prompt["id"]]
        ).fetchone()
    assert row["decision"] == "split" and row["mentions"] is None


def test_split_is_one_transaction(env, monkeypatch):
    """架构师条件（2026-12-23）：写完选择之后删除原记录失败，整个拆分回滚。

    提示仍未决定（触发器写的 decided_by/decided_at 也没留下、mentions 还在）、原记录都在、
    拆分人的随手记里一条副本都没有，回执也没占用（同一个编号重试时照常拆分）。
    """
    world, api, app = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, record, draft = processed_lead(api, a2, fair["id"], MULTI)
    prompt_id = draft["split_prompt"]["id"]
    service = LeadService(SqlLeadUnitOfWork(app.state.session_factory, UUID(a2["id"])), Model())
    decided_before_failure = []

    async def fail_after_decision(repo, lead, message):
        row = await repo.split_prompt(UUID(prompt_id))
        decided_before_failure.append(row["decision"])
        raise RuntimeError("deletion failed after the decision was written")

    monkeypatch.setattr(LeadService, "_delete_record", staticmethod(fail_after_decision))
    request_id = uuid4()

    async def split():
        return await service.split(UUID(prompt_id), request_id, *shown(world, UUID(prompt_id)))

    with pytest.raises(RuntimeError):
        api.client.portal.call(split)
    assert decided_before_failure == ["split"]  # 失败发生在选择写入之后
    with as_admin(world.settings) as conn:
        row = conn.execute("SELECT * FROM app.split_prompts WHERE id = %s", [prompt_id]).fetchone()
        records = conn.execute(
            "SELECT id FROM app.messages WHERE conversation_id = %s", [lead["conversation_id"]]
        ).fetchall()
        copies = conn.execute(
            "SELECT id FROM app.messages "
            "WHERE conversation_kind = 'notes' AND notes_holder_id = %s",
            [a2["id"]],
        ).fetchall()
    assert row["decision"] is None and row["decided_by"] is None and row["decided_at"] is None
    assert row["mentions"] == list(TWO)
    assert [str(r["id"]) for r in records] == [record["id"]]
    assert copies == []

    # 同一个编号重试：回执没有被占用，照常拆分。
    monkeypatch.undo()
    result = split_via(api, world, a2, prompt_id, {"request_id": str(request_id)})
    assert result["lead_deleted"] is True and len(result["copies"]) == 2


def test_split_keeps_confirmed_customer_and_other_records(env):
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, _, draft = processed_lead(api, a2, fair["id"])
    confirm(api, a2, draft)
    message = api.message(a2, lead["conversation_id"], "两位客户：John 的同事 Piotr 也要报价")
    api.process(a2, message["id"])
    prompt = api("GET", f"/leads/{lead['id']}", a2)["draft"]["split_prompt"]
    assert prompt["kind"] == "supplement" and not prompt["deletes_customer"]
    result = split_via(api, world, a2, prompt["id"], {})
    assert result["lead_deleted"] is False
    api.drain()
    after = api("GET", f"/leads/{lead['id']}", a2)
    assert [m["id"] for m in after["messages"]] != [] and message["id"] not in {
        m["id"] for m in after["messages"]
    }
    assert after["confirmed_data"] is not None


def test_admin_split_copies_go_to_the_admin_and_colleague_batch_cannot_be_split(env):
    world, api, _ = env
    a1, a2, a3 = world.a1, world.a2, world.a3
    fair = api.exhibition(a2)
    lead, record, draft = processed_lead(api, a2, fair["id"], MULTI)
    prompt = api("GET", f"/leads/{lead['id']}", a1)["draft"]["split_prompt"]
    assert prompt["can_split"] and prompt["other_recorder_names"] == [name_of(api, a2)]
    result = split_via(api, world, a1, prompt["id"], {})
    assert {copy["created_by"] for copy in result["copies"]} == {a1["id"]}
    assert {copy["notes_holder_id"] for copy in result["copies"]} == {a1["id"]}
    assert result["copies"][0]["captured_at"] == record["captured_at"]
    assert notes_of(api, a2, fair["id"]) == []

    # 这一批里有同事录的记录：确认人能选“不是”，不能拆（不是管理员）。
    # a3 补记后草稿的确认人是 a3（触发记录的录入人）；提示直接写进表，批里有 a2 和 a3 的记录。
    lead, mine, _ = processed_lead(api, a2, fair["id"], "John 需要 500 个")
    theirs = api.message(a3, lead["conversation_id"], "Piotr 也来了")
    api.drain()
    with world.sql(a3) as conn:
        conn.execute(
            """INSERT INTO app.split_prompts
               (id, team_id, created_by, lead_id, run_id, message_ids, mentions, prompt_version)
               VALUES (%s, %s, %s, %s, %s, %s::uuid[], %s::jsonb, 'lead-update-v2')""",
            [
                str(uuid4()),
                a3["team_id"],
                a3["id"],
                lead["id"],
                str(uuid4()),
                [mine["id"], theirs["id"]],
                '[{"name": "John", "detail": null}, {"name": "Piotr", "detail": null}]',
            ],
        )
    draft = api("GET", f"/leads/{lead['id']}", a3)["draft"]
    assert draft["confirmer_id"] == a3["id"]
    prompt = draft["split_prompt"]
    assert prompt["can_decide"] and not prompt["can_split"]
    split_via(api, world, a3, prompt["id"], {}, 403)
    assert api("GET", f"/leads/{lead['id']}", a1)["draft"]["split_prompt"]["can_split"]


# ---- 增补 C：表的 RLS、授权和触发器 ----


def test_split_prompt_table_rules(env):
    world, api, _ = env
    a1, a2, a3, b1 = world.a1, world.a2, world.a3, world.b1
    fair = api.exhibition(a2)
    lead, _, draft = processed_lead(api, a2, fair["id"], MULTI)
    prompt_id = draft["split_prompt"]["id"]

    # 跨团队：看不到、改不了（404）。
    # 别的团队看不到（RLS），和作废、不存在的提示一样回答 SPLIT_PROMPT_STALE，不泄露什么、不改什么。
    error = api(
        "POST", f"/split-prompts/{prompt_id}/decision", b1, {"decision": "not_multiple"}, 409
    )
    assert error["error"]["code"] == "SPLIT_PROMPT_STALE"
    with world.sql(b1) as conn:
        assert conn.execute("SELECT * FROM app.split_prompts").fetchall() == []

    def fails(user, statement, params, state):
        with pytest.raises(psycopg.Error) as error:
            with world.sql(user) as conn:
                conn.execute(statement, params)
        assert sqlstate(error.value) == state, error.value

    # 只能改 decision：别的列没有授权。
    fails(a2, "UPDATE app.split_prompts SET mentions = NULL WHERE id = %s", [prompt_id], "42501")
    fails(
        a2,
        "UPDATE app.split_prompts SET decided_by = %s WHERE id = %s",
        [a2["id"], prompt_id],
        "42501",
    )
    # 不能确认这份草稿的成员不能写选择（触发器）。
    fails(
        a3,
        "UPDATE app.split_prompts SET decision = 'not_multiple' WHERE id = %s",
        [prompt_id],
        "EA402",
    )
    # INSERT 只能以自己的名义、未决定。
    fails(
        a2,
        """INSERT INTO app.split_prompts
           (id, team_id, created_by, lead_id, run_id, message_ids, prompt_version, decision)
           VALUES (%s, %s, %s, %s, %s, ARRAY[%s]::uuid[], 'v', 'split')""",
        [str(uuid4()), a2["team_id"], a2["id"], lead["id"], str(uuid4()), str(uuid4())],
        "42501",
    )
    with world.sql(a2) as conn:
        conn.execute(
            "UPDATE app.split_prompts SET decision = 'not_multiple' WHERE id = %s", [prompt_id]
        )
    # 只能写一次；已决定的行删不掉（DELETE 策略只允许未决定的）。
    fails(a1, "UPDATE app.split_prompts SET decision = 'split' WHERE id = %s", [prompt_id], "EA409")
    with world.sql(a1) as conn:
        gone = conn.execute(
            "DELETE FROM app.split_prompts WHERE id = %s RETURNING id", [prompt_id]
        ).fetchall()
    assert gone == []

    # 删除客户时，它未决定的提示一起删掉（不留姓名）；已决定的保留。
    other, _, pending = processed_lead(api, a2, fair["id"], MULTI)
    open_id = pending["split_prompt"]["id"]
    api("DELETE", f"/leads/{other['id']}", a2, status=204)
    with as_admin(world.settings) as conn:
        ids = {
            str(row["id"])
            for row in conn.execute(
                "SELECT id FROM app.split_prompts WHERE id IN (%s, %s)", [open_id, prompt_id]
            ).fetchall()
        }
    assert ids == {prompt_id}


# ---- Designer 验收的问题：确认结果不明确或正在确认时“存草稿再离开” ----


def test_late_save_never_turns_confirmed_data_back_into_a_draft(env):
    """确认已经在服务器上成功（客户端还不知道），之后到的保存只能被拒绝，不会把已确认的改回草稿。

    反过来的顺序（保存先拿到客户锁、确认后到）：保存成功（草稿仍待确认），确认被拒
    （DRAFT_EDITED，by_me），客户没被确认——两种顺序都不丢已确认的资料，也不丢用户的修改。
    """
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, _, draft = processed_lead(api, a2, fair["id"])
    confirm(api, a2, draft)
    before = api("GET", f"/leads/{lead['id']}", a2)
    assert before["version"] == 1 and before["draft"] is None
    edited = {**draft["candidate_data"], "quantity": "离开前想存的数量"}
    error = save(api, a2, {**draft, "candidate_data": edited}, status=409)
    assert error["error"]["code"] == "DRAFT_STATE_CHANGED"
    assert details(error)["reason"] == "LEAD_CONFIRMED" and details(error)["by_me"] is True
    after = api("GET", f"/leads/{lead['id']}", a2)
    assert after["version"] == 1 and after["confirmed_data"] == before["confirmed_data"]
    assert after["draft"] is None  # 没有新的待确认草稿
    # 数据库兜底：直接改已确认的草稿也被触发器拒绝。
    with pytest.raises(psycopg.Error) as failure:
        with world.sql(a2) as conn:
            conn.execute(
                "UPDATE app.lead_drafts SET candidate_data = candidate_data WHERE id = %s",
                [draft["id"]],
            )
    assert sqlstate(failure.value) in {"EA409", "42501"}

    # 反过来：保存先到，确认拿着旧 revision 后到。
    other, _, pending = processed_lead(api, a2, fair["id"])
    save(api, a2, {**pending, "candidate_data": {**pending["candidate_data"], "moq": "300"}})
    error = confirm(api, a2, pending, status=409)
    assert details(error)["reason"] == "DRAFT_EDITED"
    still = api("GET", f"/leads/{other['id']}", a2)
    assert still["version"] == 0 and still["draft"]["candidate_data"]["moq"] == "300"


# ---- EA-12 v2 打开前必须修好的第 5 条：两人同时拆分 ----


def test_second_split_or_decision_gets_who_when_and_decision_not_404(env):
    """别人已经拆分（连客户一起删了）或已经选了“只有 1 位客户”：拆分和选择都是 409
    ``SPLIT_PROMPT_DECIDED``，带决定、谁、何时、这批记录条数，而不是 404“请求的资源不存在。”。"""
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a2)
    lead, _, draft = processed_lead(api, a2, fair["id"], MULTI)
    prompt_id = draft["split_prompt"]["id"]
    # 管理员先拆分：客户唯一的记录被拆走，客户随拆分删除。
    assert split_via(api, world, a1, prompt_id, {})["lead_deleted"] is True
    api("GET", f"/leads/{lead['id']}", a2, status=404)
    for path, body in (
        (
            f"/split-prompts/{prompt_id}/split",
            {"draft_id": draft["id"], "revision": draft["revision"]},
        ),
        (f"/split-prompts/{prompt_id}/decision", {"decision": "not_multiple"}),
    ):
        error = api("POST", path, a2, body, 409)
        assert error["error"]["code"] == "SPLIT_PROMPT_DECIDED"
        found = details(error)
        assert found["decision"] == "split" and found["by_name"] == name_of(api, a1)
        assert found["at"] is not None and found["by_me"] is False
        assert found["record_count"] == 1

    # 别人选了“只有 1 位客户”，我再拆：同一个 409，决定是 not_multiple（界面用另一句标题）。
    _, _, other = processed_lead(api, a2, fair["id"], MULTI)
    other_id = other["split_prompt"]["id"]
    api("POST", f"/split-prompts/{other_id}/decision", a1, {"decision": "not_multiple"})
    error = split_via(api, world, a2, other_id, {}, 409)
    assert details(error)["decision"] == "not_multiple"
    assert details(error)["by_name"] == name_of(api, a1)


# ---- EA-12 v2 打开前必须修好的第 3 条：拆空的客户随拆分删除（PO 决定 (b)，tb0010） ----


def colleague_customer_with_my_record(api, creator, splitter, fair_id, *, creator_record=False):
    """creator 建客户（可选先录一条自己的记录），splitter 录一条“两位客户”并整理完。

    返回 (客户, splitter 的记录, splitter 看到的提示)。草稿的确认人是 splitter（触发记录的录入人），
    这一批只有 splitter 自己的记录，所以 splitter 能拆分（``can_split``）。
    """
    lead = api.lead(creator, fair_id)
    if creator_record:
        api.process(creator, api.message(creator, lead["conversation_id"])["id"])
    record = api.message(splitter, lead["conversation_id"], MULTI)
    api.process(splitter, record["id"])
    draft = api("GET", f"/leads/{lead['id']}", splitter)["draft"]
    assert draft["confirmer_id"] == splitter["id"]
    return lead, record, draft["split_prompt"]


def counts_agree(api, user, fair_id) -> tuple[int, int]:
    """导出摘要的“未确认”和客户列表的“待处理”两个数。"""
    unconfirmed = api("GET", f"/exhibitions/{fair_id}/export/summary", user)["unconfirmed"]
    pending = api("GET", f"/exhibitions/{fair_id}/leads", user)["counts"]["pending"]
    return unconfirmed, pending


def test_a_member_split_empties_colleague_customer_and_deletes_it(env):
    """(a) 成员把同事建的、从没确认过的客户的全部记录拆走：客户删除，副本在拆分人随手记里，
    ``lead_deleted`` 为 true；确认面板上同样写“会删除客户”。导出摘要和待处理数一致。"""
    world, api, _ = env
    a2, a3 = world.a2, world.a3
    fair = api.exhibition(a2)
    lead, record, prompt = colleague_customer_with_my_record(api, a2, a3, fair["id"])
    assert prompt["can_split"] and prompt["deletes_customer"]  # 以前非创建人这里是 false
    result = split_via(api, world, a3, prompt["id"], {})
    assert result["lead_deleted"] is True and len(result["copies"]) == 2
    assert {c["notes_holder_id"] for c in result["copies"]} == {a3["id"]}
    api("GET", f"/leads/{lead['id']}", a2, status=404)
    assert [m["content"] for m in notes_of(api, a3, fair["id"])] == [MULTI, MULTI]
    assert counts_agree(api, a2, fair["id"]) == (0, 0)
    assert record  # 记录本身随拆分删除（见 test_split_only_record_deletes_customer...）


def test_b_split_keeps_colleague_customer_with_another_record(env):
    """(b) 同样的拆分，但客户里还剩一条别的记录：客户保留，按剩下的记录重新整理。"""
    world, api, _ = env
    a2, a3 = world.a2, world.a3
    fair = api.exhibition(a2)
    lead, _, prompt = colleague_customer_with_my_record(
        api, a2, a3, fair["id"], creator_record=True
    )
    assert prompt["can_split"] and not prompt["deletes_customer"]
    assert split_via(api, world, a3, prompt["id"], {})["lead_deleted"] is False
    api.drain()
    after = api("GET", f"/leads/{lead['id']}", a2)
    assert [m["created_by"] for m in after["messages"]] == [a2["id"]]
    assert after["draft"] is not None and after["draft"]["split_prompt"] is None


def test_c_split_keeps_confirmed_customer_without_records(env):
    """(c) 客户确认过、拆分后一条记录都不剩：客户保留（有过确认资料的客户永远不会自动删除）。"""
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, first, draft = processed_lead(api, a2, fair["id"])
    confirm(api, a2, draft)
    api("DELETE", f"/lead-messages/{first['id']}", a2, status=204)
    message = api.message(a2, lead["conversation_id"], "两位客户：John 的同事 Piotr 也要报价")
    api.process(a2, message["id"])
    prompt = api("GET", f"/leads/{lead['id']}", a2)["draft"]["split_prompt"]
    assert not prompt["deletes_customer"]
    assert split_via(api, world, a2, prompt["id"], {})["lead_deleted"] is False
    after = api("GET", f"/leads/{lead['id']}", a2)
    assert after["messages"] == [] and after["confirmed_data"] is not None


def delete_rows(world, user, lead_id) -> int:
    """以 app_runtime 和 ``user`` 的身份直接 DELETE，返回删到的行数（RLS 不放行就是 0）。"""
    with world.sql(user) as conn:
        return len(
            conn.execute("DELETE FROM app.leads WHERE id = %s RETURNING id", [lead_id]).fetchall()
        )


def test_d_delete_policy_lets_members_delete_only_empty_never_confirmed_customers(env):
    """(d) tb0010 的 ``leads_delete``：成员删同事的客户，只有拆空、从没确认过、没有待确认草稿时
    删到 1 行；有记录、确认过、有待确认草稿、别的团队都是 0 行。"""
    world, api, _ = env
    a2, a3, b1 = world.a2, world.a3, world.b1
    fair = api.exhibition(a2)

    with_record, _, _ = processed_lead(api, a2, fair["id"])
    assert delete_rows(world, a3, with_record["id"]) == 0

    confirmed, record, draft = processed_lead(api, a2, fair["id"])
    confirm(api, a2, draft)
    api("DELETE", f"/lead-messages/{record['id']}", a2, status=204)
    assert api("GET", f"/leads/{confirmed['id']}", a2)["messages"] == []
    assert delete_rows(world, a3, confirmed["id"]) == 0

    # 待确认草稿：AI 草稿的触发记录必须在客户会话里（外键），没有记录就没有 AI 草稿；
    # 能造出来的是确认过的客户上的手工草稿（同时也被“确认过”挡住）。
    manual = api("POST", f"/leads/{confirmed['id']}/drafts", a2, {"base_version": 1})
    assert manual["status"] == "pending"
    assert delete_rows(world, a3, confirmed["id"]) == 0

    empty = api.lead(a2, fair["id"])
    assert delete_rows(world, b1, empty["id"]) == 0  # 别的团队
    assert delete_rows(world, a3, empty["id"]) == 1  # 拆空、从没确认过
    api("GET", f"/leads/{empty['id']}", a2, status=404)


def test_f_delete_endpoint_still_requires_creator_or_admin(env):
    """(f) 只有拆分走新的删除条件：``DELETE /leads/{id}`` 和删除预览仍然只给创建人或管理员。"""
    world, api, _ = env
    a2, a3 = world.a2, world.a3
    fair = api.exhibition(a2)
    empty = api.lead(a2, fair["id"])
    api("GET", f"/leads/{empty['id']}/delete-summary", a3, status=403)
    api("DELETE", f"/leads/{empty['id']}", a3, status=403)
    api("GET", f"/leads/{empty['id']}", a2)


def test_e_record_submitted_during_split_and_the_other_order(env, monkeypatch):
    """(e) 两个会话。拆分拿着客户锁时提交的记录：拆分删除客户后，那次提交得到 404，
    没有记录写进被删的客户。反过来，记录先拿到锁、写进客户：拆分后还剩一条记录，客户保留。"""
    import asyncio

    world, api, app = env
    a2, a3 = world.a2, world.a3
    fair = api.exhibition(a2)
    factory = app.state.session_factory

    def service(user):
        return LeadService(SqlLeadUnitOfWork(factory, UUID(user["id"])), Model())

    # 顺序一：拆分先拿到锁。在删除原记录时停住，另一个会话提交记录（会等客户锁）。
    lead, _, prompt = colleague_customer_with_my_record(api, a2, a3, fair["id"])
    original_delete = LeadService._delete_record
    reached, release = asyncio.Event(), asyncio.Event()

    async def paused_delete(repo, lead_row, message):
        reached.set()
        await release.wait()
        await original_delete(repo, lead_row, message)

    async def split_while_submitting():
        split = asyncio.create_task(
            service(a3).split(UUID(prompt["id"]), uuid4(), *shown(world, UUID(prompt["id"])))
        )
        await reached.wait()
        submit = asyncio.create_task(
            service(a2).submit(UUID(lead["conversation_id"]), uuid4(), "John 又来了")
        )
        await asyncio.sleep(0.5)
        assert not submit.done()  # 在等客户锁
        release.set()
        return await split, await asyncio.gather(submit, return_exceptions=True)

    monkeypatch.setattr(LeadService, "_delete_record", staticmethod(paused_delete))
    result, (submitted,) = api.client.portal.call(split_while_submitting)
    monkeypatch.undo()
    assert result["lead_deleted"] is True
    assert type(submitted).__name__ == "NotFound"
    api("GET", f"/leads/{lead['id']}", a2, status=404)
    with as_admin(world.settings) as conn:
        left = conn.execute(
            "SELECT count(*) AS n FROM app.messages WHERE content = 'John 又来了'"
        ).fetchone()
    assert left["n"] == 0

    # 顺序二：记录先拿到锁（停在提交事务里），拆分后到；拆分后还剩这条记录，客户保留。
    lead, _, prompt = colleague_customer_with_my_record(api, a2, a3, fair["id"])
    original_reconcile = LeadService._reconcile
    reached, release = asyncio.Event(), asyncio.Event()

    async def paused_reconcile(self, repo, lead_row, dispatch, **kwargs):
        if not reached.is_set():
            reached.set()
            await release.wait()
        return await original_reconcile(self, repo, lead_row, dispatch, **kwargs)

    async def submit_while_splitting():
        submit = asyncio.create_task(
            service(a2).submit(UUID(lead["conversation_id"]), uuid4(), "John 又来了")
        )
        await reached.wait()
        split = asyncio.create_task(
            service(a3).split(UUID(prompt["id"]), uuid4(), *shown(world, UUID(prompt["id"])))
        )
        await asyncio.sleep(0.5)
        assert not split.done()  # 在等客户锁
        release.set()
        await submit
        return await asyncio.gather(split, return_exceptions=True)

    monkeypatch.setattr(LeadService, "_reconcile", paused_reconcile)
    (split_result,) = api.client.portal.call(submit_while_splitting)
    monkeypatch.undo()
    # 拆分照常进行、客户保留；或者新记录让提示不再挂在待确认草稿上（409 STALE）。两种都保留客户。
    if isinstance(split_result, dict):
        assert split_result["lead_deleted"] is False
    else:
        assert getattr(split_result, "code", "") == "SPLIT_PROMPT_STALE"
    api.drain()
    kept = api("GET", f"/leads/{lead['id']}", a2)
    assert "John 又来了" in [m["content"] for m in kept["messages"]]


def test_split_and_decision_waiting_on_a_running_split_get_409_not_404(env, monkeypatch):
    """架构师复核 PR #53：第二个请求在第一次拆分还没提交时到达——读到的提示还是未决定，在客户锁上
    等；第一次拆分提交、客户随拆分删除后，加锁读取拿不到客户。这时重新读提示（客户删了它还在），
    已经决定过 → 409 ``SPLIT_PROMPT_DECIDED`` 带谁、何时、决定、记录条数，而不是 404。"""
    import asyncio

    from app.modules.leads.domain.entities import Conflict

    world, api, app = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a2)
    lead, _, draft = processed_lead(api, a2, fair["id"], MULTI)
    prompt_id = UUID(draft["split_prompt"]["id"])
    factory = app.state.session_factory

    def service(user):
        return LeadService(SqlLeadUnitOfWork(factory, UUID(user["id"])), Model())

    original_delete = LeadService._delete_record
    reached, release = asyncio.Event(), asyncio.Event()

    async def held_delete(repo, lead_row, message):
        # 只停住第一次拆分（它拿着客户锁、还没提交）；第二个请求走不到这里。
        if not reached.is_set():
            reached.set()
            await release.wait()
        await original_delete(repo, lead_row, message)

    async def race():
        first = asyncio.create_task(service(a2).split(prompt_id, uuid4(), *shown(world, prompt_id)))
        await reached.wait()
        second = asyncio.create_task(
            service(a1).split(prompt_id, uuid4(), *shown(world, prompt_id))
        )
        decide = asyncio.create_task(service(a1).decide_split(prompt_id))
        await asyncio.sleep(0.5)
        assert not second.done() and not decide.done()  # 都在等客户锁
        release.set()
        return await first, await asyncio.gather(second, decide, return_exceptions=True)

    monkeypatch.setattr(LeadService, "_delete_record", staticmethod(held_delete))
    result, answers = api.client.portal.call(race)
    monkeypatch.undo()
    assert result["lead_deleted"] is True
    api("GET", f"/leads/{lead['id']}", a2, status=404)
    for answer in answers:
        assert isinstance(answer, Conflict), answer
        assert answer.code == "SPLIT_PROMPT_DECIDED"
        assert answer.details["decision"] == "split"
        assert answer.details["by_name"] == name_of(api, a2)
        assert answer.details["at"] is not None and answer.details["by_me"] is False
        assert answer.details["record_count"] == 1


# ---- QA EA-QA-24：拆分带上页面显示的草稿 revision（ADR 0014 增补 C.9） ----


def untouched(world, api, user, lead, prompt_id, draft_id, fields):
    """被拒绝的拆分什么都没改：客户、记录、草稿（带别人的修改）、未决定的提示都在，拆分人随手记没有副本。"""
    after = api("GET", f"/leads/{lead['id']}", user)
    assert after["draft"]["id"] == str(draft_id) and after["draft"]["candidate_data"] == fields
    with as_admin(world.settings) as conn:
        row = conn.execute(
            "SELECT decision, mentions FROM app.split_prompts WHERE id = %s", [str(prompt_id)]
        ).fetchone()
        copies = conn.execute(
            "SELECT count(*) AS n FROM app.messages WHERE conversation_kind = 'notes' "
            "AND notes_holder_id = %s",
            [user["id"]],
        ).fetchone()
    assert row["decision"] is None and row["mentions"] is not None
    assert copies["n"] == 0
    return after


@pytest.mark.parametrize("other_record", [False, True])
def test_a_split_with_an_older_revision_gets_draft_edited_and_changes_nothing(env, other_record):
    """(a) 管理员 A 先存了修改，成员 B 拿着旧 revision 拆分：409 DRAFT_EDITED、by_name A；
    客户、记录、带 A 修改的草稿、未决定的提示都不变，B 的随手记没有副本。拆空客户和还剩记录两种。"""
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a2)
    lead = api.lead(a2, fair["id"])
    if other_record:
        api.process(a2, api.message(a2, lead["conversation_id"])["id"])
    api.process(a2, api.message(a2, lead["conversation_id"], MULTI)["id"])
    loaded = api("GET", f"/leads/{lead['id']}", a2)
    seen = loaded["draft"]
    prompt_id = seen["split_prompt"]["id"]
    records = [m["id"] for m in loaded["messages"]]
    edited = save(api, a1, {**seen, "candidate_data": {**seen["candidate_data"], "moq": "A 改的"}})

    error = split_via(api, world, a2, prompt_id, {}, 409, draft=(seen["id"], seen["revision"]))
    assert error["error"]["code"] == "DRAFT_STATE_CHANGED"
    assert reason(error) == "DRAFT_EDITED" and details(error)["by_name"] == name_of(api, a1)
    assert details(error)["by_me"] is False and details(error)["at"] is not None
    after = untouched(world, api, a2, lead, prompt_id, seen["id"], edited["candidate_data"])
    assert [m["id"] for m in after["messages"]] == records


def test_b_new_result_after_the_page_loaded_gets_draft_superseded(env):
    """(b) B 打开页面之后，又有一条记录整理完（新草稿替代了 B 看到的那份）：
    拆分得到 DRAFT_SUPERSEDED。"""
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, _, seen = processed_lead(api, a2, fair["id"], MULTI)
    api.process(a2, api.message(a2, lead["conversation_id"], "John 又补充：要蓝色")["id"])
    newer = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    assert newer["id"] != seen["id"] and newer["split_prompt"]["id"] == seen["split_prompt"]["id"]
    error = split_via(
        api, world, a2, seen["split_prompt"]["id"], {}, 409, draft=(seen["id"], seen["revision"])
    )
    assert reason(error) == "DRAFT_SUPERSEDED"
    api("GET", f"/leads/{lead['id']}", a2)


def test_c_edit_and_split_in_two_sessions_both_orders(env, monkeypatch):
    """(c) 两个会话。编辑拿着客户锁时拆分在等：拆分得到 409 DRAFT_EDITED。反过来：拆分先提交，
    编辑得到它原来的拒绝（草稿已被替代，DRAFT_STATE_CHANGED）。"""
    import asyncio

    from app.modules.leads.application import service as service_module
    from app.modules.leads.domain.entities import Conflict

    world, api, app = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a2)
    factory = app.state.session_factory

    def service(user):
        return LeadService(SqlLeadUnitOfWork(factory, UUID(user["id"])), Model())

    def fields_of(draft, **changes):
        return LeadFieldsV1.model_validate({**draft["candidate_data"], **changes})

    # 顺序一：编辑先拿到锁（停在 draft_conflict 里），拆分后到。
    lead = api.lead(a2, fair["id"])
    api.process(a2, api.message(a2, lead["conversation_id"])["id"])
    api.process(a2, api.message(a2, lead["conversation_id"], MULTI)["id"])
    seen = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    prompt_id = UUID(seen["split_prompt"]["id"])
    original = service_module.draft_conflict
    reached, release = asyncio.Event(), asyncio.Event()

    async def held(*args, **kwargs):
        if not reached.is_set():
            reached.set()
            await release.wait()
        return await original(*args, **kwargs)

    async def edit_then_split():
        edit = asyncio.create_task(
            service(a1).edit(
                UUID(seen["id"]), seen["revision"], fields_of(seen, moq="A 改的"), uuid4()
            )
        )
        await reached.wait()
        split = asyncio.create_task(
            service(a2).split(prompt_id, uuid4(), UUID(seen["id"]), seen["revision"])
        )
        await asyncio.sleep(0.5)
        assert not split.done()  # 在等客户锁
        release.set()
        await edit
        return await asyncio.gather(split, return_exceptions=True)

    monkeypatch.setattr(service_module, "draft_conflict", held)
    (answer,) = api.client.portal.call(edit_then_split)
    monkeypatch.undo()
    assert isinstance(answer, Conflict) and answer.code == "DRAFT_STATE_CHANGED"
    assert answer.details["reason"] == "DRAFT_EDITED"
    assert api("GET", f"/leads/{lead['id']}", a2)["draft"]["candidate_data"]["moq"] == "A 改的"

    # 顺序二：拆分先拿到锁（停在删除原记录），编辑后到；拆分提交后编辑被拒绝。
    lead = api.lead(a2, fair["id"])
    api.process(a2, api.message(a2, lead["conversation_id"])["id"])
    api.process(a2, api.message(a2, lead["conversation_id"], MULTI)["id"])
    seen = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    prompt_id = UUID(seen["split_prompt"]["id"])
    original_delete = LeadService._delete_record
    reached, release = asyncio.Event(), asyncio.Event()

    async def held_delete(repo, lead_row, message):
        if not reached.is_set():
            reached.set()
            await release.wait()
        await original_delete(repo, lead_row, message)

    async def split_then_edit():
        split = asyncio.create_task(
            service(a2).split(prompt_id, uuid4(), UUID(seen["id"]), seen["revision"])
        )
        await reached.wait()
        edit = asyncio.create_task(
            service(a1).edit(
                UUID(seen["id"]), seen["revision"], fields_of(seen, moq="A 改的"), uuid4()
            )
        )
        await asyncio.sleep(0.5)
        assert not edit.done()  # 在等客户锁
        release.set()
        return await split, await asyncio.gather(edit, return_exceptions=True)

    monkeypatch.setattr(LeadService, "_delete_record", staticmethod(held_delete))
    result, (edit_answer,) = api.client.portal.call(split_then_edit)
    monkeypatch.undo()
    assert result["lead_deleted"] is False and len(result["copies"]) == 2
    assert isinstance(edit_answer, Conflict) and edit_answer.code == "DRAFT_STATE_CHANGED"


def test_f_draft_of_another_customer_is_stale_and_changes_nothing(env):
    """(f) 带别的客户的草稿 ID：409 SPLIT_PROMPT_STALE，什么都不变。"""
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, _, seen = processed_lead(api, a2, fair["id"], MULTI)
    _, _, foreign = processed_lead(api, a2, fair["id"])
    error = split_via(
        api,
        world,
        a2,
        seen["split_prompt"]["id"],
        {},
        409,
        draft=(foreign["id"], foreign["revision"]),
    )
    assert error["error"]["code"] == "SPLIT_PROMPT_STALE"
    untouched(world, api, a2, lead, seen["split_prompt"]["id"], seen["id"], seen["candidate_data"])


def test_g_rejected_split_can_be_repeated_with_the_same_request_id_after_reload(env):
    """(g) 被核对拒绝的拆分整个回滚（包括刚占用的回执）：重新读取后用同一个 request_id 再发，成功。
    (e) 之后用同一个 request_id 重放，返回重放结果（不是 409 也不是 404）。"""
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a2)
    lead, _, seen = processed_lead(api, a2, fair["id"], MULTI)
    prompt_id = seen["split_prompt"]["id"]
    save(api, a1, {**seen, "candidate_data": {**seen["candidate_data"], "moq": "A 改的"}})
    request_id = str(uuid4())
    body = {"request_id": request_id}
    split_via(api, world, a2, prompt_id, body, 409, draft=(seen["id"], seen["revision"]))
    latest = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    result = split_via(api, world, a2, prompt_id, body, draft=(latest["id"], latest["revision"]))
    assert result["lead_deleted"] is True and len(result["copies"]) == 2
    replay = split_via(api, world, a2, prompt_id, body, draft=(seen["id"], seen["revision"]))
    assert replay["replayed"] is True


def test_not_multiple_on_a_stale_prompt_is_rejected_and_records_nothing(env):
    """QA EA-QA-24 之后：删除记录重建草稿后，旧提示已经不挂在当前的待确认草稿上；在它上面选
    “不是，只有 1 位客户”得到 409 SPLIT_PROMPT_STALE，什么都不记（和拆分同一个检查）。
    在当前提示上选“不是”和原来一样成功。"""
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, first, draft = processed_lead(api, a2, fair["id"], MULTI)
    old_prompt = draft["split_prompt"]["id"]
    api.process(a2, api.message(a2, lead["conversation_id"], "John 需要 500 个")["id"])
    api("DELETE", f"/lead-messages/{first['id']}", a2, status=204)
    api.drain()
    rebuilt = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    assert rebuilt is not None and rebuilt["status"] == "pending"
    assert (rebuilt["split_prompt"] or {}).get("id") != old_prompt

    error = api(
        "POST", f"/split-prompts/{old_prompt}/decision", a2, {"decision": "not_multiple"}, 409
    )
    assert error["error"]["code"] == "SPLIT_PROMPT_STALE"
    with as_admin(world.settings) as conn:
        row = conn.execute(
            "SELECT decision, decided_by FROM app.split_prompts WHERE id = %s", [old_prompt]
        ).fetchone()
    assert row is None or (row["decision"] is None and row["decided_by"] is None)
    assert api("GET", f"/leads/{lead['id']}", a2)["draft"]["id"] == rebuilt["id"]

    # 当前的提示：和原来一样成功。
    _, _, fresh = processed_lead(api, a2, fair["id"], MULTI)
    decided = api(
        "POST",
        f"/split-prompts/{fresh['split_prompt']['id']}/decision",
        a2,
        {"decision": "not_multiple"},
    )
    assert decided["draft"]["split_prompt"] is None


# ---- QA EA-QA-24（05d0ee4）：同一条记录上两条没决定的提示（PO 2026-12-24） ----


def prompts_on(world, record_id) -> list[dict]:
    """这条记录上的全部提示（管理员视角），按创建时间。"""
    with as_admin(world.settings) as conn:
        return conn.execute(
            """SELECT id, decision FROM app.split_prompts
               WHERE %s = ANY(message_ids) ORDER BY created_at, id""",
            [record_id],
        ).fetchall()


def lead_with_supplement_prompt(api, user, fair_id):
    """两条记录、第二条带提示：返回 (客户, 第一条, 第二条, 第二条上的提示 ID)。"""
    lead, first, _ = processed_lead(api, user, fair_id)
    second = api.message(user, lead["conversation_id"], MULTI)
    api.process(user, second["id"])
    prompt = api("GET", f"/leads/{lead['id']}", user)["draft"]["split_prompt"]
    assert prompt["kind"] == "supplement"
    return lead, first, second, prompt["id"]


def test_rebuild_keeps_one_undecided_prompt_and_the_record_ends_with_one_decision(env):
    """QA 05d0ee4 的路径：删掉第一条、第二条重新整理。第二条上次已经被检测过、带着一条没决定的
    提示，这次不再生成第二条提示（协调者方案 (b)）：第二条上只有一条没决定的提示，页面显示它。
    回答它“不是”以后再也没有别的提示可答；这条记录最后只有一个决定。"""
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, first, second, old = lead_with_supplement_prompt(api, a2, fair["id"])
    api("DELETE", f"/lead-messages/{first['id']}", a2, status=204)
    api.drain()
    on_second = prompts_on(world, second["id"])
    assert [(str(r["id"]), r["decision"]) for r in on_second] == [(old, None)]
    assert api("GET", f"/leads/{lead['id']}", a2)["draft"]["split_prompt"]["id"] == old

    api("POST", f"/split-prompts/{old}/decision", a2, {"decision": "not_multiple"})
    assert [row["decision"] for row in prompts_on(world, second["id"])] == ["not_multiple"]
    assert api("GET", f"/leads/{lead['id']}", a2)["draft"]["split_prompt"] is None
    error = split_via(api, world, a2, old, {}, 409)
    assert error["error"]["code"] == "SPLIT_PROMPT_DECIDED"


def test_a_record_answered_before_the_rebuild_is_not_asked_again(env):
    """先对第二条回答“不是”，再删掉第一条、重新整理：模型又识别到两位，但这条记录已经有决定，
    不再出现提示（否则还能再拆，同一条记录会有两个相反的决定）。"""
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, first, second, old = lead_with_supplement_prompt(api, a2, fair["id"])
    api("POST", f"/split-prompts/{old}/decision", a2, {"decision": "not_multiple"})
    api("DELETE", f"/lead-messages/{first['id']}", a2, status=204)
    api.drain()
    assert api("GET", f"/leads/{lead['id']}", a2)["draft"]["split_prompt"] is None
    assert [row["decision"] for row in prompts_on(world, second["id"])] == ["not_multiple"]


def test_two_people_answering_two_prompts_on_one_record_leave_one_decision(env, monkeypatch):
    """同一条记录上有两条没决定的提示（旧数据）。两个人同时回答：一个“不是”新的那条（拿着客户锁），
    另一个拆分旧的那条（等锁）。回答一条以后同一批记录上其余没决定的作废，后到的拆分得到
    SPLIT_PROMPT_STALE；这条记录最后只有一个决定，也没有副本。"""
    import asyncio

    from app.modules.leads.application import service as service_module
    from app.modules.leads.domain.entities import Conflict

    world, api, app = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a2)
    lead, record, draft = processed_lead(api, a2, fair["id"], MULTI)
    older = draft["split_prompt"]["id"]
    with world.sql(a2) as conn:  # 另一个事务：created_at 更晚，成为“当前”提示
        newer = str(uuid4())
        conn.execute(
            """INSERT INTO app.split_prompts
               (id, team_id, created_by, lead_id, run_id, message_ids, mentions, prompt_version)
               VALUES (%s, %s, %s, %s, %s, %s::uuid[], %s::jsonb, 'lead-extraction-v2')""",
            [
                newer,
                a2["team_id"],
                a2["id"],
                lead["id"],
                str(uuid4()),
                [record["id"]],
                '[{"name": "Anna", "detail": null}, {"name": "Piotr", "detail": null}]',
            ],
        )
    assert api("GET", f"/leads/{lead['id']}", a2)["draft"]["split_prompt"]["id"] == newer
    factory = app.state.session_factory

    def service(user):
        return LeadService(SqlLeadUnitOfWork(factory, UUID(user["id"])), Model())

    original = service_module.open_prompt
    reached, release = asyncio.Event(), asyncio.Event()

    async def held(*args, **kwargs):
        if not reached.is_set():
            reached.set()
            await release.wait()
        return await original(*args, **kwargs)

    shown_draft = shown(world, older)

    async def race():
        decide = asyncio.create_task(service(a2).decide_split(UUID(newer)))
        await reached.wait()
        split = asyncio.create_task(service(a1).split(UUID(older), uuid4(), *shown_draft))
        await asyncio.sleep(0.5)
        assert not split.done()  # 在等客户锁
        release.set()
        await decide
        return await asyncio.gather(split, return_exceptions=True)

    monkeypatch.setattr(service_module, "open_prompt", held)
    (answer,) = api.client.portal.call(race)
    monkeypatch.undo()
    assert isinstance(answer, Conflict) and answer.code == "SPLIT_PROMPT_STALE"
    assert [row["decision"] for row in prompts_on(world, record["id"])] == ["not_multiple"]
    assert notes_of(api, a1, fair["id"]) == []


def a_answered_then_x_then_c(api, user, fair_id, *, process_c: bool):
    """QA a01-b1：A（两位客户）回答“不是”；补 X（一位客户）；再补 C（两位客户）。

    ``process_c``：C 自己的整理先做完（C 已经有一条没决定的提示），还是没做完就删 X。
    返回 (客户, A, X, C)。
    """
    lead, a, draft = processed_lead(api, user, fair_id, MULTI)
    api(
        "POST",
        f"/split-prompts/{draft['split_prompt']['id']}/decision",
        user,
        {"decision": "not_multiple"},
    )
    x = api.message(user, lead["conversation_id"], "John 需要 500 个")
    api.process(user, x["id"])
    if process_c:
        c = api.message(user, lead["conversation_id"], "两位客户：Ewa 和 Jan 都要五金报价")
        api.process(user, c["id"])
        return lead, a, x, c
    # C 自己的整理还没做完：执行器按真实的 3 秒起始等待登记 C 的运行，趁它还在等就删 X
    # （删除会作废 C 的运行，重新整理覆盖 A 和 C）。
    processing = api.client.app.state.processing
    processing.time_scale = 1.0
    try:
        c = api.message(user, lead["conversation_id"], "两位客户：Ewa 和 Jan 都要五金报价")
    finally:
        processing.time_scale = 0
    return lead, a, x, c


@pytest.mark.parametrize("process_c", [False, True])
def test_a_record_never_asked_is_not_suppressed_by_a_decided_one_in_the_batch(env, process_c):
    """QA 在 a019e81 上的发现（b1）：删掉 X、整份重新整理覆盖 A 和 C 时，C 一定被问到——
    C 没整理完（从没被检测过）时新提示只挂在 C 上；C 已经有一条没决定的提示时那条留着、照样显示，
    不生成第二条。已答“不是”的 A 不再被问、也不会被拆；每条记录最后只有一个决定。"""
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, a, x, c = a_answered_then_x_then_c(api, a2, fair["id"], process_c=process_c)
    before = [str(r["id"]) for r in prompts_on(world, c["id"]) if r["decision"] is None]
    assert len(before) == (1 if process_c else 0)
    api("DELETE", f"/lead-messages/{x['id']}", a2, status=204)
    api.drain()

    on_c = [row for row in prompts_on(world, c["id"]) if row["decision"] is None]
    assert len(on_c) == 1
    with as_admin(world.settings) as conn:
        ids = conn.execute(
            "SELECT message_ids FROM app.split_prompts WHERE id = %s", [on_c[0]["id"]]
        ).fetchone()["message_ids"]
    assert [str(i) for i in ids] == [c["id"]]  # 没有挂到已答“不是”的 A 上
    if process_c:  # C 已经被检测过：旧提示留着（同一条），没有新的
        assert str(on_c[0]["id"]) == before[0]
    shown_prompt = api("GET", f"/leads/{lead['id']}", a2)["draft"]["split_prompt"]
    assert shown_prompt["id"] == str(on_c[0]["id"]) and shown_prompt["record_count"] == 1
    assert [row["decision"] for row in prompts_on(world, a["id"])] == ["not_multiple"]

    # 拆分只拆 C：副本都是 C 的文字，A 留在客户里；A、C 各只有一个决定。
    result = split_via(api, world, a2, shown_prompt["id"], {})
    assert {copy["content"] for copy in result["copies"]} == {c["content"]}
    assert result["lead_deleted"] is False
    remaining = [m["id"] for m in api("GET", f"/leads/{lead['id']}", a2)["messages"]]
    assert a["id"] in remaining and c["id"] not in remaining
    assert [row["decision"] for row in prompts_on(world, a["id"])] == ["not_multiple"]
    assert [row["decision"] for row in prompts_on(world, c["id"])] == ["split"]


def test_split_leftovers_already_detected_are_not_asked_again(env):
    """QA 66a onedecision：K（1 位）、A（2 位，答“不是”）、C（2 位，拆分）。拆完 C 后 K 和 A 一起
    重新整理，模型按整批报 2 位（来自 A 的文字），但 K 上次已经被检测过（1 位）、A 已有决定，
    所以没有新提示，确认不被挡（协调者方案 (b)；在 66aae05 上 K 会被挂上提示）。"""
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, k, _ = processed_lead(api, a2, fair["id"], "John 需要 500 个")
    a = api.message(a2, lead["conversation_id"], MULTI)
    api.process(a2, a["id"])
    prompt = api("GET", f"/leads/{lead['id']}", a2)["draft"]["split_prompt"]
    api("POST", f"/split-prompts/{prompt['id']}/decision", a2, {"decision": "not_multiple"})
    c = api.message(a2, lead["conversation_id"], "两位客户：Ewa 和 Jan 都要五金报价")
    api.process(a2, c["id"])
    prompt = api("GET", f"/leads/{lead['id']}", a2)["draft"]["split_prompt"]
    assert prompt is not None and prompt["record_count"] == 1  # 只挂在 C 上
    assert split_via(api, world, a2, prompt["id"], {})["lead_deleted"] is False
    api.drain()

    draft = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    assert draft is not None and draft["split_prompt"] is None
    assert [r for r in prompts_on(world, k["id"])] == []
    assert [row["decision"] for row in prompts_on(world, a["id"])] == ["not_multiple"]
    assert confirm(api, a2, draft)["version"] == 1  # 不被挡


def test_a_record_detected_with_one_customer_is_not_asked_in_a_rebuild(env):
    """“A、X 一起重新整理”：A 答过“不是”，X 单独被检测过、只有 1 位客户；删掉 Y 后 A 和 X 一起
    重新整理，模型按整批报 2 位（A 的文字里有“两位客户”），X 也不被问（在 66aae05 上 X 会被
    挂上提示）。"""
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, a, draft = processed_lead(api, a2, fair["id"], MULTI)
    api(
        "POST",
        f"/split-prompts/{draft['split_prompt']['id']}/decision",
        a2,
        {"decision": "not_multiple"},
    )
    x = api.message(a2, lead["conversation_id"], "John 需要 500 个")
    api.process(a2, x["id"])
    y = api.message(a2, lead["conversation_id"], "John 又补充：要蓝色")
    api.process(a2, y["id"])
    api("DELETE", f"/lead-messages/{y['id']}", a2, status=204)
    api.drain()
    assert api("GET", f"/leads/{lead['id']}", a2)["draft"]["split_prompt"] is None
    assert prompts_on(world, x["id"]) == []
    assert [row["decision"] for row in prompts_on(world, a["id"])] == ["not_multiple"]


class WholeContextModel(Model):
    """QA 补查用的替身：整份输入（含历史、基线）里只要有“两位客户”就报两位。

    不取“最后一个标记”：整批确实返回两位，才能测到别的记录带来的客户。
    """

    async def extract(self, source):
        result = await super().extract(source)
        return ExtractionResult(
            result.fields,
            result.model_id,
            {},
            1,
            result.changed_fields,
            TWO if "两位客户" in repr(source) else TWO[:1],
        )


def test_deleting_a_record_removes_undecided_prompts_left_only_on_deleted_records(env):
    """QA 补查（kq）：A 答“不是”，补 X，再补 Y；替身按整份输入报两位，Y 的补充整理在 Y 上挂了一条
    没决定的提示。删掉 Y 以后，库里不能留下只挂在已删除记录上的没决定提示；部分记录还在的保留。"""
    world, api, app = env
    app.state.extractor = WholeContextModel()
    a2 = world.a2
    fair = api.exhibition(a2)
    lead, a, draft = processed_lead(api, a2, fair["id"], MULTI)
    api(
        "POST",
        f"/split-prompts/{draft['split_prompt']['id']}/decision",
        a2,
        {"decision": "not_multiple"},
    )
    x = api.message(a2, lead["conversation_id"], "John 需要 500 个")
    api.process(a2, x["id"])
    y = api.message(a2, lead["conversation_id"], "John 又补充：要蓝色")
    api.process(a2, y["id"])
    assert any(r["decision"] is None for r in prompts_on(world, y["id"]))  # 前提：Y 上有一条

    api("DELETE", f"/lead-messages/{y['id']}", a2, status=204)
    api.drain()
    with as_admin(world.settings) as conn:
        orphans = conn.execute(
            """SELECT p.id FROM app.split_prompts p WHERE p.lead_id = %s AND p.decision IS NULL
               AND NOT EXISTS (SELECT 1 FROM app.messages m WHERE m.id = ANY(p.message_ids))""",
            [lead["id"]],
        ).fetchall()
    assert orphans == []
    assert [row["decision"] for row in prompts_on(world, a["id"])] == ["not_multiple"]

    # 部分记录还在：挂在 {X, 新记录} 上的没决定提示，删掉其中一条后保留，只问剩下的那条。
    z = api.message(a2, lead["conversation_id"], "John 说同事也来了")
    api.process(a2, z["id"])
    with world.sql(a2) as conn:
        both = str(uuid4())
        conn.execute(
            """INSERT INTO app.split_prompts
               (id, team_id, created_by, lead_id, run_id, message_ids, mentions, prompt_version)
               VALUES (%s, %s, %s, %s, %s, %s::uuid[], %s::jsonb, 'lead-update-v2')""",
            [
                both,
                a2["team_id"],
                a2["id"],
                lead["id"],
                str(uuid4()),
                [x["id"], z["id"]],
                '[{"name": "John", "detail": null}, {"name": "Piotr", "detail": null}]',
            ],
        )
    api("DELETE", f"/lead-messages/{z['id']}", a2, status=204)
    api.drain()
    with as_admin(world.settings) as conn:
        kept = conn.execute(
            "SELECT decision FROM app.split_prompts WHERE id = %s", [both]
        ).fetchone()
    assert kept is not None and kept["decision"] is None
