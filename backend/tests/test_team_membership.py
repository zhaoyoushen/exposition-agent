"""成员关系的数据库层测试（ADR 0014 第 12 节第 8–11、18、19 项）。

邀请、改角色、移除的 HTTP 接口和“移除时转交随手记”的服务用例属于 EA-03；这里直接调用
基线里的 SECURITY DEFINER 函数，并以管理员身份在 RLS 下执行转交 SQL，验证数据库层的
策略、锁顺序和并发行为已经能支撑 EA-03。普通业务请求仍走真实 API。

并发测试用两个真实的 app_runtime 连接按固定顺序执行：先让第一个连接持有锁，
在另一个线程里启动第二个连接，用 pg_stat_activity 断言它确实在锁上等待，再提交第一个。
断言结果只会是业务错误（LAST_ADMIN、权限错误、TEAM_CHANGED）或成功，绝不是死锁 40P01。
"""

import asyncio
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from uuid import UUID, uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from local_stack import connect_local
from psycopg.rows import dict_row
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from team_support import (
    Api,
    World,
    accept,
    as_admin,
    invite,
    reload_actor,
    runtime_url,
    sqlstate,
)
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.identity.infrastructure.repository import (
    SqlIdentityRepository,
    begin_team_change,
)
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1
from app.modules.leads.application.service import LeadService
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork
from app.shared.domain.errors import Forbidden

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")


class Model:
    model_id, prompt_version = "membership-test-only", "lead-extraction-v1"

    async def extract(self, source):
        return ExtractionResult(LeadFieldsV1.model_validate(sample_fields()), self.model_id, {}, 1)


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


def connect(world, user):
    """手动管理事务的 app_runtime 连接（调用方负责 commit/rollback/close）。"""
    conn = connect_local(runtime_url(world.settings), row_factory=dict_row)
    conn.execute("SELECT set_config('app.user_id', %s, true)", [user["id"]])
    return conn


def wait_until_blocked(world, pid: int, timeout: float = 5.0) -> None:
    with connect_local(runtime_url(world.settings), autocommit=True) as probe:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            row = probe.execute(
                "SELECT wait_event_type FROM pg_stat_activity WHERE pid = %s", [pid]
            ).fetchone()
            if row and row[0] == "Lock":
                return
            time.sleep(0.05)
    raise AssertionError(f"backend {pid} never waited on a lock")


def run_blocked(world, first, second_user, second_sql, params=()):
    """first 已持有锁；在线程里让第二个连接执行 second_sql，断言它等锁，再提交 first。"""
    second = connect(world, second_user)
    outcome: dict = {}

    def target():
        try:
            outcome["rows"] = second.execute(second_sql, params).fetchall()
            second.commit()
        except psycopg.Error as error:
            outcome["error"] = error
            second.rollback()

    thread = threading.Thread(target=target)
    thread.start()
    try:
        wait_until_blocked(world, second.info.backend_pid)
        first.commit()
        thread.join(10)
        assert not thread.is_alive()
    finally:
        first.close()
        second.close()
    error = outcome.get("error")
    assert error is None or sqlstate(error) != "40P01", "deadlock"
    return outcome


def sql_error(world, user, statement, params=()):
    with pytest.raises(psycopg.Error) as error:
        with world.sql(user) as conn:
            conn.execute(statement, params)
    return error.value


def transfer_notes(conn, admin, removed_id):
    """转交步骤（第 5 节）的 SQL 版，以管理员身份在 RLS 下直接执行，返回更新行数。

    用来在数据库层单独验证策略（移除前 0 行、移除后能改、提交后再也匹配不到）。
    应用里的实现是 ``leads/infrastructure/team_data.py`` 的 ``transfer_open_notes``，
    由 ``DELETE /team/members/{id}`` 调用，HTTP 层的测试见 test_team_invites.py。
    """
    rows = conn.execute(
        """SELECT m.id, c.exhibition_id FROM app.messages m
           JOIN app.conversations c ON c.id = m.conversation_id
           WHERE m.conversation_kind = 'notes' AND m.notes_holder_id = %s
             AND m.resolution IS DISTINCT FROM 'customer' ORDER BY m.sequence""",
        [removed_id],
    ).fetchall()
    moved = 0
    for row in rows:
        conn.execute(
            """INSERT INTO app.conversations(id,team_id,created_by,kind,exhibition_id,
                   notes_holder_id) VALUES (%s,%s,%s,'notes',%s,%s) ON CONFLICT DO NOTHING""",
            [uuid4(), admin["team_id"], admin["id"], row["exhibition_id"], admin["id"]],
        )
        target = conn.execute(
            """SELECT c.id, coalesce((SELECT max(sequence) FROM app.messages
                   WHERE conversation_id = c.id), 0) + 1 AS next
               FROM app.conversations c WHERE c.kind = 'notes' AND c.exhibition_id = %s
                 AND c.notes_holder_id = %s""",
            [row["exhibition_id"], admin["id"]],
        ).fetchone()
        moved += conn.execute(
            """UPDATE app.messages SET conversation_id = %s, notes_holder_id = %s, sequence = %s
               WHERE id = %s""",
            [target["id"], admin["id"], target["next"], row["id"]],
        ).rowcount
    return moved


def test_removed_member_history_transfer_and_rejoin(env):
    """第 8、10 项：移除、转交随手记、被移除者的请求、回执、重新加入。"""
    world, api, _ = env
    a1, a2, a3 = world.a1, world.a2, world.a3
    fair = api.exhibition(a1)
    a3_lead = api.lead(a3, fair["id"])
    a3_record = api.message(a3, a3_lead["conversation_id"], "a3 的客户记录")
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", a3)
    open_notes = [api.message(a3, notes["id"], f"a3 未分配 {n}") for n in range(2)]
    routed_note = api.message(a3, notes["id"], "a3 已分配")
    api("POST", f"/messages/{routed_note['id']}/resolve", a3, {"target": "note"})
    assigned = api.message(a3, notes["id"], "a3 分配给客户")
    other_lead = api.lead(a2, fair["id"])
    api(
        "POST",
        f"/messages/{assigned['id']}/resolve",
        a3,
        {"target": "existing", "lead_id": other_lead["id"]},
    )
    old_epoch = a3["epoch"]
    old_headers = dict(a3["headers"])
    with world.sql(a1) as conn:
        assert transfer_notes(conn, a1, a3["id"]) == 0  # 移除前，管理员看不到成员的随手记
    with world.sql(a1) as conn:
        conn.execute("SELECT app.remove_member(%s)", [a3["id"]])
        # 3 条：两条未分配 + 一条标记为“笔记”；已分配给客户的原文不转交。
        assert transfer_notes(conn, a1, a3["id"]) == 3
    with world.sql(a1) as conn:
        assert transfer_notes(conn, a1, a3["id"]) == 0  # 提交后条件再也匹配不到
        leftover = conn.execute(
            "SELECT count(*) AS n FROM app.messages WHERE id = %s", [assigned["id"]]
        ).fetchone()["n"]
    assert leftover == 0  # 已分配过的原文没有人能看到
    mine = api("GET", f"/exhibitions/{fair['id']}/conversation", a1)["messages"]
    assert {m["id"] for m in mine} >= {m["id"] for m in open_notes}
    assert all(m["created_by"] == a3["id"] for m in mine)
    # 管理员分配转交来的随手记：生成的客户记录录入人仍是 a3（was_removed_member）。
    target = api.lead(a1, fair["id"])
    api(
        "POST",
        f"/messages/{open_notes[0]['id']}/resolve",
        a1,
        {"target": "existing", "lead_id": target["id"]},
    )
    assert api("GET", f"/leads/{target['id']}", a1)["messages"][0]["created_by"] == a3["id"]
    # a3 的业务请求被拒绝；历史客户和记录仍在团队里，录入人名字保留。
    forbidden = api("GET", "/exhibitions", a3, status=403)
    assert forbidden["error"]["code"] == "TEAM_MEMBERSHIP_REVOKED"
    history = api("GET", f"/leads/{a3_lead['id']}", a2)
    assert history["created_by"] == a3["id"] and history["messages"][0]["id"] == a3_record["id"]
    with world.sql(a1) as conn:
        names = {
            str(r["user_id"]): r for r in conn.execute("SELECT * FROM app.team_member_names()")
        }
    assert names[a3["id"]]["removed_at"] is not None and names[a3["id"]]["display_name"]
    # 回执：移除前已入库的 ID 仍显示为已入库；从未入库的不在其中。
    unknown = str(uuid4())
    receipts = api(
        "POST",
        "/sync/receipts",
        a3,
        {"client_ids": [a3_record["client_message_id"], a3_lead["id"], unknown]},
    )
    assert set(receipts["accepted"]) == {a3_record["client_message_id"], a3_lead["id"]}
    api("POST", "/sync/receipts", a3, {"client_ids": [str(uuid4())] * 201}, 422)
    # /me 给 a3 新的个人团队；带旧 epoch 的提交返回 409，不进入任何团队。
    me = api("GET", "/me", a3)
    assert me["team"]["id"] != a1["team_id"] and me["membership_epoch"] != old_epoch
    stale = api("POST", "/exhibitions", {**a3, "headers": old_headers}, {"name": "旧"}, 409)
    assert stale["error"]["code"] == "MEMBERSHIP_EPOCH_MISMATCH"
    # 重新加入（Q10）：prepare 返回 (sole_member, removed)，commit 删除个人团队并激活旧成员行。
    personal = me["team"]["id"]
    state = accept(world.settings, a3, invite(world.settings, a1))
    assert (state["current_state"], state["target_row"]) == ("sole_member", "removed")
    with as_admin(world.settings) as conn:
        row = conn.execute(
            "SELECT role, removal_count, removed_at, membership_epoch FROM app.team_members "
            "WHERE team_id = %s AND user_id = %s",
            [a1["team_id"], a3["id"]],
        ).fetchone()
        assert (
            conn.execute(
                "SELECT count(*) AS n FROM app.teams WHERE id = %s", [personal]
            ).fetchone()["n"]
            == 0
        )
    assert row["role"] == "member" and row["removal_count"] == 1 and row["removed_at"] is None
    assert str(row["membership_epoch"]) not in (old_epoch, me["membership_epoch"])
    api("POST", "/exhibitions", {**a3, "headers": old_headers}, {"name": "旧"}, 409)
    api("POST", "/exhibitions", a3, {"name": "新 epoch"}, 201)
    # 重新加入后，管理员仍能分配从 a3 转来的随手记。
    api(
        "POST",
        f"/messages/{open_notes[1]['id']}/resolve",
        a1,
        {"target": "new", "lead_id": str(uuid4())},
    )


def test_processing_writeback_rejected_after_removal(env):
    """第 9 项：AI 整理期间被移除，写回被拒绝，运行保持 running；租约过期后 a2 接管。"""
    world, api, _ = env
    a1, a2, a3 = world.a1, world.a2, world.a3
    fair = api.exhibition(a1)
    lead = api.lead(a3, fair["id"])
    message = api.message(a3, lead["conversation_id"], "a3 的记录")
    entered, release = threading.Event(), threading.Event()

    class Gate:
        model_id, prompt_version = "gate", "lead-extraction-v1"

        async def extract(self, source):
            entered.set()
            while not release.is_set():
                await asyncio.sleep(0.02)
            return ExtractionResult(LeadFieldsV1.model_validate(sample_fields()), "gate", {}, 1)

    async def run_as_a3():
        # 在独立线程的事件循环里运行，需要自己的连接池（asyncpg 连接绑定创建它的事件循环）。
        engine = create_async_engine(world.settings.database_url.get_secret_value())
        try:
            unit = SqlLeadUnitOfWork(async_sessionmaker(engine), UUID(a3["id"]))
            return await LeadService(unit, Gate()).process(UUID(message["id"]), uuid4())
        finally:
            await engine.dispose()

    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(asyncio.run, run_as_a3())
        assert entered.wait(5)
        with world.sql(a1) as conn:
            conn.execute("SELECT app.remove_member(%s)", [a3["id"]])
        release.set()
        with pytest.raises(Forbidden) as error:
            future.result(10)
    assert error.value.code == "TEAM_MEMBERSHIP_REVOKED"
    with as_admin(world.settings) as conn:
        run = conn.execute(
            "SELECT id, status FROM app.processing_runs WHERE message_id = %s", [message["id"]]
        ).fetchone()
        assert run["status"] == "running"
        conn.execute(
            "UPDATE app.processing_runs SET started_at = now() - interval '121 seconds' "
            "WHERE id = %s",
            [run["id"]],
        )
    taken = api.process(a2, message["id"])
    assert taken["status"] == "succeeded" and taken["created_by"] == a2["id"]
    draft = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    assert draft["confirmer_id"] == a3["id"] and draft["can_confirm"] is False


def test_invite_rules(env):
    """第 10、11 项：令牌校验、单一有效链接、多人使用、幂等、只限管理员、切换团队的限制。"""
    world, api, _ = env
    a1, a2, b1, c = world.a1, world.a2, world.b1, world.c
    _ = reload_actor(world.settings, c)  # c 还没有团队
    first = invite(world.settings, a1)
    second = invite(world.settings, a1)  # 生成新链接后旧链接立即失效
    with world.sql(a1) as conn:
        invites = conn.execute(
            "SELECT token_sha256, revoked_at FROM app.team_invites ORDER BY created_at"
        ).fetchall()
        columns = {
            r["column_name"]
            for r in conn.execute(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_schema = 'app' AND table_name = 'team_invites'"
            )
        }
    open_flags = [r["revoked_at"] is None for r in invites]
    assert open_flags[-1] and sum(open_flags) == 1  # 每个团队只有最新一条有效
    assert "token" not in columns and "token_sha256" in columns  # 只存哈希
    with world.sql(a2) as conn:
        assert conn.execute("SELECT count(*) AS n FROM app.team_invites").fetchone()["n"] == 0
    assert (
        sqlstate(sql_error(world, a2, "SELECT * FROM app.create_invite(%s)", [b"x" * 32]))
        == "EA401"
    )
    assert sqlstate(sql_error(world, a2, "SELECT app.revoke_invite()")) == "EA401"
    with as_admin(world.settings) as conn:
        conn.execute(
            "UPDATE app.team_invites SET expires_at = now() - interval '1 second' "
            "WHERE token_sha256 = %s",
            [first],
        )
    expired_token = first
    for token in (expired_token, b"\x00" * 32):
        assert (
            sqlstate(sql_error(world, c, "SELECT * FROM app.accept_invite_prepare(%s)", [token]))
            == "EA404"
        )
    # c（新用户，没有团队）接受；重复接受是幂等的；同一链接可被多人使用。
    state = accept(world.settings, c, second)
    assert (state["current_state"], state["target_row"]) == ("none", "none")
    assert accept(world.settings, c, second)["current_state"] == "same"
    extra = world.auth.create_user("extra")
    api("GET", "/me", extra)  # 先有一个空的个人团队，再接受同一链接
    reload_actor(world.settings, extra)
    personal = extra["team_id"]
    assert accept(world.settings, extra, second)["current_state"] == "sole_member"
    with as_admin(world.settings) as conn:
        assert (
            conn.execute(
                "SELECT count(*) AS n FROM app.teams WHERE id = %s", [personal]
            ).fetchone()["n"]
            == 0
        )
    assert extra["team_id"] == a1["team_id"]
    # b1 的团队有其他成员时不能切换；有客户数据（服务层判断）时也不能。
    with world.sql(a1) as conn:
        conn.execute("SELECT app.revoke_invite()")
    assert (
        sqlstate(sql_error(world, c, "SELECT * FROM app.accept_invite_prepare(%s)", [second]))
        == "EA404"
    )
    third = invite(world.settings, a1)
    b_member = world.auth.create_user("bm")
    api("GET", "/me", b_member)
    reload_actor(world.settings, b_member)
    accept(world.settings, b_member, invite(world.settings, b1))
    with world.sql(b1) as conn:
        prepared = conn.execute("SELECT * FROM app.accept_invite_prepare(%s)", [third]).fetchone()
    assert (prepared["current_state"], prepared["current_reason"]) == (
        "not_switchable",
        "HAS_OTHER_MEMBERS",
    )
    error = sql_error(world, b1, "SELECT app.accept_invite_commit(%s, true)", [third])
    assert sqlstate(error) == "EA409" and "HAS_OTHER_MEMBERS" in str(error)
    lonely = world.auth.create_user("lonely")
    api("GET", "/me", lonely)
    api.exhibition({**lonely, "headers": reload_and_headers(world, lonely)})
    error = sql_error(world, lonely, "SELECT app.accept_invite_commit(%s, false)", [third])
    assert sqlstate(error) == "EA409" and "HAS_CUSTOMER_DATA" in str(error)
    with as_admin(world.settings) as conn:
        assert (
            conn.execute(
                "SELECT count(*) AS n FROM app.team_members WHERE team_id = %s AND user_id = %s",
                [a1["team_id"], lonely["id"]],
            ).fetchone()["n"]
            == 0
        )


def reload_and_headers(world, user):
    reload_actor(world.settings, user)
    return user["headers"]


def test_member_management_permissions(env):
    """第 18 项（权限部分）：成员或其他团队管理员不能改角色/移除；不能移除自己；最后一个管理员。"""
    world, _, _ = env
    a1, a2, a3, b1 = world.a1, world.a2, world.a3, world.b1
    assert sqlstate(sql_error(world, a2, "SELECT app.remove_member(%s)", [a3["id"]])) == "EA401"
    assert (
        sqlstate(sql_error(world, a2, "SELECT app.set_member_role(%s, 'admin')", [a2["id"]]))
        == "EA401"
    )
    assert sqlstate(sql_error(world, b1, "SELECT app.remove_member(%s)", [a3["id"]])) == "EA404"
    assert (
        sqlstate(sql_error(world, b1, "SELECT app.set_member_role(%s, 'member')", [a1["id"]]))
        == "EA404"
    )
    error = sql_error(world, a1, "SELECT app.remove_member(%s)", [a1["id"]])
    assert sqlstate(error) == "EA409" and "CANNOT_REMOVE_SELF" in str(error)
    error = sql_error(world, a1, "SELECT app.set_member_role(%s, 'member')", [a1["id"]])
    assert sqlstate(error) == "EA409" and "LAST_ADMIN" in str(error)
    with world.sql(a1) as conn:
        conn.execute("SELECT app.set_member_role(%s, 'admin')", [a2["id"]])
    with world.sql(a2) as conn:
        conn.execute("SELECT app.set_member_role(%s, 'member')", [a1["id"]])
    error = sql_error(world, a2, "SELECT app.set_member_role(%s, 'member')", [a2["id"]])
    assert "LAST_ADMIN" in str(error)


@pytest.mark.parametrize("operation", ["remove_member(%s)", "set_member_role(%s, 'member')"])
@pytest.mark.parametrize("first_is_a1", [True, False])
def test_two_admins_act_on_each_other_without_deadlock(env, operation, first_is_a1):
    """第 18 项（并发）：两个管理员互相移除或降级，两种先后顺序；后到者在团队行锁上等待。"""
    world, _, _ = env
    a1, a2 = world.a1, world.a2
    with world.sql(a1) as conn:
        conn.execute("SELECT app.set_member_role(%s, 'admin')", [a2["id"]])
    first_user, second_user = (a1, a2) if first_is_a1 else (a2, a1)
    first = connect(world, first_user)
    first.execute(f"SELECT app.{operation}", [second_user["id"]])
    outcome = run_blocked(world, first, second_user, f"SELECT app.{operation}", [first_user["id"]])
    error = outcome["error"]
    assert sqlstate(error) in ("EA401", "EA409"), error
    assert any(code in str(error) for code in ("FORBIDDEN_NOT_ADMIN", "TEAM_CHANGED", "LAST_ADMIN"))
    with as_admin(world.settings) as conn:
        admins = conn.execute(
            "SELECT count(*) AS n FROM app.team_members WHERE team_id = %s AND role = 'admin' "
            "AND removed_at IS NULL",
            [a1["team_id"]],
        ).fetchone()["n"]
    assert admins == 1


def test_double_accept_is_idempotent_without_deadlock(env):
    world, _, _ = env
    c = world.c
    token = invite(world.settings, world.a1)
    first = connect(world, c)
    first.execute("SELECT * FROM app.accept_invite_prepare(%s)", [token])
    first.execute("SELECT app.accept_invite_commit(%s, true)", [token])
    outcome = run_blocked(world, first, c, "SELECT * FROM app.accept_invite_prepare(%s)", [token])
    assert "error" not in outcome and outcome["rows"][0]["current_state"] == "same"
    with as_admin(world.settings) as conn:
        assert (
            conn.execute(
                "SELECT count(*) AS n FROM app.team_members WHERE user_id = %s", [c["id"]]
            ).fetchone()["n"]
            == 1
        )


def test_upload_first_then_remove_waits_on_member_row(env):
    """第 18、19 项：上传事务持有成员行 FOR SHARE 并已插入业务行时，移除在成员行上等待。"""
    world, api, _ = env
    a1, a3 = world.a1, world.a3
    upload = connect(world, a3)
    assert upload.execute("SELECT status FROM app.load_actor()").fetchone()["status"] == "active"
    exhibition_id = uuid4()
    upload.execute(
        "INSERT INTO app.exhibitions(id,team_id,created_by,name,timezone,created_at,updated_at) "
        "VALUES (%s,%s,%s,'上传中','Europe/Paris',now(),now())",
        [exhibition_id, a3["team_id"], a3["id"]],
    )
    outcome = run_blocked(world, upload, a1, "SELECT app.remove_member(%s)", [a3["id"]])
    assert "error" not in outcome
    found = api("GET", f"/exhibitions/{exhibition_id}", a1)  # 上传先提交，算作有效记录
    assert found["created_by"] == a3["id"]


def test_remove_first_then_upload_is_rejected(env):
    """第 19 项：移除先持有锁时，上传的 load_actor 等待；移除提交后得到 removed。"""
    world, _, _ = env
    a1, a3 = world.a1, world.a3
    remover = connect(world, a1)
    remover.execute("SELECT app.remove_member(%s)", [a3["id"]])
    outcome = run_blocked(world, remover, a3, "SELECT status FROM app.load_actor()")
    assert outcome["rows"][0]["status"] == "removed"


def test_load_actor_then_team_change_is_the_deadlock_the_api_avoids(env):
    """复核修复 1 的反例：先 load_actor() 再改团队设置，同一用户两个连接会死锁（40P01）。

    这正是 PATCH /team 旧写法的加锁顺序；API 现在改用 begin_team_change，见下一个测试。
    """
    world, _, _ = env
    first, second = connect(world, world.a1), connect(world, world.a1)
    try:
        for conn in (first, second):
            conn.execute("SELECT * FROM app.load_actor()")
        outcome: dict = {}

        def save(conn, key):
            try:
                conn.execute("SELECT app.update_team_settings('并发', NULL, NULL, NULL)")
                conn.commit()
                outcome[key] = "ok"
            except psycopg.Error as error:
                outcome[key] = sqlstate(error)
                conn.rollback()

        threads = [threading.Thread(target=save, args=(c, k)) for c, k in ((first, 1), (second, 2))]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(15)
        assert sorted(outcome.values()) == ["40P01", "ok"], outcome
    finally:
        first.close()
        second.close()


def test_team_settings_saves_serialize_without_deadlock(env):
    """复核修复 1：团队设置走 begin_team_change（团队行 → 成员行），并发保存只排队不死锁。"""
    world, api, _ = env
    a1 = world.a1

    async def scenario():
        engine = create_async_engine(world.settings.database_url.get_secret_value())
        factory = async_sessionmaker(engine)
        try:
            async with factory() as first:
                await first.begin()
                actor = await begin_team_change(first, UUID(a1["id"]))
                await SqlIdentityRepository(first).update_team_settings({"name": "第一次"})
                assert actor.is_admin

                async def second_save():
                    async with factory() as second, second.begin():
                        pid = (await second.execute(text("SELECT pg_backend_pid()"))).scalar_one()
                        started.set_result(pid)
                        await begin_team_change(second, UUID(a1["id"]))
                        await SqlIdentityRepository(second).update_team_settings({"name": "第二次"})

                started = asyncio.get_running_loop().create_future()
                task = asyncio.create_task(second_save())
                pid = await started
                await asyncio.to_thread(wait_until_blocked, world, pid)
                await first.commit()
                await asyncio.wait_for(task, 10)
        finally:
            await engine.dispose()

    asyncio.run(scenario())
    assert api("GET", "/team", a1)["name"] == "第二次"
    # 通过 API 并发保存（同一管理员，两个入口）：全部成功，不出现 500 或 RETRY。
    for round_no in range(4):
        calls = [
            ("/team", {"company_name": f"A{round_no}"}),
            ("/profile", {"product_glossary": f"G{round_no}"}),
        ]
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda call: api("PATCH", call[0], a1, call[1]), calls))
        assert len(results) == 2
