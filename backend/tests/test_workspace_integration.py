"""真实本地 Supabase/Auth/PostgreSQL 测试，仅显式开启后运行。

TEST_LOCAL_SUPABASE=1 时创建临时 .test 用户，通过真实登录获取 token，
结束后仅删除本测试创建的用户及其级联数据。绝不对云端执行测试清理。
"""

import asyncio
import json
import os
import subprocess
from pathlib import Path
from urllib.parse import urlparse
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from app.main import create_app
from app.shared.infrastructure.config import Settings

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Requires explicit local integration opt-in"
)
ROOT = Path(__file__).resolve().parents[2]


LOCAL_HOSTS = ("127.0.0.1", "localhost")


def local_supabase_status() -> dict[str, str]:
    """读取本地 Supabase CLI 状态（含本地密钥，只在内存中使用）。

    TEST_SUPABASE_WORKDIR 指向 scripts/test-integration.py 生成的独立测试栈；
    未设置时沿用仓库根目录的开发栈。CLI 文件名按平台选择，使 CI（Linux）也能运行。
    """
    name = "supabase.cmd" if os.name == "nt" else "supabase"
    command = [os.getenv("SUPABASE_CLI") or str(ROOT / "node_modules/.bin" / name)]
    command += ["status", "-o", "json"]
    if workdir := os.getenv("TEST_SUPABASE_WORKDIR"):
        command += ["--workdir", workdir]
    result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, check=True)
    return json.loads(result.stdout[result.stdout.index("{") :])


@pytest.fixture(scope="module")
def local_users():
    settings = Settings()
    # 只允许本机地址：测试会创建并删除账号，绝不能指向云端项目。
    assert urlparse(settings.supabase_url).hostname in LOCAL_HOSTS
    status = local_supabase_status()
    assert status["API_URL"].rstrip("/") == settings.supabase_url.rstrip("/")
    auth = httpx.Client(
        base_url=settings.supabase_url + "/auth/v1", headers={"apikey": status["ANON_KEY"]}
    )
    admin_headers = {
        "apikey": status["SERVICE_ROLE_KEY"],
        "Authorization": "Bearer " + status["SERVICE_ROLE_KEY"],
    }
    users = []
    try:
        for _ in range(2):
            email = f"integration-{uuid4().hex}@example.test"
            password = uuid4().hex + "Aa1!"
            response = auth.post(
                "/admin/users",
                headers=admin_headers,
                json={"email": email, "password": password, "email_confirm": True},
            )
            response.raise_for_status()
            user_id = response.json()["id"]
            users.append({"id": user_id})
            login = auth.post(
                "/token?grant_type=password", json={"email": email, "password": password}
            )
            login.raise_for_status()
            users[-1]["headers"] = {"Authorization": "Bearer " + login.json()["access_token"]}
        yield settings, users
    finally:
        for user in users:
            auth.delete("/admin/users/" + user["id"], headers=admin_headers).raise_for_status()
        auth.close()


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
            "/api/v1/exhibitions", headers=alice["headers"], json={"name": "Alice fair"}
        )
        assert created.status_code == 201, created.text
        row = created.json()
        assert row["owner_id"] == alice["id"]
        path = "/api/v1/exhibitions/" + row["id"]
        assert client.get(path, headers=bob["headers"]).status_code == 404
        assert (
            client.patch(path, headers=bob["headers"], json={"name": "stolen"}).status_code == 404
        )
        assert client.get("/api/v1/exhibitions", headers=bob["headers"]).json()["items"] == []
        bob_created = client.post(
            "/api/v1/exhibitions", headers=bob["headers"], json={"name": "Bob fair"}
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
                json={"end_date": "2026-01-01", "start_date": "2026-02-01"},
            ).status_code
            == 422
        )
        assert (
            client.patch(
                path, headers=alice["headers"], json={"timezone": "not/a-zone"}
            ).status_code
            == 422
        )
        assert client.patch(path, headers=alice["headers"], json={"name": None}).status_code == 422
        assert (
            client.post(
                "/api/v1/exhibitions",
                headers=alice["headers"],
                json={"name": "bad", "owner_id": bob["id"]},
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
                        "(id,owner_id,name,timezone,created_at,updated_at) "
                        "VALUES (:id,:owner,'RLS fair','Europe/Paris',now(),now())"
                    ),
                    {"id": uuid4(), "owner": UUID(alice["id"])},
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
                        text("SELECT count(*) FROM app.exhibitions WHERE owner_id=:id"),
                        {"id": UUID(alice["id"])},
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
                            "(id,owner_id,name,timezone,created_at,updated_at) "
                            "VALUES (:id,:owner,'illegal','Europe/Paris',now(),now())"
                        ),
                        {"id": uuid4(), "owner": UUID(alice["id"])},
                    )
            assert failure.value.orig.sqlstate == "42501"
        finally:
            await engine.dispose()

    asyncio.run(verify())
