"""EA-07 验收（ADR 0014 增补 A，架构师 Q14、D3、D9）：真实 PostgreSQL，模型是替身。

- tb0008：已有记录回填 ``original_content``、``capture_kind``（FORCE RLS 下真的回填了）；
- 提交记录带 ``capture_kind``；重试按 ``original_content`` 判断“同一内容”；
- ``POST /me/pending/review``：改文字 + 分配 + 登记整理一个事务；先占回执，重放只读；
  ``original_content`` 不变；分配后持有人改不了文字（数据库策略兜底）；展会笔记可以再分配；
- ``GET /me/pending``：分组、角标、转交来的项录入人仍是原作者；
- ``GET /exhibitions/{id}/summary``：今天已记（副本只算一次）、等你处理、已确认（本人）；
- ``GET /exhibitions/{id}/leads?q=``：按公司名和联系人搜索，草稿和已确认资料都搜，转义通配符。
"""

from __future__ import annotations

import importlib.util
import os
from uuid import uuid4

import psycopg
import pytest
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from fastapi.testclient import TestClient
from local_stack import connect_local
from sqlalchemy import create_engine
from submission_ids import REVIEW, review_body
from team_support import Api, World, admin_url, as_admin, as_user
from test_lead_contracts import sample_fields
from test_team_structure import BACKEND, alembic_upgrade, stamp
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1
from app.shared.infrastructure.role_check import EXPECTED_SCHEMA_REVISION

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")


class Model:
    """确定性的提取替身：记下每次的输入文字；“公司|联系人”格式的文字填进这两个字段。"""

    model_id, prompt_version = "ea07-test-only", "lead-extraction-v1"

    def __init__(self) -> None:
        self.contents: list[str] = []

    async def extract(self, source):
        self.contents.append(source.content)
        fields = {**sample_fields(), "notes": source.content}
        if "|" in source.content:
            fields["company"], fields["contact_name"] = source.content.split("|", 1)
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
            yield world, Api(client), app
    finally:
        world.auth.cleanup()


def notes_of(api, user, fair_id) -> dict:
    return api("GET", f"/exhibitions/{fair_id}/conversation", user)


def test_submit_keeps_capture_kind_and_retries_compare_the_original(env):
    """提交带采集方式；持有人改过文字后，手机用首次的文字重试仍是同一条（增补 A.2）。"""
    world, api, _ = env
    a1 = world.a1
    fair = api.exhibition(a1)
    notes = notes_of(api, a1, fair["id"])
    key = str(uuid4())
    path = f"/conversations/{notes['id']}/messages"
    body = {"client_message_id": key, "content": "  John 要 500 个  \n", "capture_kind": "voice"}
    first = api("POST", path, a1, body, 201)
    # 不去首尾空白（EA-17）：存的就是原样。
    assert first["content"] == first["original_content"] == body["content"]
    assert first["capture_kind"] == "voice" and first["capture_group_id"] is None
    with world.sql(a1) as conn:
        conn.execute(
            "UPDATE app.messages SET content = 'John 要 800 个' WHERE id = %s", [first["id"]]
        )
    assert api("POST", path, a1, body, 201)["id"] == first["id"]
    api("POST", path, a1, {**body, "content": "不同的原文"}, 409)
    # 缺省是打字记录；12000 个码点（含 emoji）可以，多一个不行；只有空白不行。
    typed = api.message(a1, notes["id"], "打字")
    assert typed["capture_kind"] == "text"
    api.message(a1, notes["id"], "😀" * 12000)
    api("POST", path, a1, {"client_message_id": str(uuid4()), "content": "😀" * 12001}, 422)
    api("POST", path, a1, {"client_message_id": str(uuid4()), "content": " \n "}, 422)
    api("POST", path, a1, {**body, "client_message_id": str(uuid4()), "capture_kind": "x"}, 422)


def test_review_edits_assigns_and_registers_processing_in_one_request(env):
    """改文字 + 新客户 + 登记整理；AI 用改过的文字；原文不变；重放只读；新编号 409。"""
    world, api, app = env
    a1 = world.a1
    fair = api.exhibition(a1)
    notes = notes_of(api, a1, fair["id"])
    note = api.message(a1, notes["id"], "Jon 要 500 个", capture_kind="voice")
    lead_id = uuid4()
    request_id = uuid4()
    body = review_body(note, "new", lead_id, content="John 要 500 个", request_id=request_id)
    result = api("POST", REVIEW, a1, body, 202)["records"][0]
    assert result["resolution"] == "customer" and result["routed_lead_id"] == str(lead_id)
    assert result["content"] == "John 要 500 个" and result["original_content"] == "Jon 要 500 个"
    api.drain()
    details = api("GET", f"/leads/{lead_id}", a1)
    copy = details["messages"][0]
    assert copy["content"] == "John 要 500 个" and copy["original_content"] == "Jon 要 500 个"
    assert copy["capture_kind"] == "voice" and copy["processing_state"] == "processed"
    assert app.state.extractor.contents == ["John 要 500 个"]
    # 网络重放：同一个编号只读当前状态，不再复制、不再整理。
    replay = api("POST", REVIEW, a1, body, 202)["records"][0]
    assert replay["routed_message_id"] == result["routed_message_id"]
    assert len(api("GET", f"/leads/{lead_id}", a1)["messages"]) == 1
    # 新的提交：已经分配过了。
    api("POST", REVIEW, a1, {**body, "request_id": str(uuid4())}, 409)
    # 分配之后持有人改不了文字：数据库策略（tb0008）让这次 UPDATE 一行都不改。
    with world.sql(a1) as conn:
        changed = conn.execute(
            "UPDATE app.messages SET content = '偷改' WHERE id = %s RETURNING id", [note["id"]]
        ).fetchall()
    assert changed == []
    # original_content 不在 UPDATE 授权里。
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        with world.sql(a1) as conn:
            conn.execute(
                "UPDATE app.messages SET original_content = 'x' WHERE id = %s", [note["id"]]
            )
    # 同一个编号用在别的种类上：409（EA-22 第 5 条）。
    other = api.message(a1, notes["id"], "另一条")
    used = review_body(other, "note", request_id=uuid4())
    api("POST", REVIEW, a1, used, 202)
    api("POST", f"/leads/{lead_id}/process", a1, {"attempt_id": used["request_id"]}, 409)


def test_review_rules_epoch_validation_and_note_reassignment(env):
    """校验：别人的记录 404、别的展会的客户 409、epoch 不对 409、文字规则 422；笔记可以再分配。"""
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)
    other_fair = api.exhibition(a1, "别的展会")
    note = api.message(a1, notes_of(api, a1, fair["id"])["id"], "展会笔记：午休")
    api.review(a2, note, "note", status=404)  # a2 看不到 a1 的随手记
    foreign = api.lead(a1, other_fair["id"])
    api.review(a1, note, "existing", foreign["id"], status=409)
    stale = {**a1, "headers": {**a1["headers"], "X-Membership-Epoch": str(uuid4())}}
    assert (
        api.review(stale, note, "note", status=409)["error"]["code"] == "MEMBERSHIP_EPOCH_MISMATCH"
    )
    api.review(a1, note, "note", content=" ", status=422)
    api.review(a1, note, "note", content="x" * 12001, status=422)
    api("POST", REVIEW, a1, {**review_body(note, "note"), "lead_id": str(uuid4())}, 422)
    twice = review_body(note, "note")
    api("POST", REVIEW, a1, {**twice, "records": twice["records"] * 2}, 422)
    # 标为展会笔记后，之后仍能分配给客户（增补 A.1），列在“展会笔记”里。
    marked = api.review(a1, note, "note", content="展会笔记：午休 12:00")["records"][0]
    assert marked["resolution"] == "note" and marked["content"] == "展会笔记：午休 12:00"
    listed = api("GET", f"/exhibitions/{fair['id']}/notes", a1)["items"]
    assert [item["id"] for item in listed] == [note["id"]]
    assert api("GET", f"/me/pending?exhibition_id={fair['id']}", a1)["notes_count"] == 1
    lead = api.lead(a1, fair["id"])
    api.review(a1, note, "existing", lead["id"], content="展会笔记：午休 12:00")
    assert api("GET", f"/exhibitions/{fair['id']}/notes", a1)["items"] == []
    copy = api("GET", f"/leads/{lead['id']}", a1)["messages"][0]
    assert copy["content"] == "展会笔记：午休 12:00"
    assert copy["original_content"] == "展会笔记：午休"


def test_pending_groups_badge_and_transferred_items(env):
    """“我的待处理”：四个分组、角标不含处理中；转交来的项算管理员的，录入人仍是原作者。"""
    world, api, app = env
    a1, a3 = world.a1, world.a3
    fair = api.exhibition(a1)
    path = f"/me/pending?exhibition_id={fair['id']}"
    empty = api("GET", path, a1)
    assert empty["needs_action"] == 0 and empty["notes_count"] == 0
    for group in ("retry", "review", "confirm", "processing"):
        assert empty[group] == []
    mine = api.message(a1, notes_of(api, a1, fair["id"])["id"], "a1 记的")
    theirs = api.message(a3, notes_of(api, a3, fair["id"])["id"], "a3 记的")
    api("DELETE", f"/team/members/{world.a3['id']}", a1)
    pending = api("GET", path, a1)
    review = {item["id"]: item for item in pending["review"]}
    assert set(review) == {mine["id"], theirs["id"]}
    assert review[theirs["id"]]["created_by"] == a3["id"] and not review[theirs["id"]]["is_mine"]
    assert review[theirs["id"]]["created_by_name"]
    assert review[mine["id"]]["is_mine"]
    assert pending["needs_action"] == 2
    # 分配后整理完 → 确认资料（“处理中”不算角标由 test_pending_retry_group… 的失败前状态和
    # processing 分组覆盖；执行器在测试里没有延迟，这里不检查中间状态）。
    lead_id = uuid4()
    api.review(a1, mine, "new", lead_id)
    api.drain()
    after = api("GET", path, a1)
    assert [item["lead_id"] for item in after["confirm"]] == [str(lead_id)]
    assert after["needs_action"] == 2
    summary = api("GET", f"/exhibitions/{fair['id']}/summary", a1)
    assert summary["needs_action"] == after["needs_action"]


def test_pending_retry_group_is_one_item_per_customer(env):
    """整理失败的记录按客户合成一项（states.md §4.2“每位客户一个动作”）。"""
    world, api, app = env
    a1 = world.a1

    class Failing:
        model_id, prompt_version = "ea07-fail", "lead-extraction-v1"

        async def extract(self, source):
            from app.modules.leads.application.contracts import ExtractionFailed

            raise ExtractionFailed("PROVIDER_REJECTED", calls=1)

    app.state.extractor = Failing()
    fair = api.exhibition(a1)
    lead = api.lead(a1, fair["id"])
    api.message(a1, lead["conversation_id"], "第一条")
    api.message(a1, lead["conversation_id"], "第二条")
    api.drain()
    pending = api("GET", f"/me/pending?exhibition_id={fair['id']}", a1)
    assert [item["lead_id"] for item in pending["retry"]] == [lead["id"]]
    assert pending["retry"][0]["count"] == 2
    assert pending["retry"][0]["failure_kind"] == "temporary"
    assert pending["needs_action"] == 1


def test_summary_counts_today_once_and_my_confirmations(env):
    """首页数字：分配给客户的随手记只算一次；已确认只算本人确认的；只算这个展会。"""
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)
    other = api.exhibition(a1, "别的展会")
    path = f"/exhibitions/{fair['id']}/summary"
    start = api("GET", path, a1)
    assert start["recorded_today"] == 0 and start["confirmed"] == 0
    assert start["exhibition_timezone"]
    note = api.message(a1, notes_of(api, a1, fair["id"])["id"], "随手记")
    lead_id = uuid4()
    api.review(a1, note, "new", lead_id)
    api.message(a1, notes_of(api, a1, other["id"])["id"], "别的展会的")
    api.message(a2, notes_of(api, a2, fair["id"])["id"], "a2 的")
    assert api("GET", path, a1)["recorded_today"] == 1
    api.drain()
    draft = api("GET", f"/leads/{lead_id}", a1)["draft"]
    api(
        "POST",
        f"/lead-drafts/{draft['id']}/confirm",
        a1,
        {"revision": draft["revision"], "base_version": 0},
    )
    assert api("GET", path, a1)["confirmed"] == 1
    assert api("GET", path, a2)["confirmed"] == 0
    # 昨天的记录（按展会时区）不算今天。
    with as_admin(world.settings) as conn:
        conn.execute(
            "UPDATE app.messages SET captured_at = now() - interval '2 days' WHERE id = %s",
            [note["id"]],
        )
        conn.execute(
            "UPDATE app.messages SET captured_at = now() - interval '2 days' "
            "WHERE routed_message_id IS NULL AND conversation_id IN "
            "(SELECT id FROM app.conversations WHERE lead_id = %s)",
            [str(lead_id)],
        )
    assert api("GET", path, a1)["recorded_today"] == 0


def test_lead_search_matches_draft_and_confirmed_names(env):
    """D3：公司名和联系人，不分大小写、子串；草稿和已确认资料都搜；% 和 _ 当普通字符。"""
    world, api, _ = env
    a1, b1 = world.a1, world.b1
    fair = api.exhibition(a1)
    other = api.exhibition(a1, "别的展会")
    made = {}
    # Nordlicht 只有待确认草稿；Casa_Brisa 已确认、没有待确认草稿（两处都要搜到）。
    for key, text in (("nord", "Nordlicht GmbH|Lena Vogt"), ("casa", "Casa_Brisa 100%|Marco Ruiz")):
        lead = api.lead(a1, fair["id"])
        made[key] = lead["id"]
        api.message(a1, lead["conversation_id"], text)
    api.drain()
    draft = api("GET", f"/leads/{made['casa']}", a1)["draft"]
    api(
        "POST",
        f"/lead-drafts/{draft['id']}/confirm",
        a1,
        {"revision": draft["revision"], "base_version": 0},
    )
    assert api("GET", f"/leads/{made['casa']}", a1)["draft"] is None
    blank = api.lead(a1, fair["id"])  # 还没有名称的客户搜不到
    api.lead(a1, other["id"])

    def found(q, status=200):
        result = api("GET", f"/exhibitions/{fair['id']}/leads?q={q}", a1, status=status)
        return {item["id"] for item in result["items"]} if status == 200 else result

    assert found("nordLICHT") == {made["nord"]}
    rows = api("GET", f"/exhibitions/{fair['id']}/leads?q=nord", a1)["items"]
    assert rows[0]["draft_data"]["contact_name"] == "Lena Vogt"  # 没确认的显示草稿的值
    rows = api("GET", f"/exhibitions/{fair['id']}/leads?q=casa", a1)["items"]
    assert rows[0]["draft_data"] is None and rows[0]["confirmed_data"]["company"]
    assert found("vogt") == {made["nord"]}
    assert found("%25") == {made["casa"]}  # "%" 是普通字符
    assert found("_") == {made["casa"]}
    assert found("zzz") == set()
    assert blank["id"] not in found("a")
    found("%20%20", 422)  # 去掉首尾空白后为空
    found("x" * 101, 422)
    everything = api("GET", f"/exhibitions/{fair['id']}/leads", a1)["items"]
    assert len(everything) == 3
    # 别的团队搜不到（展会本身就 404）。
    api("GET", f"/exhibitions/{fair['id']}/leads?q=nord", b1, status=404)


def load_tb0008():
    path = BACKEND / "alembic/versions/tb0008_messages_original_capture.py"
    spec = importlib.util.spec_from_file_location("tb0008_messages_original_capture", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_tb0008_backfills_existing_messages(env):
    """已有记录的库（停在 tb0007）升级到 tb0008：两列都真的回填了，策略和授权回到 head。"""
    world, api, _ = env
    a1 = world.a1
    fair = api.exhibition(a1)
    lead = api.lead(a1, fair["id"])
    record = api.message(a1, lead["conversation_id"], "存量记录")
    note = api.message(a1, notes_of(api, a1, fair["id"])["id"], "存量随手记")
    settings = world.settings
    engine = create_engine(
        "postgresql+psycopg://", creator=lambda: connect_local(admin_url(settings))
    )
    try:
        with engine.begin() as conn, Operations.context(MigrationContext.configure(conn)):
            load_tb0008().downgrade()
        stamp(settings, "tb0007")
        result = alembic_upgrade("tb0008")
        assert result.returncode == 0, result.stdout + result.stderr
    finally:
        engine.dispose()
        stamp(settings, EXPECTED_SCHEMA_REVISION)
    with as_admin(settings) as conn:
        rows = {
            str(row["id"]): row
            for row in conn.execute(
                "SELECT id, content, original_content, capture_kind, capture_group_id "
                "FROM app.messages WHERE id = ANY(%s)",
                [[record["id"], note["id"]]],
            ).fetchall()
        }
    for message in (record, note):
        row = rows[message["id"]]
        assert row["original_content"] == row["content"] == message["content"]
        assert row["capture_kind"] == "text" and row["capture_group_id"] is None
    # 降级再升级后，持有人仍能改未分配的随手记文字（授权和策略恢复了）。
    with as_user(settings, a1["id"]) as conn:
        changed = conn.execute(
            "UPDATE app.messages SET content = '改过' WHERE id = %s RETURNING id", [note["id"]]
        ).fetchall()
    assert len(changed) == 1
