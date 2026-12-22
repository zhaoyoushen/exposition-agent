"""测试账号清理（``team_support.delete_test_users``）的安全检查。

这段代码会删除整个团队，所以两道保险都要有测试：
- 只允许本机：数据库或 Auth 地址不是 127.0.0.1/localhost 时，在连接之前就拒绝
  （不需要数据库，CI 也跑）；
- 混入非测试成员：团队里有不属于本次清理名单的成员时报错，并且一个团队、一个账号都不删
  （需要本地 Supabase，TEST_LOCAL_SUPABASE=1 时运行）。
"""

import os
from uuid import uuid4

import httpx
import pytest
from team_support import (
    CleanupRefused,
    LocalAuth,
    admin_url,
    as_admin,
    delete_test_users,
    ensure_team,
    join,
)

from app.shared.infrastructure.config import Settings

LOCAL_DSN = "postgresql://postgres:postgres@127.0.0.1:54322/postgres"
LOCAL_AUTH = "http://127.0.0.1:54321/auth/v1"


@pytest.mark.parametrize(
    ("dsn", "auth"),
    [
        ("postgresql://postgres:x@db.example.supabase.co:5432/postgres", LOCAL_AUTH),
        (LOCAL_DSN, "https://project.supabase.co/auth/v1"),
        ("postgresql://postgres:x@10.0.0.5:5432/postgres", LOCAL_AUTH),
    ],
)
def test_refuses_non_local_targets_before_connecting(dsn, auth):
    with pytest.raises(CleanupRefused, match="不是本机地址"):
        delete_test_users(dsn, auth, {}, [str(uuid4())])


@pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Requires explicit local integration opt-in"
)
def test_mixed_team_refuses_and_deletes_nothing():
    settings = Settings()
    owner_auth, outsider_auth = LocalAuth(settings), LocalAuth(settings)
    owner = ensure_team(settings, owner_auth.create_user("cleanup-owner"))
    outsider = ensure_team(settings, outsider_auth.create_user("cleanup-outsider"))
    join(settings, owner, outsider)
    team_id = owner["team_id"]

    def team_members() -> int:
        with as_admin(settings) as conn:
            row = conn.execute(
                "SELECT count(*) AS n FROM app.team_members WHERE team_id = %s", [team_id]
            ).fetchone()
        return row["n"]

    def user_exists(user: dict) -> bool:
        response = httpx.get(
            f"{settings.supabase_url}/auth/v1/admin/users/{user['id']}",
            headers=owner_auth.admin_headers,
        )
        return response.status_code == 200

    try:
        assert team_members() == 2
        # 名单里只有 owner：团队里的 outsider 不是“本次测试创建的”，必须拒绝且什么都不删。
        with pytest.raises(CleanupRefused, match=outsider["id"]):
            owner_auth.cleanup()
        assert team_members() == 2
        assert user_exists(owner) and user_exists(outsider)
    finally:
        # 两个都在名单里时可以清理：团队和账号都被删除。
        delete_test_users(
            admin_url(settings),
            settings.supabase_url + "/auth/v1",
            owner_auth.admin_headers,
            [owner["id"], outsider["id"]],
        )
        outsider_auth.client.close()
    assert team_members() == 0
    assert not user_exists(owner) and not user_exists(outsider)
