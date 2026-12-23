"""EA-03b 接受邀请前的核对：POST /invites/preview（ADR 0014 第 8 节“接受前的核对”）。

架构师验收 1–6 和第 30 条：
1. none、sole_member、same、两种被拒五种情况，预览前后 team_members、teams、membership_epoch
   完全不变，个人团队还在；
2. 五种情况预览的结论与随后真正接受的结果一致；
3. deletes_current_team：个人团队且无数据为 true，没有有效团队的调用者为 false；
4. 未登录 401 不带团队名，无效令牌 404 不带团队名，200 的字段集合恰好三个；
5. 预览在锁上等待期间链接被作废，预览得到 404；
6. 预览返回后（事务已结束、锁已释放）目标团队管理员能立即生成新链接、移除成员；
30. 从未读过 /me 的新用户：预览 false，接受前没有任何成员行，接受后恰好一行，没有被建又删的团队。

第 7 条（无新迁移）由 test_migrations_frozen 等现有测试和 CI 的迁移冻结检查覆盖。
所有请求走真实 Auth 账号、真实 app_runtime 连接（与 test_team_invites 相同的夹具）。
"""

import os

import pytest
from team_support import as_admin
from test_team_invites import (
    accept,
    env,  # noqa: F401 - 夹具
    finish,
    in_thread,
    new_user,
    wait_for_blocked_query,
)
from test_team_membership import connect
from test_workspace_integration import local_users  # noqa: F401

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")

TEAM = "Nordwind 外贸"


def preview(api, user, token, status=200):
    return api("POST", "/invites/preview", user, {"token": token}, status)


def snapshot(world, *users) -> dict:
    """团队成员表（含已移除行和 epoch）和团队表里与这些用户有关的全部行。"""
    ids = [u["id"] for u in users]
    with as_admin(world.settings) as conn:
        members = conn.execute(
            "SELECT team_id, user_id, role, removed_at, membership_epoch, joined_at "
            "FROM app.team_members WHERE user_id = ANY(%s) ORDER BY team_id, user_id",
            [ids],
        ).fetchall()
        team_ids = sorted({m["team_id"] for m in members})
        teams = conn.execute(
            "SELECT * FROM app.teams WHERE id = ANY(%s) ORDER BY id", [team_ids]
        ).fetchall()
    return {"members": members, "teams": teams}


def five_cases(world, api):
    """返回 [(名字, 用户, 预期预览结果或错误码)]，覆盖 none、sole_member、same 和两种被拒。"""
    a1, b1 = world.a1, world.b1
    api("PATCH", "/team", a1, {"name": TEAM})
    token = api("POST", "/team/invite", a1, status=201)["token"]
    fresh = world.auth.create_user("none")  # 从没读过 /me：没有任何团队
    sole = new_user(world, api, "sole")  # 空的个人团队
    same = world.a2  # 已经是 A 的成员
    # b1 的团队有客户 → HAS_CUSTOMER_DATA
    api.lead(b1, api.exhibition(b1)["id"])
    # 另一个团队有两个成员 → HAS_OTHER_MEMBERS
    owner = new_user(world, api, "owner")
    other_token = api("POST", "/team/invite", owner, status=201)["token"]
    crowded = new_user(world, api, "crowded")
    accept(api, crowded, other_token)
    cases = [
        ("none", fresh, {"status": "can_join", "deletes_current_team": False}),
        ("sole_member", sole, {"status": "can_join", "deletes_current_team": True}),
        ("same", same, {"status": "already_member", "deletes_current_team": False}),
        ("has_customer_data", b1, "HAS_CUSTOMER_DATA"),
        ("has_other_members", crowded, "HAS_OTHER_MEMBERS"),
    ]
    return token, cases


def test_preview_changes_nothing_and_matches_accept(env):  # noqa: F811
    """验收 1、2、3：五种情况预览前后数据不变；预览结论和随后接受的结果一致。"""
    world, api, _ = env
    token, cases = five_cases(world, api)
    for name, user, expected in cases:
        before = snapshot(world, user, world.a1)
        if isinstance(expected, str):
            error = preview(api, user, token, 409)["error"]
            assert error["code"] == expected, name
            assert error["details"] == {"team_name": TEAM}, name
        else:
            assert preview(api, user, token) == {"team_name": TEAM, **expected}, name
        # 连续预览两次结论相同，数据仍然不变。
        if not isinstance(expected, str):
            assert preview(api, user, token)["status"] == expected["status"], name
        assert snapshot(world, user, world.a1) == before, name
        # 随后真正接受：结果和预览一致。
        if isinstance(expected, str):
            assert accept(api, user, token, 409)["error"]["code"] == expected, name
        else:
            result = accept(api, user, token)
            joined = "already_member" if expected["status"] == "already_member" else "joined"
            assert result == {"team_name": TEAM, "status": joined}, name
            if expected["deletes_current_team"]:
                with as_admin(world.settings) as conn:
                    old = [t["id"] for t in before["teams"] if str(t["id"]) != world.a1["team_id"]]
                    left = conn.execute(
                        "SELECT count(*) AS n FROM app.teams WHERE id = ANY(%s)", [old]
                    ).fetchone()["n"]
                assert left == 0, name  # 预览说会删，接受后个人团队确实没了


def test_preview_auth_errors_and_exact_fields(env):  # noqa: F811
    """验收 4：未登录 401、无效令牌 404 都不带团队名；200 恰好三个字段。"""
    world, api, client = env
    a1 = world.a1
    api("PATCH", "/team", a1, {"name": TEAM})
    token = api("POST", "/team/invite", a1, status=201)["token"]
    for value in (token, "x" * 43):
        response = client.post("/api/v1/invites/preview", json={"token": value})
        assert response.status_code == 401
        assert TEAM not in response.text and "team_name" not in response.text
    c = new_user(world, api, "c")
    for bogus in ("x" * 43, "abc", ""):
        error = preview(api, c, bogus, 404)["error"]
        assert error["code"] == "INVITE_INVALID" and "details" not in error
        assert TEAM not in error["message"]
    body = preview(api, c, token)
    assert set(body) == {"team_name", "status", "deletes_current_team"}
    # 令牌只走请求体：多余字段（例如想加的“已确认”参数）被拒绝，不改变语义。
    api("POST", "/invites/preview", c, {"token": token, "confirmed": True}, 422)


def test_preview_sees_revoke_that_happened_while_waiting(env):  # noqa: F811
    """验收 5：预览在团队锁上等待期间链接被作废，结论是 404（加锁后复核令牌）。"""
    world, api, _ = env
    a1 = world.a1
    token = api("POST", "/team/invite", a1, status=201)["token"]
    c = new_user(world, api, "c")
    holder = connect(world, a1)
    holder.execute("SELECT app.revoke_invite()")
    thread, outcome = in_thread(lambda: preview(api, c, token, 404))
    try:
        wait_for_blocked_query(world, "accept_invite_prepare")
        holder.commit()
    finally:
        holder.close()
    assert finish(thread, outcome)["error"]["code"] == "INVITE_INVALID"


def test_preview_releases_locks_when_it_returns(env):  # noqa: F811
    """验收 6：预览返回后锁已释放，目标团队管理员马上能生成新链接、移除成员。"""
    world, api, _ = env
    a1, a3 = world.a1, world.a3
    token = api("POST", "/team/invite", a1, status=201)["token"]
    c = new_user(world, api, "c")
    assert preview(api, c, token)["status"] == "can_join"
    assert preview(api, a3, token)["status"] == "already_member"
    # 用带 lock_timeout 的连接执行管理员操作：如果预览的锁没释放，这里会超时失败而不是挂住。
    with connect(world, a1) as conn:
        conn.execute("SET LOCAL lock_timeout = '2s'")
        conn.execute("SELECT * FROM app.create_invite(sha256('fresh'::bytea))")
        conn.rollback()
    newer = api("POST", "/team/invite", a1, status=201)["token"]
    api("DELETE", f"/team/members/{a3['id']}", a1)
    # 新链接让旧链接失效；被移除的人用新链接核对：可以重新加入（没有当前团队，不删除任何团队）。
    assert preview(api, a3, token, 404)["error"]["code"] == "INVITE_INVALID"
    assert preview(api, a3, newer) == {
        "team_name": api("GET", "/team", a1)["name"],
        "status": "can_join",
        "deletes_current_team": False,
    }


def test_new_user_without_me_gets_two_sentence_version(env):  # noqa: F811
    """第 30 条：没读过 /me 的新用户，预览 deletes_current_team=false；接受前没有成员行，
    接受后恰好一行，过程中没有被建又删的个人团队。"""
    world, api, _ = env
    a1 = world.a1
    token = api("POST", "/team/invite", a1, status=201)["token"]
    fresh = world.auth.create_user("fresh")
    with as_admin(world.settings) as conn:
        teams_before = conn.execute("SELECT count(*) AS n FROM app.teams").fetchone()["n"]
    assert preview(api, fresh, token)["deletes_current_team"] is False
    assert snapshot(world, fresh)["members"] == []
    assert accept(api, fresh, token)["status"] == "joined"
    members = snapshot(world, fresh)["members"]
    assert [str(m["team_id"]) for m in members] == [a1["team_id"]]
    with as_admin(world.settings) as conn:
        teams_after = conn.execute("SELECT count(*) AS n FROM app.teams").fetchone()["n"]
    assert teams_after == teams_before
