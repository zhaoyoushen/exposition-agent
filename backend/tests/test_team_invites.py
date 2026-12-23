"""EA-03 链接邀请与成员管理：HTTP 接口 + 数据库函数（ADR 0014 第 7、8 节，增补 B，第 39–41 项）。

覆盖：
- 邀请链接：只限管理员、7 天有效、可多人使用、每团队一条（新链接让旧链接失效）、可作废；
- 接受邀请：身份检查在第一行（没有身份时真假令牌结果相同）、加锁后复核令牌、团队名只给
  已登录且持有有效链接的人、切换团队的两种 409 和 PO 文案、重复接受幂等（含并发）；
- 成员列表：每人录入的客户数（增补 B.5）和服务端给出的可做操作；
- 角色：可有多位管理员，最后一位管理员不能降级；
- 移除：随手记在同一事务里转给执行移除的管理员、不锁被移除者的随手记会话、
  被移除者之后的上传被 epoch 拒绝、两个管理员并发互相移除得到 TEAM_CHANGED；
- 跨团队：其他团队的管理员对本团队成员和邀请的操作一律 404 或看不到。

所有请求走真实 Auth 账号和真实 ``app_runtime`` 连接；并发测试用 pg_stat_activity 断言
后到的一方确实在锁上等待，再提交先到的一方（与 test_team_membership 相同的做法）。
"""

import os
import threading
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from local_stack import connect_local
from psycopg.rows import dict_row
from team_support import Api, World, as_admin, reload_actor, runtime_url, sqlstate
from test_team_membership import Model, connect, wait_until_blocked
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.identity.application.service import token_digest

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")

# PO 2026-12-22 审定的文案（PR #16）：以“还不能加入 X。”开头，X 取 error.details.team_name。
HAS_CUSTOMER_DATA_TEXT = (
    "还不能加入“Nordwind 外贸”。你现在的团队里还有客户资料或记录。一个账号只能在一个团队里。"
    "要加入新团队：先在原团队导出 Excel 留底，"
    "再删除这些客户和记录。只导出不会让你通过。"
)
HAS_OTHER_MEMBERS_TEXT = (
    "还不能加入“Nordwind 外贸”。你所在的团队还有其他成员，需要原团队管理员先把你移除。"
)


@pytest.fixture
def env(local_users):  # noqa: F811
    settings, _ = local_users
    world = World(settings)
    app = create_app(settings)
    app.state.extractor = Model()
    try:
        with TestClient(app) as client:
            yield world, Api(client), client
    finally:
        world.auth.cleanup()


def new_user(world, api, label):
    """刚注册的用户：第一次 /me 自动得到空的个人团队（Q6）。"""
    user = world.auth.create_user(label)
    api("GET", "/me", user)
    reload_actor(world.settings, user)
    return user


def accept(api, user, token, status=200):
    return api("POST", "/invites/accept", user, {"token": token}, status)


def sql_error(world, user_id, statement, params=()):
    with pytest.raises(psycopg.Error) as error:
        with connect_local(runtime_url(world.settings), row_factory=dict_row) as conn:
            with conn.transaction():
                if user_id is not None:
                    conn.execute("SELECT set_config('app.user_id', %s, true)", [str(user_id)])
                conn.execute(statement, params)
    return error.value


def wait_for_blocked_query(world, fragment: str, timeout: float = 5.0) -> None:
    """API 请求跑在 TestClient 的线程里，拿不到它的 pid；按语句片段找在锁上等待的后端。"""
    with connect_local(runtime_url(world.settings), autocommit=True) as probe:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            row = probe.execute(
                "SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock' "
                "AND query LIKE %s AND pid <> pg_backend_pid()",
                [f"%{fragment}%"],
            ).fetchone()
            if row:
                return
            time.sleep(0.05)
    raise AssertionError(f"no backend waited on a lock running {fragment!r}")


def in_thread(call):
    outcome: dict = {}

    def target():
        try:
            outcome["result"] = call()
        except BaseException as error:  # noqa: BLE001 - 把线程里的断言失败带回主线程
            outcome["error"] = error

    thread = threading.Thread(target=target)
    thread.start()
    return thread, outcome


def finish(thread, outcome):
    thread.join(15)
    assert not thread.is_alive()
    if "error" in outcome:
        raise outcome["error"]
    return outcome["result"]


def test_invite_link_lifecycle_is_admin_only(env):
    """Q8：生成（7 天、令牌只出现一次、库里只有哈希）、查看有效期、新链接让旧链接失效、作废。"""
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    assert api("GET", "/team/invite", a1)["active"] is True  # World 拉 a2、a3 时生成过一条
    api("DELETE", "/team/invite", a1, status=204)
    assert api("GET", "/team/invite", a1) == {"active": False, "expires_at": None}
    before = datetime.now(UTC)
    first = api("POST", "/team/invite", a1, status=201)
    expires = datetime.fromisoformat(first["expires_at"])
    margin = timedelta(minutes=1)
    assert timedelta(days=7) - margin < expires - before < timedelta(days=7) + margin
    assert len(first["token"]) >= 40 and set(first) == {"token", "expires_at"}
    status = api("GET", "/team/invite", a1)
    assert status["active"] is True and "token" not in status
    with as_admin(world.settings) as conn:
        stored = conn.execute(
            "SELECT token_sha256 FROM app.team_invites WHERE team_id = %s AND revoked_at IS NULL",
            [a1["team_id"]],
        ).fetchall()
    assert [bytes(r["token_sha256"]) for r in stored] == [token_digest(first["token"])]
    # 成员不能生成、查看、作废链接（403），数据库策略下也读不到邀请表。
    for method in ("GET", "POST", "DELETE"):
        error = api(method, "/team/invite", a2, status=403)
        assert error["error"]["code"] == "FORBIDDEN_NOT_ADMIN"
    # 新链接让旧链接立即失效；每团队只有一条有效链接。
    second = api("POST", "/team/invite", a1, status=201)
    c = new_user(world, api, "c1")
    gone = accept(api, c, first["token"], 404)
    assert gone["error"]["code"] == "INVITE_INVALID" and "details" not in gone["error"]
    with as_admin(world.settings) as conn:
        open_rows = conn.execute(
            "SELECT count(*) AS n FROM app.team_invites WHERE team_id = %s AND revoked_at IS NULL",
            [a1["team_id"]],
        ).fetchone()["n"]
    assert open_rows == 1
    # 作废后链接不能再用；再作废一次也成功（幂等）。
    api("DELETE", "/team/invite", a1, status=204)
    api("DELETE", "/team/invite", a1, status=204)
    assert api("GET", "/team/invite", a1)["active"] is False
    assert accept(api, c, second["token"], 404)["error"]["code"] == "INVITE_INVALID"
    # 过期的链接也返回同样的 404，不区分原因。
    third = api("POST", "/team/invite", a1, status=201)
    with as_admin(world.settings) as conn:
        conn.execute(
            "UPDATE app.team_invites SET expires_at = now() - interval '1 second' "
            "WHERE token_sha256 = %s",
            [token_digest(third["token"])],
        )
    assert api("GET", "/team/invite", a1)["active"] is False
    expired = accept(api, c, third["token"], 404)
    assert expired["error"] == gone["error"]
    assert accept(api, c, "x" * 43, 404)["error"] == gone["error"]
    # 长度不对的令牌（过短、过长、空串）也是同样的 404，不是 422（QA EA-QA-09）。
    for malformed in ("abc", "", "y" * 300):
        assert accept(api, c, malformed, 404)["error"] == gone["error"]


def test_accept_joins_multi_use_and_is_idempotent(env):
    """同一链接多人使用；空个人团队被删除；重复接受幂等；成功响应只有团队名和状态。"""
    world, api, _ = env
    a1 = world.a1
    api("PATCH", "/team", a1, {"name": "Nordwind 外贸"})
    token = api("POST", "/team/invite", a1, status=201)["token"]
    joined = []
    for label in ("j1", "j2"):
        user = new_user(world, api, label)
        personal = user["team_id"]
        result = accept(api, user, token)
        assert result == {"team_name": "Nordwind 外贸", "status": "joined"}
        me = api("GET", "/me", user)
        assert me["team"]["id"] == a1["team_id"] and me["role"] == "member"
        with as_admin(world.settings) as conn:
            assert (
                conn.execute(
                    "SELECT count(*) AS n FROM app.teams WHERE id = %s", [personal]
                ).fetchone()["n"]
                == 0
            )
        joined.append(user)
    again = accept(api, joined[0], token)
    assert again == {"team_name": "Nordwind 外贸", "status": "already_member"}
    # 从未调用过 /me 的新用户（没有任何团队）也能直接接受。
    fresh = world.auth.create_user("fresh")
    assert accept(api, fresh, token)["status"] == "joined"
    names = {m["display_name"] for m in api("GET", "/team/members", a1)["items"]}
    assert len(names) == 6  # a1、a2、a3、j1、j2、fresh


def test_switch_team_rejections_carry_team_name_and_agreed_wording(env):
    """第 8 节：当前团队有客户数据或有其他成员时不能切换；409 带目标团队名，A 的成员行不变。"""
    world, api, _ = env
    a1, b1 = world.a1, world.b1
    api("PATCH", "/team", a1, {"name": "Nordwind 外贸"})
    token = api("POST", "/team/invite", a1, status=201)["token"]
    # b1 的团队有客户数据（只有 b1 一人）。
    fair = api.exhibition(b1)
    api.lead(b1, fair["id"])
    blocked = accept(api, b1, token, 409)["error"]
    assert blocked["code"] == "HAS_CUSTOMER_DATA"
    assert blocked["message"] == HAS_CUSTOMER_DATA_TEXT
    assert blocked["details"] == {"team_name": "Nordwind 外贸"}
    # 只有随手记、没有客户，也算业务数据。
    lonely = new_user(world, api, "notes-only")
    lonely_fair = api.exhibition(lonely)
    notes = api("GET", f"/exhibitions/{lonely_fair['id']}/conversation", lonely)
    api.message(lonely, notes["id"], "只记了一条")
    assert accept(api, lonely, token, 409)["error"]["code"] == "HAS_CUSTOMER_DATA"
    # 只建过展会（没有客户和记录）可以切换：空展会随旧团队一起删除。
    empty = new_user(world, api, "empty-fair")
    api.exhibition(empty)
    assert accept(api, empty, token)["status"] == "joined"
    # b1 的团队有其他成员：HAS_OTHER_MEMBERS（即使他是管理员）。
    b_token = api("POST", "/team/invite", b1, status=201)["token"]
    b_member = new_user(world, api, "bm")
    accept(api, b_member, b_token)
    other = accept(api, b_member, token, 409)["error"]
    assert other["code"] == "HAS_OTHER_MEMBERS"
    assert other["message"] == HAS_OTHER_MEMBERS_TEXT
    assert other["details"] == {"team_name": "Nordwind 外贸"}
    assert set(other) == {"code", "message", "retryable", "details"}
    with as_admin(world.settings) as conn:
        rows = conn.execute(
            "SELECT user_id FROM app.team_members WHERE team_id = %s AND user_id = ANY(%s)",
            [a1["team_id"], [b1["id"], b_member["id"], lonely["id"]]],
        ).fetchall()
    assert rows == []


def test_accept_checks_identity_first_and_returns_only_the_name(env):
    """测试第 39、40 项：没有身份时真假令牌结果相同；有身份时只有有效令牌能看到团队名。"""
    world, api, client = env
    a1 = world.a1
    token = api("POST", "/team/invite", a1, status=201)["token"]
    valid, bogus = token_digest(token), token_digest("not-a-real-token-" + uuid4().hex)
    results = []
    for digest in (valid, bogus):
        for statement in (
            "SELECT * FROM app.accept_invite_prepare(%s)",
            "SELECT app.accept_invite_commit(%s, true)",
        ):
            error = sql_error(world, None, statement, [digest])
            results.append((sqlstate(error), error.diag.message_primary))
    assert {r for r in results} == {("EA403", "TEAM_REQUIRED")}
    # HTTP：未登录时一律 401，响应里没有团队名。
    for value in (token, "x" * 43):
        response = client.post("/api/v1/invites/accept", json={"token": value})
        assert response.status_code == 401 and "团队" not in response.text
    # 有身份：无效令牌 404 且 prepare 不返回任何行；有效令牌返回团队名，没有团队 ID 等其他列外泄。
    c = new_user(world, api, "c")
    error = sql_error(world, c["id"], "SELECT * FROM app.accept_invite_prepare(%s)", [bogus])
    assert sqlstate(error) == "EA404"
    with connect_local(runtime_url(world.settings), row_factory=dict_row) as conn:
        conn.execute("SELECT set_config('app.user_id', %s, false)", [c["id"]])
        row = conn.execute("SELECT * FROM app.accept_invite_prepare(%s)", [valid]).fetchone()
        conn.rollback()
    assert row["team_name"] == api("GET", "/team", a1)["name"]
    assert (row["current_state"], row["target_row"]) == ("sole_member", "none")
    joined = accept(api, c, token)
    assert set(joined) == {"team_name", "status"}


@pytest.mark.parametrize("change", ["revoke", "new_link"])
def test_token_is_rechecked_after_the_team_lock(env, change):
    """测试第 41 项：等团队锁期间链接被作废或换新，prepare 得到 404，不返回团队名。"""
    world, api, _ = env
    a1 = world.a1
    token = api("POST", "/team/invite", a1, status=201)["token"]
    c = new_user(world, api, "c")
    holder = connect(world, a1)
    if change == "revoke":
        holder.execute("SELECT app.revoke_invite()")
    else:
        holder.execute("SELECT * FROM app.create_invite(%s)", [token_digest(uuid4().hex)])
    waiter = connect(world, c)
    outcome: dict = {}

    def target():
        try:
            outcome["rows"] = waiter.execute(
                "SELECT * FROM app.accept_invite_prepare(%s)", [token_digest(token)]
            ).fetchall()
        except psycopg.Error as error:
            outcome["error"] = error
        finally:
            waiter.rollback()

    thread = threading.Thread(target=target)
    thread.start()
    try:
        wait_until_blocked(world, waiter.info.backend_pid)
        holder.commit()
        thread.join(10)
        assert not thread.is_alive()
    finally:
        holder.close()
        waiter.close()
    assert "rows" not in outcome
    assert sqlstate(outcome["error"]) == "EA404" and "INVITE_INVALID" in str(outcome["error"])


def test_double_accept_through_api_is_idempotent(env):
    """测试第 18 项：同一用户两个并发接受；后到者在锁上等待，然后幂等成功，没有死锁。"""
    world, api, _ = env
    token = api("POST", "/team/invite", world.a1, status=201)["token"]
    c = new_user(world, api, "c")
    first = connect(world, c)
    first.execute("SELECT * FROM app.accept_invite_prepare(%s)", [token_digest(token)])
    first.execute("SELECT app.accept_invite_commit(%s, true)", [token_digest(token)])
    thread, outcome = in_thread(lambda: accept(api, c, token))
    try:
        wait_for_blocked_query(world, "accept_invite_prepare")
        first.commit()
    finally:
        first.close()
    assert finish(thread, outcome)["status"] == "already_member"
    with as_admin(world.settings) as conn:
        rows = conn.execute(
            "SELECT team_id FROM app.team_members WHERE user_id = %s", [c["id"]]
        ).fetchall()
    assert [str(r["team_id"]) for r in rows] == [world.a1["team_id"]]


def test_member_list_counts_and_capabilities(env):
    """增补 B.5：成员列表带每人录入的客户数；能做的操作由服务端给出。"""
    world, api, _ = env
    a1, a2, a3 = world.a1, world.a2, world.a3
    fair = api.exhibition(a1)
    for _ in range(2):
        api.lead(a3, fair["id"])
    api.lead(a2, fair["id"])
    listed = api("GET", "/team/members", a1)
    by_id = {m["user_id"]: m for m in listed["items"]}
    assert [m["user_id"] for m in listed["items"]] == [a1["id"], a2["id"], a3["id"]]
    assert {k: v["customer_count"] for k, v in by_id.items()} == {
        a1["id"]: 0,
        a2["id"]: 1,
        a3["id"]: 2,
    }
    assert listed["can_manage"] is True and listed["admin_count"] == 1
    me = by_id[a1["id"]]
    assert me["is_me"] and not me["can_remove"] and not me["can_demote"]  # 唯一管理员
    assert by_id[a3["id"]]["can_remove"] and by_id[a3["id"]]["can_promote"]
    member_view = api("GET", "/team/members", a2)
    assert member_view["can_manage"] is False
    assert not any(
        m["can_remove"] or m["can_promote"] or m["can_demote"] for m in member_view["items"]
    )
    assert {m["customer_count"] for m in member_view["items"]} == {0, 1, 2}


def test_roles_multiple_admins_and_last_admin(env):
    """Q9：可以有多位管理员；最后一位管理员不能降级；成员不能改角色。"""
    world, api, _ = env
    a1, a2, a3 = world.a1, world.a2, world.a3
    error = api("PATCH", f"/team/members/{a2['id']}", a3, {"role": "admin"}, 403)["error"]
    assert error["code"] == "FORBIDDEN_NOT_ADMIN"
    last = api("PATCH", f"/team/members/{a1['id']}", a1, {"role": "member"}, 409)["error"]
    assert last["code"] == "LAST_ADMIN"
    promoted = api("PATCH", f"/team/members/{a2['id']}", a1, {"role": "admin"})
    assert promoted["admin_count"] == 2
    assert all(m["can_demote"] for m in promoted["items"] if m["role"] == "admin")
    # 管理员给自己降级：响应按新角色计算，不再显示管理操作（架构复核第 1 项）。
    api("PATCH", f"/team/members/{a3['id']}", a1, {"role": "admin"})
    demoted = api("PATCH", f"/team/members/{a3['id']}", a3, {"role": "member"})
    assert demoted["can_manage"] is False and demoted["admin_count"] == 2
    assert not any(m["can_promote"] or m["can_demote"] or m["can_remove"] for m in demoted["items"])
    # 第二位管理员可以把第一位降级，然后自己成为最后一位管理员。
    api("PATCH", f"/team/members/{a1['id']}", a2, {"role": "member"})
    assert api("GET", "/me", a1)["role"] == "member"
    assert api("PATCH", f"/team/members/{a2['id']}", a2, {"role": "member"}, 409)["error"][
        "code"
    ] == ("LAST_ADMIN")
    api("PATCH", f"/team/members/{a1['id']}", a2, {"role": "owner"}, 422)
    api("PATCH", f"/team/members/{uuid4()}", a2, {"role": "admin"}, 404)


def test_remove_member_transfers_notes_and_blocks_later_uploads(env):
    """规则 4、Q3：移除后历史留在团队；未分配随手记转给管理员；之后的上传被 epoch 拒绝。"""
    world, api, _ = env
    a1, a2, a3 = world.a1, world.a2, world.a3
    fair = api.exhibition(a1)
    lead = api.lead(a3, fair["id"])
    api.message(a3, lead["conversation_id"], "a3 的客户记录")
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", a3)
    open_notes = [api.message(a3, notes["id"], f"a3 未分配 {n}") for n in range(2)]
    assigned = api.message(a3, notes["id"], "a3 已分配")
    api(
        "POST",
        f"/messages/{assigned['id']}/resolve",
        a3,
        {"target": "new", "lead_id": str(uuid4())},
    )
    # 管理员在这个展会已有随手记：转来的接在后面，序号连续。
    mine = api("GET", f"/exhibitions/{fair['id']}/conversation", a1)
    api.message(a1, mine["id"], "a1 自己的")
    old_headers = dict(a3["headers"])
    assert api("DELETE", f"/team/members/{a3['id']}", a2, status=403)["error"]["code"] == (
        "FORBIDDEN_NOT_ADMIN"
    )
    assert api("DELETE", f"/team/members/{a1['id']}", a1, status=409)["error"]["code"] == (
        "CANNOT_REMOVE_SELF"
    )
    removed = api("DELETE", f"/team/members/{a3['id']}", a1)
    assert removed == {"removed_user_id": a3["id"], "transferred_notes": 2}
    after = api("GET", f"/exhibitions/{fair['id']}/conversation", a1)["messages"]
    assert [m["content"] for m in after] == ["a1 自己的", "a3 未分配 0", "a3 未分配 1"]
    assert [m["sequence"] for m in after] == [1, 2, 3]
    assert {m["id"] for m in after[1:]} == {m["id"] for m in open_notes}
    assert all(m["created_by"] == a3["id"] for m in after[1:])
    # 随手记没有整理运行：只能先分配给客户再整理（processing_runs 只能指向客户记录）。
    blocked = api(
        "POST", f"/messages/{after[1]['id']}/process", a1, {"attempt_id": str(uuid4())}, 409
    )
    assert blocked["error"]["code"] == "CONFLICT"
    # 历史客户和录入人留在团队里；成员列表不再有 a3。
    assert api("GET", f"/leads/{lead['id']}", a2)["created_by"] == a3["id"]
    assert a3["id"] not in {m["user_id"] for m in api("GET", "/team/members", a1)["items"]}
    # 被移除者：业务请求 403；/me 得到新的个人团队；手机上暂存的（旧 epoch）内容上传返回 409。
    revoked = api("POST", "/exhibitions", a3, {"name": "x"}, 403)
    assert revoked["error"]["code"] == "TEAM_MEMBERSHIP_REVOKED"
    api("GET", "/me", a3)
    stale = api("POST", "/exhibitions", {**a3, "headers": old_headers}, {"name": "旧"}, 409)
    assert stale["error"]["code"] == "MEMBERSHIP_EPOCH_MISMATCH"
    stale_message = api(
        "POST",
        f"/conversations/{lead['conversation_id']}/messages",
        {**a3, "headers": old_headers},
        {"client_message_id": str(uuid4()), "content": "离线时记的"},
        409,
    )
    assert stale_message["error"]["code"] == "MEMBERSHIP_EPOCH_MISMATCH"
    # 被移除者重新被邀请回来：旧 epoch 仍然被拒绝，历史仍是他的名字。
    token = api("POST", "/team/invite", a1, status=201)["token"]
    assert accept(api, a3, token)["status"] == "joined"
    api("POST", "/exhibitions", {**a3, "headers": old_headers}, {"name": "旧"}, 409)
    with as_admin(world.settings) as conn:
        count = conn.execute(
            "SELECT removal_count FROM app.team_members WHERE team_id = %s AND user_id = %s",
            [a1["team_id"], a3["id"]],
        ).fetchone()["removal_count"]
    assert count == 1


def test_remove_does_not_lock_the_removed_members_notes_conversation(env):
    """架构复核：移除不锁被移除者的随手记会话。另一个连接持有该会话行锁时，移除照常完成。"""
    world, api, _ = env
    a1, a3 = world.a1, world.a3
    fair = api.exhibition(a1)
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", a3)
    api.message(a3, notes["id"], "a3 未分配")
    holder = connect_local(
        world.settings.migration_database_url.get_secret_value().replace(
            "postgresql+psycopg://", "postgresql://", 1
        )
    )
    try:
        holder.execute("SELECT id FROM app.conversations WHERE id = %s FOR UPDATE", [notes["id"]])
        thread, outcome = in_thread(lambda: api("DELETE", f"/team/members/{a3['id']}", a1))
        thread.join(10)
        assert not thread.is_alive(), "removal waited on the removed member's notes conversation"
        assert finish(thread, outcome)["transferred_notes"] == 1
    finally:
        holder.rollback()
        holder.close()


def test_two_admins_removing_each_other_get_team_changed(env):
    """测试第 18 项（API）：a1 的移除先持有团队行锁；a2 经 API 移除 a1 时在团队行上等待，
    a1 提交后 a2 已不是成员，得到可重试的 409 TEAM_CHANGED，不是死锁也不是 500。"""
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    api("PATCH", f"/team/members/{a2['id']}", a1, {"role": "admin"})
    first = connect(world, a1)
    first.execute("SELECT * FROM app.load_actor_for_team_change(NULL)")
    first.execute("SELECT app.remove_member(%s)", [a2["id"]])
    thread, outcome = in_thread(lambda: api("DELETE", f"/team/members/{a1['id']}", a2, status=409))
    try:
        wait_for_blocked_query(world, "load_actor_for_team_change")
        first.commit()
    finally:
        first.close()
    error = finish(thread, outcome)["error"]
    assert error["code"] == "TEAM_CHANGED" and error["retryable"] is True
    members = {m["user_id"]: m["role"] for m in api("GET", "/team/members", a1)["items"]}
    assert members == {a1["id"]: "admin", world.a3["id"]: "member"}


def test_member_management_is_isolated_between_teams(env):
    """第 12 节第 2 项：其他团队的管理员对本团队成员和邀请的操作一律 404 或看不到。"""
    world, api, _ = env
    a1, a2, b1 = world.a1, world.a2, world.b1
    a_token = api("POST", "/team/invite", a1, status=201)["token"]
    assert {m["user_id"] for m in api("GET", "/team/members", b1)["items"]} == {b1["id"]}
    api("PATCH", f"/team/members/{a2['id']}", b1, {"role": "admin"}, 404)
    api("DELETE", f"/team/members/{a2['id']}", b1, status=404)
    # b1 生成、作废自己的链接，不影响 A 的链接。
    api("POST", "/team/invite", b1, status=201)
    api("DELETE", "/team/invite", b1, status=204)
    assert api("GET", "/team/invite", a1)["active"] is True
    with connect_local(runtime_url(world.settings), row_factory=dict_row) as conn:
        conn.execute("SELECT set_config('app.user_id', %s, false)", [b1["id"]])
        seen = conn.execute("SELECT team_id FROM app.team_invites").fetchall()
        members = conn.execute("SELECT user_id FROM app.team_members").fetchall()
    assert {str(r["team_id"]) for r in seen} <= {b1["team_id"]}
    assert {str(r["user_id"]) for r in members} == {b1["id"]}
    # A 的成员数据对 b1 不可见；A 的成员列表也没有 b1。
    assert b1["id"] not in {m["user_id"] for m in api("GET", "/team/members", a1)["items"]}
    assert api("GET", "/team/members", a2)["items"][0]["user_id"] == a1["id"]
    assert accept(api, world.a2, a_token)["status"] == "already_member"
