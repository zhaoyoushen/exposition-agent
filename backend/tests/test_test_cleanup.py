"""测试账号清理（``team_support.delete_test_users``）的安全检查。

这段代码会删除整个团队，所以两道保险都要有测试：
- 只允许本机：数据库或 Auth 地址不是单个回环地址（127.0.0.1 或 ::1）时，在连接之前就拒绝
  （不需要数据库，CI 也跑）；环境变量（PG*、代理）的绕过见 test_cleanup_local_only.py，
  HTTP 地址规则、对端核对、与本机栈端口一致等见 test_local_stack.py；
- 混入非测试成员：团队里有不属于本次清理名单的成员时报错，并且一个团队、一个账号都不删
  （需要本地 Supabase，TEST_LOCAL_SUPABASE=1 时运行）。
"""

import os
from uuid import uuid4

import pytest
from local_stack import local_http_client
from team_support import (
    CleanupRefused,
    LocalAuth,
    admin_url,
    as_admin,
    delete_test_users,
    ensure_team,
    join,
    require_local_dsn,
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
    with pytest.raises(CleanupRefused, match="不是本机"):
        delete_test_users(dsn, auth, {}, [str(uuid4())])


@pytest.mark.parametrize(
    "dsn",
    [
        # URL 主机是本机，但查询参数让 libpq 连到别处（QA EA-QA-10）。
        "postgresql://postgres:x@127.0.0.1:54322/postgres?host=db.example.com",
        "postgresql://postgres:x@localhost:54322/postgres?hostaddr=10.0.0.5",
        "postgresql://postgres:x@127.0.0.1/postgres?hostaddr=127.0.0.1,10.0.0.5",
        # 多个主机：其中一个不是本机，或者全是本机（EA-SEC-05 起只接受单个 host）。
        "postgresql://postgres:x@127.0.0.1:54322,db.example.com:5432/postgres",
        "host=127.0.0.1,db.example.com dbname=postgres",
        "postgresql://postgres:x@127.0.0.1:54322,localhost:54323/postgres",
        # hostaddr 一律不接受，即使是回环地址（由工具自己显式设置）。
        "postgresql://postgres:x@127.0.0.1:54322/postgres?hostaddr=127.0.0.1",
        "host=127.0.0.1 hostaddr=127.0.0.1,::1 port=54322 dbname=postgres",
        # localhost 要经过名称解析，不保证指向本机。
        "postgresql://postgres:x@localhost:54322/postgres",
        # Unix 套接字目录（EA-SEC-05 起不再接受）。
        "postgresql://postgres@%2Fvar%2Frun%2Fpostgresql:54322/postgres",
        "host=/tmp port=54322 dbname=postgres",
        # 没写端口：libpq 会用 PGPORT。
        "postgresql://postgres:x@127.0.0.1/postgres",
        # 参数来自服务文件，看不到。
        "service=prod",
        # 没写 host：libpq 会用 PGHOST 或平台默认值。
        "postgresql:///postgres",
        "dbname=postgres",
        "hostaddr=not-an-ip dbname=postgres",
    ],
)
def test_refuses_dsn_that_libpq_would_send_elsewhere(dsn):
    with pytest.raises(CleanupRefused):
        require_local_dsn(dsn)
    with pytest.raises(CleanupRefused):
        delete_test_users(dsn, LOCAL_AUTH, {}, [str(uuid4())])


@pytest.mark.parametrize(
    "dsn",
    [
        LOCAL_DSN,
        "postgresql://postgres:x@[::1]:54322/postgres",
        "host=127.0.0.1 port=54322 dbname=postgres",
    ],
)
def test_accepts_only_local_dsn(dsn):
    target = require_local_dsn(dsn)
    assert target["host"] in ("127.0.0.1", "::1") and target["port"] == 54322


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
        # service role key 只经只连本机的客户端发送（EA-SEC-05）。
        with local_http_client(
            settings.supabase_url + "/auth/v1", owner_auth.admin_headers
        ) as client:
            return client.get(f"/admin/users/{user['id']}").status_code == 200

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
