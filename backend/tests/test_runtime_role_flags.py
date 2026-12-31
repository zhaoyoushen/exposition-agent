"""运行角色多查的四项（EA-CLOUD-01 1b，QA EA-QA-39 F6）。

四项是：可建角色、可建库、可做复制、是某个角色的成员。

这四项不直接绕过 RLS，但运行角色不该有（理由见 ``role_check`` 的模块说明）。每一项单独给
``app_runtime`` 加上之后：

- API 拒绝启动（启动自检连得上数据库并发现角色不安全时直接失败）；
- 已经在运行的 API：``/ready`` 立刻 503，日志的 ``flags`` 写明是哪一项，响应里不带角色名和原因；
- 新建立的连接被拒绝，业务接口 503；
- 收回之后不用重启就恢复，干净的角色照常启动和服务。

为什么要真实数据库：这四项是 PostgreSQL 目录里的属性和成员关系，查询写错了（列名、成员关系的
方向）只有对着真的库才看得出来。角色属性只在本机测试栈上改，每条用例的 ``finally`` 里改回去。
"""

import os

import pytest
from fastapi.testclient import TestClient
from team_support import as_admin
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.shared.infrastructure.role_check import UnsafeDatabaseRole

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in"
)

# 一个什么权限都没有的空角色，只用来造“是某个角色的成员”。
GROUP = "ea_cloud_01_empty_group"
# 日志里的名字 -> (加上, 收回)。固定文字，不含外部输入。
FLAGS = {
    "createrole": ("ALTER ROLE app_runtime CREATEROLE", "ALTER ROLE app_runtime NOCREATEROLE"),
    "createdb": ("ALTER ROLE app_runtime CREATEDB", "ALTER ROLE app_runtime NOCREATEDB"),
    "replication": ("ALTER ROLE app_runtime REPLICATION", "ALTER ROLE app_runtime NOREPLICATION"),
    "role_member": (f"GRANT {GROUP} TO app_runtime", f"REVOKE {GROUP} FROM app_runtime"),
}


def run_as_admin(settings, *statements: str) -> None:
    with as_admin(settings) as admin:
        for statement in statements:
            admin.execute(statement)


def runtime_role_state(settings) -> dict:
    """app_runtime 现在的四项属性和它直接所属的角色。"""
    with as_admin(settings) as admin:
        row = admin.execute(
            "SELECT r.rolcreaterole, r.rolcreatedb, r.rolreplication, "
            "ARRAY(SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid "
            "      WHERE m.member = r.oid) AS member_of "
            "FROM pg_roles r WHERE r.rolname = 'app_runtime'"
        ).fetchone()
    return dict(row)


CLEAN = {"rolcreaterole": False, "rolcreatedb": False, "rolreplication": False, "member_of": []}


def drop_api_connections(settings) -> None:
    """断开 API 池里的连接，让下一个请求必须新建连接（角色检查只在建连时做）。"""
    run_as_admin(
        settings,
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'app_runtime'",
    )


def test_runtime_role_built_by_the_documented_statement_is_a_member_of_no_role(local_users):  # noqa: F811
    """按部署说明的语句建出的 app_runtime（测试栈用的是同一句）没有这四项，也不是任何角色的成员。"""
    settings, _users = local_users
    assert runtime_role_state(settings) == CLEAN


@pytest.mark.parametrize("flag", sorted(FLAGS))
def test_flag_refuses_startup_ready_and_new_connections_until_it_is_taken_back(
    flag,
    local_users,  # noqa: F811
    caplog,
):
    settings, (alice, _bob) = local_users
    grant, revoke = FLAGS[flag]
    expected_log = f"reason=unsafe_role flags={flag} role='app_runtime'"
    listing = ("/api/v1/exhibitions", {"headers": alice["headers"]})
    assert runtime_role_state(settings) == CLEAN
    with TestClient(create_app(settings)) as running:
        assert running.get(listing[0], **listing[1]).status_code == 200
        assert running.get("/api/v1/ready").status_code == 200
        if flag == "role_member":
            run_as_admin(settings, f"DROP ROLE IF EXISTS {GROUP}", f"CREATE ROLE {GROUP} NOLOGIN")
        try:
            run_as_admin(settings, grant)
            # 1. 带着这一项启动：拒绝启动，异常里写明是哪一项，没有连接串。
            with pytest.raises(UnsafeDatabaseRole) as refused_start:
                with TestClient(create_app(settings)):
                    pass
            assert refused_start.value.problems == [flag.replace("_", " ")]
            assert settings.database_url.get_secret_value() not in str(refused_start.value)
            with caplog.at_level("INFO", logger="uvicorn.error"):
                # 2. 已经在运行的进程：/ready 每次都重新检查。
                ready = running.get("/api/v1/ready")
                # 3. 新连接被拒绝。
                drop_api_connections(settings)
                refused = running.get(listing[0], **listing[1])
            assert ready.status_code == 503, ready.text
            assert refused.status_code == 503, refused.text
            for response in (ready, refused):
                assert response.json()["error"] == {
                    "code": "SERVICE_UNAVAILABLE",
                    "message": "认证或数据库服务尚未就绪，请稍后重试。",
                    "retryable": True,
                }
                assert "app_runtime" not in response.text and flag not in response.text
            lines = [record.getMessage() for record in caplog.records]
            assert f"readiness_failed {expected_log}" in lines
            request_id = refused.headers["X-Request-ID"]
            assert f"database_not_servable request_id={request_id} {expected_log}" in lines
        finally:
            run_as_admin(settings, revoke)
            if flag == "role_member":
                run_as_admin(settings, f"DROP ROLE IF EXISTS {GROUP}")
        # 4. 收回之后：同一个进程不用重启，新启动的进程也正常。
        assert runtime_role_state(settings) == CLEAN
        assert running.get(listing[0], **listing[1]).status_code == 200
        assert running.get("/api/v1/ready").status_code == 200
    with TestClient(create_app(settings)) as fresh:
        assert fresh.get("/api/v1/ready").status_code == 200
