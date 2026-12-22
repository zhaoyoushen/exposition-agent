"""真实本地 Supabase/Auth/PostgreSQL 测试，仅显式开启后运行。

TEST_LOCAL_SUPABASE=1 时创建临时 .test 用户，通过真实登录获取 token，并调用真实的
``app.ensure_team()`` 给每人建个人团队（ADR 0014 Q6）。结束后先删测试账号所在的团队，
再删账号。绝不对云端执行测试清理。
"""

import asyncio
import os
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine
from team_support import LocalAuth, ensure_team

from app.main import create_app
from app.shared.infrastructure.config import Settings

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Requires explicit local integration opt-in"
)


@pytest.fixture(scope="module")
def local_users():
    """两个互不相干的账号，各自是自己个人团队的管理员；请求头已带 epoch。"""
    settings = Settings()
    auth = LocalAuth(settings)
    try:
        users = [ensure_team(settings, auth.create_user()) for _ in range(2)]
        yield settings, users
    finally:
        auth.cleanup()


def test_auth_and_workspace_ownership(local_users):
    settings, (alice, bob) = local_users
    with TestClient(create_app(settings)) as client:
        ready = client.get("/api/v1/ready")
        assert ready.status_code == 200 and ready.json()["database"] == "ok"
        assert client.get("/api/v1/exhibitions").status_code == 401
        assert (
            client.get(
                "/api/v1/exhibitions", headers={"Authorization": "Bearer invalid.token.signature"}
            ).status_code
            == 401
        )
        created = client.post(
            "/api/v1/exhibitions",
            headers=alice["headers"],
            json={"name": "Alice fair", "id": str(uuid4())},
        )
        assert created.status_code == 201, created.text
        row = created.json()
        assert row["team_id"] == alice["team_id"] and row["created_by"] == alice["id"]
        assert row["can_edit"] is True
        path = "/api/v1/exhibitions/" + row["id"]
        assert client.get(path, headers=bob["headers"]).status_code == 404
        assert (
            client.patch(
                path, headers=bob["headers"], json={"request_id": str(uuid4()), "name": "stolen"}
            ).status_code
            == 404
        )
        assert client.get("/api/v1/exhibitions", headers=bob["headers"]).json()["items"] == []
        bob_created = client.post(
            "/api/v1/exhibitions",
            headers=bob["headers"],
            json={"name": "Bob fair", "id": str(uuid4())},
        )
        assert bob_created.status_code == 201
        assert (
            client.get(
                "/api/v1/exhibitions/" + bob_created.json()["id"], headers=alice["headers"]
            ).status_code
            == 404
        )
        assert (
            client.patch(
                "/api/v1/profile", headers=bob["headers"], json={"last_exhibition_id": row["id"]}
            ).status_code
            == 404
        )
        saved = client.patch(
            "/api/v1/profile",
            headers=alice["headers"],
            json={"last_exhibition_id": row["id"], "company_background": "Exporter"},
        )
        assert saved.status_code == 200, saved.text
        assert (
            client.patch(
                path,
                headers=alice["headers"],
                json={
                    "request_id": str(uuid4()),
                    "end_date": "2026-01-01",
                    "start_date": "2026-02-01",
                },
            ).status_code
            == 422
        )
        assert (
            client.patch(
                path,
                headers=alice["headers"],
                json={"request_id": str(uuid4()), "timezone": "not/a-zone"},
            ).status_code
            == 422
        )
        assert (
            client.patch(
                path, headers=alice["headers"], json={"request_id": str(uuid4()), "name": None}
            ).status_code
            == 422
        )
        assert (
            client.post(
                "/api/v1/exhibitions",
                headers=alice["headers"],
                json={"name": "bad", "id": str(uuid4()), "team_id": bob["team_id"]},
            ).status_code
            == 422
        )
    # 新建应用和连接池模拟服务重启：数据仍在数据库，不靠内存恢复。
    with TestClient(create_app(settings)) as restarted:
        assert restarted.get(path, headers=alice["headers"]).json()["name"] == "Alice fair"
        assert (
            restarted.get("/api/v1/profile", headers=alice["headers"]).json()["last_exhibition_id"]
            == row["id"]
        )


def test_rls_role_and_pool_identity_reset(local_users):
    settings, (alice, bob) = local_users

    async def verify():
        engine = create_async_engine(
            settings.database_url.get_secret_value(), pool_size=1, max_overflow=0
        )
        try:
            async with engine.begin() as conn:
                role = (
                    await conn.execute(
                        text(
                            "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user"
                        )
                    )
                ).one()
                assert role == (False, False)
                assert (
                    await conn.execute(text("SELECT count(*) FROM app.exhibitions"))
                ).scalar_one() == 0
                await conn.execute(
                    text("SELECT set_config('app.user_id', :id, true)"), {"id": alice["id"]}
                )
                await conn.execute(
                    text(
                        "INSERT INTO app.exhibitions"
                        "(id,team_id,created_by,name,timezone,created_at,updated_at) "
                        "VALUES (:id,:team,:me,'RLS fair','Europe/Paris',now(),now())"
                    ),
                    {"id": uuid4(), "team": UUID(alice["team_id"]), "me": UUID(alice["id"])},
                )
                assert (
                    await conn.execute(text("SELECT count(*) FROM app.exhibitions"))
                ).scalar_one() >= 1
            # 同一个连接回到池后，事务局部配置不能遗留。
            async with engine.begin() as conn:
                assert (
                    await conn.execute(
                        text("SELECT nullif(current_setting('app.user_id',true),'')")
                    )
                ).scalar_one() is None
                await conn.execute(
                    text("SELECT set_config('app.user_id', :id, true)"), {"id": bob["id"]}
                )
                assert (
                    await conn.execute(
                        text("SELECT count(*) FROM app.exhibitions WHERE team_id=:id"),
                        {"id": UUID(alice["team_id"])},
                    )
                ).scalar_one() == 0
            with pytest.raises(Exception) as failure:
                async with engine.begin() as conn:
                    await conn.execute(
                        text("SELECT set_config('app.user_id', :id, true)"), {"id": bob["id"]}
                    )
                    await conn.execute(
                        text(
                            "INSERT INTO app.exhibitions"
                            "(id,team_id,created_by,name,timezone,created_at,updated_at) "
                            "VALUES (:id,:team,:me,'illegal','Europe/Paris',now(),now())"
                        ),
                        {"id": uuid4(), "team": UUID(alice["team_id"]), "me": UUID(bob["id"])},
                    )
            assert failure.value.orig.sqlstate == "42501"
        finally:
            await engine.dispose()

    asyncio.run(verify())
