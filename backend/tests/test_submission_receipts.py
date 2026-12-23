"""EA-22 提交回执的数据库集成测试：真实 Auth、真实 app_runtime 连接、真实迁移。

六个写接口（新建展会、修改展会、编辑草稿、确认草稿、AI 整理，以及 EA-20 的保存团队设置）
各自验证（任务验收编号）：

1. 正常提交后，这个 ID 有回执；
2. 成功后用同一个 ID 重发，返回成功且不再改变任何东西；
3. 确认成功后重发，返回成功而不是版本冲突；
4. 事务内失败（校验、版本冲突、注入的异常）不留回执，同一个 ID 再发会正常执行；
5. 同一个 ID 用于另一种操作 → 409；
6. 两个相同的并发请求只生效一次，两个都成功，没有死锁、没有 500；
7. 别人已确认同一个草稿：我的 ID 没有回执，我的确认得到原有的冲突结果；
8. 回执查询只返回自己的 ID；别人查询同一个 UUID 什么也拿不到；
9. 被移除的成员仍能查询自己以前的回执；
10. 停在 tb0005 的库升级后与新库相同；降级规则。

并发测试的做法（与 test_team_invites.py 相同）：用迁移角色的连接先持有一个业务锁，
让先到的请求占用回执后停在这个锁上、后到的请求停在回执主键上；用 pg_stat_activity 确认
两个请求都在等待后再放开，所以两个请求确实重叠，不靠运气。

AI 端口是计数的测试替身，不调用真实模型；“不再收费”用调用次数和运行行数断言。
"""

from __future__ import annotations

import importlib.util
import os
import time
from concurrent.futures import ThreadPoolExecutor
from uuid import UUID, uuid4

import psycopg
import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi.testclient import TestClient
from local_stack import connect_local
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DBAPIError
from team_support import Api, World, admin_url, as_admin, runtime_url
from test_lead_contracts import sample_fields
from test_team_structure import BACKEND, alembic_upgrade, stamp
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.exhibitions.infrastructure.repository import SqlWorkspaceRepository
from app.modules.identity.infrastructure.repository import SqlIdentityRepository
from app.modules.leads.application.contracts import (
    ExtractionFailed,
    ExtractionResult,
    LeadFieldsV1,
)
from app.modules.leads.infrastructure.repository import SqlLeadRepository
from app.shared.infrastructure.role_check import EXPECTED_SCHEMA_REVISION

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")


class CountingModel:
    """确定性的提取替身，记录调用次数：重放不能让它再被调用（不再收费）。"""

    model_id, prompt_version = "receipt-test-only", "lead-extraction-v1"

    def __init__(self) -> None:
        self.count = 0
        self.fail_next = False

    async def extract(self, source):
        self.count += 1
        if self.fail_next:
            # EXTRACTION_FAILED 不自动重试（EA-05/06 第 7 节）：客户停在“整理失败”。
            self.fail_next = False
            raise ExtractionFailed("EXTRACTION_FAILED", calls=1)
        fields = {**sample_fields(), "notes": source.content}
        changed = tuple(LeadFieldsV1.model_fields) if source.baseline is not None else None
        return ExtractionResult(LeadFieldsV1.model_validate(fields), self.model_id, {}, 1, changed)


@pytest.fixture
def env(local_users):  # noqa: F811
    """团队 A（a1 管理员、a2/a3 成员）、团队 B（b1）。注入的异常要变成 500 响应，不抛进测试。"""
    settings, _ = local_users
    world = World(settings)
    app = create_app(settings)
    model = CountingModel()
    app.state.extractor = model
    try:
        with TestClient(app, raise_server_exceptions=False) as client:
            yield world, Api(client), model
    finally:
        world.auth.cleanup()


def new_id() -> str:
    return str(uuid4())


def receipt_kind(world, user, client_id: str) -> str | None:
    """以本人身份读回执（RLS 只让人看到自己的）；没有时返回 None。"""
    with world.sql(user) as conn:
        row = conn.execute(
            "SELECT kind FROM app.sync_receipts WHERE client_id = %s", [client_id]
        ).fetchone()
    return row["kind"] if row else None


def admin_scalar(world, sql: str, params=()):
    with as_admin(world.settings) as conn:
        return next(iter(conn.execute(sql, params).fetchone().values()))


async def boom(*_args, **_kwargs):
    """替换仓储方法：在回执已经占用之后抛出未预期的异常（变成 500）。"""
    raise RuntimeError("injected failure after the receipt was claimed")


def lead_with_draft(api, user, fair_id: str) -> tuple[dict, dict, dict]:
    """建客户、提交一条记录并整理，返回 (客户, 记录, 待确认草稿 revision 1)。"""
    lead = api.lead(user, fair_id)
    message = api.message(user, lead["conversation_id"])
    api.process(user, message["id"])
    draft = api("GET", f"/leads/{lead['id']}", user)["draft"]
    assert draft["revision"] == 1
    return lead, message, draft


def test_create_exhibition_receipts(env, monkeypatch):
    world, api, _ = env
    a1, b1 = world.a1, world.b1
    x = new_id()
    fair = api("POST", "/exhibitions", a1, {"id": x, "name": "第一次"}, 201)
    # 1. 前端生成的 id 直接作为展会 id；有回执。
    assert fair["id"] == x and receipt_kind(world, a1, x) == "exhibition"
    # 2. 重发（即使请求体变了）返回当前状态，不插入第二个、不修改。
    again = api("POST", "/exhibitions", a1, {"id": x, "name": "重试时改了名字"}, 201)
    assert again["id"] == x and again["name"] == "第一次"
    assert again["updated_at"] == fair["updated_at"]
    assert admin_scalar(world, "SELECT count(*) FROM app.exhibitions WHERE id = %s", [x]) == 1
    # 4a. epoch 不一致（事务内校验失败）：没有回执；用正确的 epoch 重发同一个 id 正常执行。
    y = new_id()
    stale = {**a1, "headers": {**a1["headers"], "X-Membership-Epoch": new_id()}}
    api("POST", "/exhibitions", stale, {"id": y, "name": "旧 epoch"}, 409)
    assert receipt_kind(world, a1, y) is None
    assert api("POST", "/exhibitions", a1, {"id": y, "name": "补发"}, 201)["id"] == y
    # 4b. 占用回执之后注入异常：整个事务回滚，回执和展会都没有；重发正常执行。
    z = new_id()
    monkeypatch.setattr(SqlWorkspaceRepository, "insert", boom)
    api("POST", "/exhibitions", a1, {"id": z, "name": "注入"}, 500)
    monkeypatch.undo()
    assert receipt_kind(world, a1, z) is None
    assert admin_scalar(world, "SELECT count(*) FROM app.exhibitions WHERE id = %s", [z]) == 0
    assert api("POST", "/exhibitions", a1, {"id": z, "name": "注入后重发"}, 201)["id"] == z
    # 5. 同一个 ID 用于另一种操作 → 409，原操作不变。
    reused = api("PATCH", f"/exhibitions/{x}", a1, {"request_id": x, "name": "改"}, 409)
    assert api("GET", f"/exhibitions/{x}", a1)["name"] == "第一次"
    lead = api.lead(a1, x)
    api("POST", "/exhibitions", a1, {"id": lead["id"], "name": "撞客户 ID"}, 409)
    # 别的团队已有这个展会 id：409，文案与“ID 已用于另一个操作”相同，不透露是谁的；没有回执。
    clash = api("POST", "/exhibitions", b1, {"id": x, "name": "B 的展会"}, 409)
    assert clash["error"]["message"] == reused["error"]["message"]
    assert receipt_kind(world, b1, x) is None
    assert api("GET", "/exhibitions", b1)["items"] == []


def test_update_exhibition_receipts(env, monkeypatch):
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)
    path = f"/exhibitions/{fair['id']}"
    r = new_id()
    saved = api("PATCH", path, a1, {"request_id": r, "name": "改名"})
    # 1.
    assert saved["name"] == "改名" and receipt_kind(world, a1, r) == "exhibition_update"
    later = api("PATCH", path, a1, {"name": "之后又改"})
    # 2. 重发返回当前状态，不把“改名”再写一次，也不改 updated_at。
    replay = api("PATCH", path, a1, {"request_id": r, "name": "改名"})
    assert replay["name"] == "之后又改" and replay["updated_at"] == later["updated_at"]
    # 4a. 事务内的业务校验失败（结束日期早于开始日期）：没有回执；改正后用同一个 ID 重发正常执行。
    r2 = new_id()
    bad = {"request_id": r2, "start_date": "2026-02-01", "end_date": "2026-01-01"}
    api("PATCH", path, a1, bad, 422)
    assert receipt_kind(world, a1, r2) is None
    fixed = api("PATCH", path, a1, {**bad, "end_date": "2026-02-03"})
    assert fixed["end_date"] == "2026-02-03" and receipt_kind(world, a1, r2) == "exhibition_update"
    # 4b. 成员改别人的展会：403，没有回执；升为管理员后用同一个 ID 重发正常执行。
    r3 = new_id()
    api("PATCH", path, a2, {"request_id": r3, "name": "a2 改"}, 403)
    assert receipt_kind(world, a2, r3) is None
    api("PATCH", f"/team/members/{a2['id']}", a1, {"role": "admin"})
    assert api("PATCH", path, a2, {"request_id": r3, "name": "a2 改"})["name"] == "a2 改"
    # 4c. 注入异常。
    r4 = new_id()
    monkeypatch.setattr(SqlWorkspaceRepository, "update", boom)
    api("PATCH", path, a1, {"request_id": r4, "name": "注入"}, 500)
    monkeypatch.undo()
    assert receipt_kind(world, a1, r4) is None
    assert api("GET", path, a1)["name"] == "a2 改"
    assert api("PATCH", path, a1, {"request_id": r4, "name": "注入后重发"})["name"] == "注入后重发"
    # 5. 修改展会的 ID 拿去新建展会 → 409。
    api("POST", "/exhibitions", a1, {"id": r, "name": "撞"}, 409)
    # 目标不可见：b1 用自己的新 ID 修改 A 的展会 → 404，没有回执。
    r5 = new_id()
    api("PATCH", path, world.b1, {"request_id": r5, "name": "越权"}, 404)
    assert receipt_kind(world, world.b1, r5) is None


def test_team_update_receipts(env, monkeypatch):
    """EA-20 保存团队设置（公司背景与术语页）的回执，架构师验收 1–4、6（5 见并发测试）。"""
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    # 6. 新团队的公司英文名为空；成员 can_edit=False，管理员 True。
    fresh = api("GET", "/team", a1)
    assert fresh["company_name"] == "" and fresh["can_edit"] is True
    assert api("GET", "/team", a2)["can_edit"] is False
    # 1. 管理员保存三个字段，能改也能清空；每次都有回执。首尾空白先去掉再存。
    r = new_id()
    body = {
        "request_id": r,
        "company_name": "  Fictional Bags Ltd  ",
        "company_background": "虚构的包装袋工厂。",
        "product_glossary": "PP 袋\n",
    }
    saved = api("PATCH", "/team", a1, body)
    assert saved["company_name"] == "Fictional Bags Ltd" and saved["product_glossary"] == "PP 袋"
    assert receipt_kind(world, a1, r) == "team_update"
    r_clear = new_id()
    cleared = api("PATCH", "/team", a1, {"request_id": r_clear, "company_name": ""})
    assert cleared["company_name"] == "" and cleared["company_background"] == "虚构的包装袋工厂。"
    assert receipt_kind(world, a1, r_clear) == "team_update"
    # 2. 同一个 request_id 重发：成功，返回当前设置，updated_at 不第二次变化，不把旧值写回。
    replay = api("PATCH", "/team", a1, body)
    assert replay["company_name"] == "" and replay["updated_at"] == cleared["updated_at"]
    # 3. 成员保存被拒，没有回执；升为管理员后用同一个 ID 重发正常执行。
    r_member = new_id()
    api("PATCH", "/team", a2, {"request_id": r_member, "company_background": "越权"}, 403)
    assert receipt_kind(world, a2, r_member) is None
    assert api("GET", "/team", a1)["company_background"] == "虚构的包装袋工厂。"
    # 4. 只改公司英文名：另一位管理员刚改的公司介绍不受影响（缺省字段不变）。
    api("PATCH", f"/team/members/{a2['id']}", a1, {"role": "admin"})
    by_a2 = api("PATCH", "/team", a2, {"request_id": r_member, "company_background": "a2 刚改"})
    assert by_a2["company_background"] == "a2 刚改"
    only_name = api("PATCH", "/team", a1, {"company_name": "Only Name Ltd"})
    assert only_name["company_background"] == "a2 刚改"
    assert only_name["company_name"] == "Only Name Ltd"
    # 字数上限按 Unicode 字符、先去首尾空白：199 个字符加一个表情符号可以保存；201 个被拒。
    emoji_name = "A" * 199 + "\N{GRINNING FACE}"
    assert api("PATCH", "/team", a1, {"company_name": emoji_name})["company_name"] == emoji_name
    background = "字" * 5000 + "\n\n\n"
    assert (
        len(api("PATCH", "/team", a1, {"company_background": background})["company_background"])
        == 5000
    )
    r_long = new_id()
    api("PATCH", "/team", a1, {"request_id": r_long, "company_name": "A" * 201}, 422)
    assert receipt_kind(world, a1, r_long) is None
    # 占用回执之后注入异常：整个事务回滚，回执和修改都没有；重发正常执行。
    r_boom = new_id()
    monkeypatch.setattr(SqlIdentityRepository, "update_team_settings", boom)
    api("PATCH", "/team", a1, {"request_id": r_boom, "company_name": "注入"}, 500)
    monkeypatch.undo()
    assert receipt_kind(world, a1, r_boom) is None
    assert api("GET", "/team", a1)["company_name"] == emoji_name
    assert (
        api("PATCH", "/team", a1, {"request_id": r_boom, "company_name": "X"})["company_name"]
        == "X"
    )
    # 5. 同一个 ID 用于别的操作 → 409；request_id 必填。
    api("POST", "/exhibitions", a1, {"id": r, "name": "撞团队设置的 ID"}, 409)
    response = api.client.request(
        "PATCH", "/api/v1/team", headers=a1["headers"], json={"company_name": "no id"}
    )
    assert response.status_code == 422


def test_edit_draft_receipts(env, monkeypatch):
    world, api, _ = env
    a1 = world.a1
    fair = api.exhibition(a1)
    lead, _, draft = lead_with_draft(api, a1, fair["id"])
    path = f"/lead-drafts/{draft['id']}"
    fields = {**draft["candidate_data"], "notes": "人工核对"}
    r = new_id()
    saved = api("PATCH", path, a1, {"request_id": r, "revision": 1, "fields": fields})
    # 1.
    assert saved["revision"] == 2 and receipt_kind(world, a1, r) == "draft_edit"
    # 2. 重发：不按过时的 revision 报 409，也不再递增 revision。
    replay = api("PATCH", path, a1, {"request_id": r, "revision": 1, "fields": fields})
    assert replay["revision"] == 2 and replay["candidate_data"]["notes"] == "人工核对"
    # 4a. 版本冲突：没有回执；改正 revision 后同一个 ID 正常执行。
    r2 = new_id()
    second = {**fields, "notes": "第二次"}
    api("PATCH", path, a1, {"request_id": r2, "revision": 1, "fields": second}, 409)
    assert receipt_kind(world, a1, r2) is None
    assert (
        api("PATCH", path, a1, {"request_id": r2, "revision": 2, "fields": second})["revision"] == 3
    )
    # 4b. 注入异常：revision 不变；重发正常执行。
    r3 = new_id()
    third = {**fields, "notes": "第三次"}
    monkeypatch.setattr(SqlLeadRepository, "edit_draft", boom)
    api("PATCH", path, a1, {"request_id": r3, "revision": 3, "fields": third}, 500)
    monkeypatch.undo()
    assert receipt_kind(world, a1, r3) is None
    assert api("GET", f"/leads/{lead['id']}", a1)["draft"]["revision"] == 3
    assert (
        api("PATCH", path, a1, {"request_id": r3, "revision": 3, "fields": third})["revision"] == 4
    )
    # 5. 编辑草稿的 ID 拿去确认 → 409，客户版本不变。
    api("POST", path + "/confirm", a1, {"request_id": r, "revision": 4, "base_version": 0}, 409)
    assert api("GET", f"/leads/{lead['id']}", a1)["version"] == 0


def test_confirm_draft_receipts(env, monkeypatch):
    world, api, _ = env
    a1 = world.a1
    fair = api.exhibition(a1)
    lead, _, draft = lead_with_draft(api, a1, fair["id"])
    path = f"/lead-drafts/{draft['id']}/confirm"
    c = new_id()
    body = {"request_id": c, "revision": 1, "base_version": 0}
    # 4a. 版本冲突：没有回执。
    api("POST", path, a1, {**body, "base_version": 5}, 409)
    assert receipt_kind(world, a1, c) is None
    # 4b. 注入异常：没有回执，客户版本不变。
    monkeypatch.setattr(SqlLeadRepository, "confirm", boom)
    api("POST", path, a1, body, 500)
    monkeypatch.undo()
    assert receipt_kind(world, a1, c) is None
    assert api("GET", f"/leads/{lead['id']}", a1)["version"] == 0
    # 1. 失败过的同一个 ID 现在正常执行，并留下回执。
    assert api("POST", path, a1, body)["version"] == 1
    assert receipt_kind(world, a1, c) == "draft_confirm"
    # 2/3. 成功后重发：返回成功（不是版本冲突），版本不再递增。
    assert api("POST", path, a1, body)["version"] == 1
    # 之后客户又被确认到版本 2：重发第一次确认仍然成功，返回当前状态，不报 409。
    message = api.message(a1, lead["conversation_id"], "改成 800 个")
    api.process(a1, message["id"])
    newer = api("GET", f"/leads/{lead['id']}", a1)["draft"]
    api(
        "POST",
        f"/lead-drafts/{newer['id']}/confirm",
        a1,
        {"revision": newer["revision"], "base_version": 1},
    )
    replay = api("POST", path, a1, body)
    assert replay["version"] == 2 and replay["id"] == lead["id"]
    # 5. 确认的 ID 拿去重新整理 → 409，不启动运行。
    runs_sql = "SELECT count(*) FROM app.processing_runs WHERE team_id = %s"
    runs = admin_scalar(world, runs_sql, [a1["team_id"]])
    api.retry(a1, lead["id"], c, 409)
    assert admin_scalar(world, runs_sql, [a1["team_id"]]) == runs


def failed_lead(api, model, user, fair_id: str, content: str = "John 需要 500 个"):
    """建客户并提交一条记录，让后台整理失败一次（不自动重试的错误码），返回 (客户, 记录, 运行)。"""
    lead = api.lead(user, fair_id)
    model.fail_next = True
    message = api.message(user, lead["conversation_id"], content)
    run = api.process(user, message["id"])
    assert run["status"] == "failed" and run["error_code"] == "EXTRACTION_FAILED"
    return lead, message, run


def test_process_receipts(env, monkeypatch):
    """手动重新整理（POST /leads/{id}/process）的回执：只有这次请求新建了运行才有回执。"""
    world, api, model = env
    a1 = world.a1
    fair = api.exhibition(a1)
    lead, message, _ = failed_lead(api, model, a1, fair["id"])
    a = new_id()
    accepted = api.retry(a1, lead["id"], a)
    run = accepted["run"]
    # 1. 新建运行、写回执；提交记录时服务器登记的运行没有回执。
    assert run["status"] == "running" and run["attempt_id"] == a and run["attempt_no"] == 1
    assert accepted["processing"]["state"] == "processing"
    assert receipt_kind(world, a1, a) == "process"
    api.drain()
    calls = model.count
    # 2. 重发：同一个运行，不再调用模型（不再收费），不新增运行行。
    replay = api.retry(a1, lead["id"], a)
    assert replay["run"]["id"] == run["id"] and replay["run"]["status"] == "succeeded"
    api.drain()
    assert model.count == calls
    runs_sql = "SELECT count(*) FROM app.processing_runs WHERE attempt_id = %s"
    assert admin_scalar(world, runs_sql, [a]) == 1
    # 4a. 没有要整理的记录：返回当前状态，不写回执，不新建运行。
    a2 = new_id()
    idle = api.retry(a1, lead["id"], a2)
    assert idle["processing"]["state"] == "idle" and receipt_kind(world, a1, a2) is None
    assert admin_scalar(world, runs_sql, [a2]) == 0
    # 4b. 注入异常（登记运行时失败）：没有回执、没有运行、没调用模型；重发正常执行。
    model.fail_next = True
    api.message(a1, lead["conversation_id"], "改成 800 个")
    api.drain()
    assert api("GET", f"/leads/{lead['id']}", a1)["processing"]["state"] == "failed"
    calls = model.count
    a3 = new_id()
    monkeypatch.setattr(SqlLeadRepository, "start_run", boom)
    api("POST", f"/leads/{lead['id']}/process", a1, {"attempt_id": a3}, 500)
    monkeypatch.undo()
    assert receipt_kind(world, a1, a3) is None
    assert admin_scalar(world, runs_sql, [a3]) == 0 and model.count == calls
    retried = api.retry(a1, lead["id"], a3)
    api.drain()
    assert api("GET", f"/processing-runs/{retried['run']['id']}", a1)["status"] == "succeeded"
    assert model.count == calls + 1
    # 5. 整理的 ID 拿去编辑草稿 → 409；同一个 attempt_id 用于另一位客户 → 409。
    draft = api("GET", f"/leads/{lead['id']}", a1)["draft"]
    edit = {"request_id": a, "revision": draft["revision"], "fields": draft["candidate_data"]}
    api("PATCH", f"/lead-drafts/{draft['id']}", a1, edit, 409)
    other, _, _ = failed_lead(api, model, a1, fair["id"], "另一位客户")
    calls = model.count
    taken = api.retry(a1, other["id"], a, 409)
    assert taken["error"]["message"] == "处理标识已用于另一位客户。"
    assert model.count == calls


def runs_with_attempt(world, attempt_id: str) -> list[dict]:
    with as_admin(world.settings) as conn:
        return conn.execute(
            "SELECT id, message_id, status FROM app.processing_runs WHERE attempt_id = %s",
            [attempt_id],
        ).fetchall()


def test_process_id_first_used_without_a_new_run(env):
    """QA EA-QA-11 D1：第一次使用时没新建运行（客户已全部整理好）就不写回执；
    这个编号之后用到另一位整理失败的客户上，按第一次请求正常整理，不返回别的客户的结果。"""
    world, api, model = env
    a1 = world.a1
    fair = api.exhibition(a1)
    lead_a = api.lead(a1, fair["id"])
    message_a = api.message(a1, lead_a["conversation_id"], "A 客户")
    done = api.process(a1, message_a["id"])
    assert done["status"] == "succeeded"
    calls = model.count
    k = new_id()
    # 第一次使用：A 没有要整理的记录，返回当前状态，不调用模型，不写回执。
    first = api.retry(a1, lead_a["id"], k)
    assert first["run"]["id"] == done["id"] and first["processing"]["state"] == "idle"
    assert model.count == calls and receipt_kind(world, a1, k) is None
    # 回应丢了、对 A 重发同一个 K：仍是当前状态，不调用模型。
    assert api.retry(a1, lead_a["id"], k)["run"]["id"] == done["id"]
    api.drain()
    assert model.count == calls and runs_with_attempt(world, k) == []
    # 同一个 K 用到整理失败的客户 B：新建运行，调用模型一次，写回执。
    lead_b, message_b, failed = failed_lead(api, model, a1, fair["id"], "B 客户")
    calls = model.count
    run_b = api.retry(a1, lead_b["id"], k)["run"]
    assert run_b["message_id"] == message_b["id"] and run_b["id"] != failed["id"]
    api.drain()
    assert model.count == calls + 1 and receipt_kind(world, a1, k) == "process"
    assert [row["message_id"] for row in runs_with_attempt(world, k)] == [UUID(message_b["id"])]
    # K 已绑定到 B：再用到 A → 409，不调用模型。
    taken = api.retry(a1, lead_a["id"], k, 409)
    assert taken["error"]["message"] == "处理标识已用于另一位客户。"
    assert model.count == calls + 1


def test_process_id_retried_after_an_in_lease_run_expired(env):
    """重新整理时客户有别人租约内的运行：返回它、不写回执。租约过期后，下一次读状态把它
    标为 RUN_EXPIRED 并按第 2 次尝试重新登记；同一个编号重发仍返回进行中的运行、不写回执。"""
    world, api, model = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)
    lead, message, _ = failed_lead(api, model, a1, fair["id"])
    others = uuid4()
    with world.sql(a2) as conn:
        conn.execute(
            """INSERT INTO app.processing_runs(id, team_id, created_by, message_id, attempt_id,
                   status, model_id, prompt_version)
               VALUES (%s, %s, %s, %s, %s, 'running', 'other-device', 'lead-extraction-v1')""",
            [others, a1["team_id"], a2["id"], message["id"], uuid4()],
        )
    k = new_id()
    calls = model.count
    first = api.retry(a1, lead["id"], k)
    assert first["run"]["id"] == str(others) and first["run"]["status"] == "running"
    assert model.count == calls and receipt_kind(world, a1, k) is None
    with as_admin(world.settings) as conn:
        conn.execute(
            "UPDATE app.processing_runs SET started_at = now() - interval '121 seconds' "
            "WHERE id = %s",
            [others],
        )
    resumed = api.retry(a1, lead["id"], k)
    assert resumed["run"]["id"] != str(others) and resumed["run"]["attempt_no"] == 2
    assert receipt_kind(world, a1, k) is None
    api.drain()
    assert model.count == calls + 1
    expired = admin_scalar(
        world, "SELECT error_code FROM app.processing_runs WHERE id = %s", [others]
    )
    assert expired == "RUN_EXPIRED"
    assert api("GET", f"/leads/{lead['id']}", a1)["processing"]["state"] == "idle"


def raw(api, method: str, path: str, user: dict, body: dict) -> tuple[int, dict]:
    """不断言状态码的请求：并发测试里两个请求谁先谁后不确定。"""
    response = api.client.request(method, "/api/v1" + path, headers=user["headers"], json=body)
    return response.status_code, response.json()


def test_same_process_id_on_two_leads_concurrently(env):
    """同一个编号同时用在两位整理失败的客户上：两边锁的是不同的客户行，都走到占用回执；
    后到的停在回执主键上，先到的提交后它重新按运行判断 → 409。只建一个运行、模型调用一次。"""
    world, api, model = env
    a1 = world.a1
    fair = api.exhibition(a1)
    leads = [failed_lead(api, model, a1, fair["id"], content)[0] for content in ("甲", "乙")]
    k = new_id()
    calls = model.count
    holder = connect_local(admin_url(world.settings))
    try:
        # 先到的占用回执后停在新建运行上（表锁），后到的停在回执主键上。
        holder.execute("LOCK TABLE app.processing_runs IN SHARE MODE")
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(raw, api, "POST", f"/leads/{lead['id']}/process", a1, {"attempt_id": k})
                for lead in leads
            ]
            wait_for_lock_waiters(world)
            holder.commit()
            outcomes = [future.result(timeout=30) for future in futures]
    finally:
        holder.rollback()
        holder.close()
    assert sorted(status for status, _ in outcomes) == [202, 409]
    winner = next(body for status, body in outcomes if status == 202)
    loser = next(body for status, body in outcomes if status == 409)
    assert winner["run"]["status"] == "running"
    assert loser["error"]["message"] == "处理标识已用于另一位客户。"
    api.drain()
    assert len(runs_with_attempt(world, k)) == 1 and model.count == calls + 1
    assert receipt_kind(world, a1, k) == "process"


def wait_for_lock_waiters(world, timeout: float = 10.0, *, on_receipt: bool = True) -> None:
    """等到两个请求都在锁上：一个停在回执主键（后到的），另一个停在测试持有的业务锁上。

    ``on_receipt=False``：AI 整理先锁客户、新建运行前才占用回执，相同编号的两个请求
    都停在测试持有的客户行锁上，没有人停在回执主键上。
    """
    queries: list[str] = []
    with connect_local(runtime_url(world.settings), autocommit=True) as probe:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            rows = probe.execute(
                "SELECT query FROM pg_stat_activity WHERE wait_event_type = 'Lock' "
                "AND pid <> pg_backend_pid()"
            ).fetchall()
            queries = [row[0] for row in rows]
            receipt_wait = any("INSERT INTO app.sync_receipts" in q for q in queries)
            if len(queries) >= 2 and (receipt_wait or not on_receipt):
                return
            time.sleep(0.05)
    raise AssertionError(f"requests did not overlap on locks: {queries}")


@pytest.mark.parametrize(
    "endpoint",
    ["exhibition", "exhibition_update", "draft_edit", "draft_confirm", "process", "team_update"],
)
def test_concurrent_identical_requests_take_effect_once(env, endpoint):
    """6. 同一个 ID 的两个请求同时到达：都成功，只生效一次，没有死锁和 500。"""
    world, api, model = env
    a1 = world.a1
    fair = api.exhibition(a1)
    same = new_id()
    if endpoint == "exhibition":
        method, path, body, status = "POST", "/exhibitions", {"id": same, "name": "并发"}, 201
        hold, params = "LOCK TABLE app.exhibitions IN SHARE MODE", []
    elif endpoint == "exhibition_update":
        method, path, status = "PATCH", f"/exhibitions/{fair['id']}", 200
        body = {"request_id": same, "name": "并发改名"}
        hold, params = "SELECT 1 FROM app.exhibitions WHERE id = %s FOR UPDATE", [fair["id"]]
    elif endpoint == "team_update":
        # 两个请求都先在 begin_team_change 里等团队行锁（固定锁顺序），拿到锁的先占回执；
        # 后到的拿到团队行锁时先到的已提交，占用失败走重放。所以没有人停在回执主键上。
        method, path, status = "PATCH", "/team", 200
        body = {"request_id": same, "company_name": "Concurrent Ltd"}
        hold, params = "SELECT 1 FROM app.teams WHERE id = %s FOR UPDATE", [a1["team_id"]]
    else:
        if endpoint == "process":
            lead, message, _ = failed_lead(api, model, a1, fair["id"])
        else:
            lead, message, draft = lead_with_draft(api, a1, fair["id"])
        hold, params, status = "SELECT 1 FROM app.leads WHERE id = %s FOR UPDATE", [lead["id"]], 200
        if endpoint == "draft_edit":
            method, path = "PATCH", f"/lead-drafts/{draft['id']}"
            body = {"request_id": same, "revision": 1, "fields": draft["candidate_data"]}
        elif endpoint == "draft_confirm":
            method, path = "POST", f"/lead-drafts/{draft['id']}/confirm"
            body = {"request_id": same, "revision": 1, "base_version": 0}
        else:
            method, path, status = "POST", f"/leads/{lead['id']}/process", 202
            body = {"attempt_id": same}
    calls = model.count
    holder = connect_local(admin_url(world.settings))
    try:
        holder.execute(hold, params)
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(api, method, path, a1, body, status) for _ in range(2)]
            wait_for_lock_waiters(world, on_receipt=endpoint not in ("process", "team_update"))
            holder.commit()
            first, second = (future.result(timeout=30) for future in futures)
    finally:
        holder.rollback()
        holder.close()
    assert receipt_kind(world, a1, same) == endpoint
    if endpoint == "exhibition":
        assert first["id"] == second["id"] == same
        sql = "SELECT count(*) FROM app.exhibitions WHERE id = %s"
        assert admin_scalar(world, sql, [same]) == 1
    elif endpoint == "exhibition_update":
        assert first["name"] == second["name"] == "并发改名"
        assert first["updated_at"] == second["updated_at"]
    elif endpoint == "team_update":
        assert first["company_name"] == second["company_name"] == "Concurrent Ltd"
        assert first["updated_at"] == second["updated_at"]
    elif endpoint == "draft_edit":
        assert first["revision"] == second["revision"] == 2
        assert api("GET", f"/leads/{lead['id']}", a1)["draft"]["revision"] == 2
    elif endpoint == "draft_confirm":
        assert first["version"] == second["version"] == 1
        assert api("GET", f"/leads/{lead['id']}", a1)["version"] == 1
    else:
        api.drain()
        assert first["run"]["id"] == second["run"]["id"] and model.count == calls + 1
        sql = "SELECT count(*) FROM app.processing_runs WHERE attempt_id = %s"
        assert admin_scalar(world, sql, [same]) == 1


def test_someone_else_confirmed_the_draft(env):
    """7. 管理员先确认了 a2 的草稿：a2 的确认得到冲突（不是成功），a2 的 ID 没有回执。"""
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)
    lead, _, draft = lead_with_draft(api, a2, fair["id"])
    path = f"/lead-drafts/{draft['id']}/confirm"
    mine, theirs = new_id(), new_id()
    assert (
        api("POST", path, a1, {"request_id": theirs, "revision": 1, "base_version": 0})["version"]
        == 1
    )
    conflict = api("POST", path, a2, {"request_id": mine, "revision": 1, "base_version": 0}, 409)
    assert conflict["error"]["code"] == "DRAFT_STATE_CHANGED"
    assert receipt_kind(world, a2, mine) is None
    assert api("GET", f"/leads/{lead['id']}", a2)["version"] == 1
    # 回执是个人的：a1 的 ID 对 a2 不可见，a2 用它确认是 a2 自己的新提交，同样冲突。
    api("POST", path, a2, {"request_id": theirs, "revision": 1, "base_version": 0}, 409)


def test_receipt_query_is_personal(env):
    """8. 回执只回答本人的 ID：同队成员和别的团队用同一个 UUID 查询都拿不到。"""
    world, api, _ = env
    a1, a2, b1 = world.a1, world.a2, world.b1
    x = new_id()
    api("POST", "/exhibitions", a1, {"id": x, "name": "a1 的展会"}, 201)
    r = new_id()
    api("PATCH", f"/exhibitions/{x}", a1, {"request_id": r, "name": "改"})
    unknown = new_id()
    query = {"client_ids": [x, r, unknown]}
    assert set(api("POST", "/sync/receipts", a1, query)["accepted"]) == {x, r}
    assert api("POST", "/sync/receipts", a2, query)["accepted"] == []
    assert api("POST", "/sync/receipts", b1, query)["accepted"] == []
    with world.sql(b1) as conn:
        hidden = conn.execute(
            "SELECT count(*) AS n FROM app.sync_receipts WHERE client_id = ANY(%s)",
            [[UUID(x), UUID(r)]],
        ).fetchone()
    assert hidden["n"] == 0


def test_removed_member_can_still_query_receipts(env):
    """9. 被移除的成员：其他接口 403，但仍能查到自己以前的回执（行为不变）。"""
    world, api, _ = env
    a1, a3 = world.a1, world.a3
    x = new_id()
    api("POST", "/exhibitions", a3, {"id": x, "name": "a3 的展会"}, 201)
    r = new_id()
    api("PATCH", f"/exhibitions/{x}", a3, {"request_id": r, "name": "a3 改"})
    api("DELETE", f"/team/members/{a3['id']}", a1)
    api("GET", "/exhibitions", a3, status=403)
    assert set(api("POST", "/sync/receipts", a3, {"client_ids": [x, r]})["accepted"]) == {x, r}


# ---------------------------------------------------------------------------- 迁移 tb0006

CHECKS = """SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
            WHERE conrelid = 'app.sync_receipts'::regclass AND contype = 'c' ORDER BY conname"""


def load_tb0006():
    path = BACKEND / "alembic/versions/tb0006_receipt_kind_format.py"
    spec = importlib.util.spec_from_file_location("tb0006_receipt_kind_format", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_downgrade(conn) -> None:
    """在给定连接（调用方的事务）里执行 tb0006 的降级函数：Operations.context 让 ``op`` 指向它。"""
    with Operations.context(MigrationContext.configure(conn)):
        load_tb0006().downgrade()


def test_tb0006_upgrade_matches_fresh_and_downgrade_rule(local_users):  # noqa: F811
    """10. 停在 tb0005 的库升级到 tb0006 后与新库相同（可重复执行）；降级在有新种类回执时拒绝。"""
    settings, (alice, _) = local_users
    with as_admin(settings) as conn:
        fresh = conn.execute(CHECKS).fetchall()
    assert [row["conname"] for row in fresh] == ["sync_receipts_kind_check"]
    assert "'^[a-z_]{1,32}$'" in fresh[0]["definition"]
    try:
        # 模拟停在 tb0005 的库：恢复 tb0002 的约束并把版本号退回。库里已有其他测试写的新种类回执，
        # 真实的 tb0005 库不会有，所以用 NOT VALID 跳过对已有行的检查（只影响这次模拟）。
        with as_admin(settings) as conn:
            conn.execute("ALTER TABLE app.sync_receipts DROP CONSTRAINT sync_receipts_kind_check")
            conn.execute(
                "ALTER TABLE app.sync_receipts ADD CONSTRAINT sync_receipts_kind_check "
                "CHECK (kind IN ('message', 'lead')) NOT VALID"
            )
        stamp(settings, "tb0005")
        for _ in range(2):  # 第二次：约束已是新格式时再执行一次（可重复执行）
            result = alembic_upgrade("tb0006")
            assert result.returncode == 0, result.stderr[-2000:]
            with as_admin(settings) as conn:
                assert conn.execute(CHECKS).fetchall() == fresh
                version = conn.execute("SELECT version_num FROM public.alembic_version").fetchone()
            assert version["version_num"] == "tb0006"
            stamp(settings, "tb0005")
        stamp(settings, EXPECTED_SCHEMA_REVISION)
    finally:
        with as_admin(settings) as conn:
            conn.execute(
                "ALTER TABLE app.sync_receipts DROP CONSTRAINT IF EXISTS sync_receipts_kind_check"
            )
            conn.execute(
                "ALTER TABLE app.sync_receipts ADD CONSTRAINT sync_receipts_kind_check "
                "CHECK (kind ~ '^[a-z_]{1,32}$')"
            )
        stamp(settings, EXPECTED_SCHEMA_REVISION)

    # 新格式拒绝不合格式的种类（大写、连字符、超长）。
    for bad in ("Draft", "draft-edit", "a" * 33):
        with pytest.raises(psycopg.errors.CheckViolation):
            with as_admin(settings) as conn:
                conn.execute(
                    "INSERT INTO app.sync_receipts(user_id, client_id, kind) VALUES (%s, %s, %s)",
                    [alice["id"], uuid4(), bad],
                )

    # 迁移角色的 SQLAlchemy 引擎也只经 connect_local 拿连接（EA-SEC-05）：URL 里不带主机，
    # 连接全部由 creator 提供，PG* 环境变量改不了目标。
    engine = create_engine(
        "postgresql+psycopg://", creator=lambda: connect_local(admin_url(settings))
    )
    try:
        # 降级：有新种类的回执时拒绝，约束保持不变（事务回滚）。
        with engine.connect() as conn:
            conn.execute(
                text(
                    "INSERT INTO app.sync_receipts(user_id, client_id, kind) "
                    "VALUES (:user, :client, 'draft_edit')"
                ),
                {"user": alice["id"], "client": uuid4()},
            )
            with pytest.raises(DBAPIError, match="refusing downgrade"):
                run_downgrade(conn)
            conn.rollback()
        # 没有新种类时降级成功，恢复 tb0002 的约束（同名、只允许两种旧值）；随后回滚，不改测试库。
        with engine.connect() as conn:
            conn.execute(
                text("DELETE FROM app.sync_receipts WHERE kind NOT IN ('message', 'lead')")
            )
            run_downgrade(conn)
            restored = [dict(row) for row in conn.execute(text(CHECKS)).mappings()]
            conn.rollback()
        assert [row["conname"] for row in restored] == ["sync_receipts_kind_check"]
        assert "'message'" in restored[0]["definition"] and "'lead'" in restored[0]["definition"]
        assert "~" not in restored[0]["definition"]
    finally:
        engine.dispose()
    with as_admin(settings) as conn:
        assert conn.execute(CHECKS).fetchall() == fresh
