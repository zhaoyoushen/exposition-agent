"""API 运行期间运行角色被误授 BYPASSRLS 时的真实行为（ADR 0014 “运行角色自检绑定到建连”的限制）。

角色检查只在三个时刻做：启动、``/ready``、连接池建立新的物理连接。已经在池里的连接不会再查，
而 PostgreSQL 对 BYPASSRLS 是每条语句按当时的角色属性判断的，所以误授之后：

- 已建立的连接继续提供服务，并且立刻能绕过 RLS（这条测试用一个事先打开的 app_runtime 连接证明）；
- ``/ready`` 每次都重新检查，立刻变成 503，日志写明原因和角色；
- 新建立的连接被拒绝：业务接口 503，日志写明原因和角色；
- 收回属性后不用重启就恢复。

所以“被误授后只拒绝新连接”，发现它靠的是 ``/ready`` 探针和日志，处理办法是收回属性并重启 API。
"""

import os

import pytest
from fastapi.testclient import TestClient
from team_support import as_admin, connect_local, runtime_url
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in"
)

EXPECTED_LOG = "reason=unsafe_role flags=bypassrls role='app_runtime'"


def alter_runtime_role(settings, attribute: str) -> None:
    with as_admin(settings) as admin:
        admin.execute(f"ALTER ROLE app_runtime {attribute}")  # 固定文字，不含外部输入


def visible_teams(conn) -> int:
    """没有设置 app.user_id 的 app_runtime 连接能看到几个团队：RLS 生效时是 0。"""
    return conn.execute("SELECT count(*) FROM app.teams").fetchone()[0]


def test_bypassrls_granted_while_running_only_refuses_new_connections(local_users, caplog):  # noqa: F811
    settings, (alice, _bob) = local_users
    listing = ("/api/v1/exhibitions", {"headers": alice["headers"]})
    with (
        TestClient(create_app(settings)) as client,
        connect_local(runtime_url(settings), autocommit=True) as existing,
    ):
        assert client.get(listing[0], **listing[1]).status_code == 200
        assert client.get("/api/v1/ready").status_code == 200
        assert visible_teams(existing) == 0
        try:
            alter_runtime_role(settings, "BYPASSRLS")
            # 已建立的连接：不重连，同一个会话立刻看得到所有团队（至少有两个测试账号的团队）。
            assert visible_teams(existing) >= 2
            # API 池里的连接也没有被重新检查，业务接口照常返回。
            assert client.get(listing[0], **listing[1]).status_code == 200
            with caplog.at_level("INFO", logger="uvicorn.error"):
                # /ready 每次都重新检查。
                assert client.get("/api/v1/ready").status_code == 503
                # 断开 API 的连接，下一次请求必须新建连接：新连接被拒绝。
                with as_admin(settings) as admin:
                    admin.execute(
                        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                        "WHERE usename = 'app_runtime' AND pid <> %s",
                        [existing.info.backend_pid],
                    )
                refused = client.get(listing[0], **listing[1])
            assert refused.status_code == 503, refused.text
            assert refused.json()["error"]["code"] == "SERVICE_UNAVAILABLE"
            assert "app_runtime" not in refused.text and "bypassrls" not in refused.text
            lines = [record.getMessage() for record in caplog.records]
            assert f"readiness_failed {EXPECTED_LOG}" in lines
            request_id = refused.headers["X-Request-ID"]
            assert f"database_not_servable request_id={request_id} {EXPECTED_LOG}" in lines
        finally:
            alter_runtime_role(settings, "NOBYPASSRLS")
        # 收回之后：同一个进程不用重启，新连接通过检查。
        assert visible_teams(existing) == 0
        assert client.get(listing[0], **listing[1]).status_code == 200
        assert client.get("/api/v1/ready").status_code == 200
