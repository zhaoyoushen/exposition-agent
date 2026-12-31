"""数据库不可用时的 503 和日志（PR #9 的 QA 意见，第 36 项）。不需要真实数据库。

- 连不上数据库：业务接口返回 503 ``SERVICE_UNAVAILABLE``、可重试，不是 500；
- 运行角色不安全：503，日志里有原因和角色名，响应里没有角色名；
- 连接用到一半断了：503；其他数据库错误仍是 500；
- ``/ready`` 因为库的修订号不对而 503 时带着和业务接口同一句话；角色不安全时不带角色名
  （EA-CLOUD-01 1c）。

超时（建连、等连接池、语句）的 503 在 ``test_db_timeouts.py``。
"""

import socket
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from sqlalchemy.exc import DBAPIError

from app.main import create_app
from app.modules.identity.application.ports import Principal
from app.presentation.errors import register_error_handlers
from app.shared.infrastructure.config import Settings
from app.shared.infrastructure.db_availability import lost_connection
from app.shared.infrastructure.role_check import (
    EXPECTED_SCHEMA_REVISION,
    ROLE_FLAGS,
    StaleSchema,
    UnsafeDatabaseRole,
    _raise_if_stale,
    _raise_if_unsafe,
    describe_for_log,
)


class Verifier:
    """登录令牌就是用户 ID。"""

    async def verify(self, token: str) -> Principal:
        return Principal(UUID(token))


def closed_port() -> int:
    """本机一个没有程序在听的端口：绑定后立刻关掉，连接它会被拒绝。"""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def test_business_endpoint_returns_503_when_the_database_is_unreachable(caplog):
    """启动时连不上只记日志（之后能自己恢复）；业务请求 503，日志不带主机和端口。"""
    port = closed_port()
    url = f"postgresql+asyncpg://app_runtime:not-a-real-password@127.0.0.1:{port}/postgres"
    with caplog.at_level("INFO", logger="uvicorn.error"):
        with TestClient(create_app(Settings(app_env="test", database_url=url))) as client:
            client.app.state.verifier = Verifier()
            response = client.get(
                "/api/v1/exhibitions", headers={"Authorization": f"Bearer {uuid4()}"}
            )
            ready = client.get("/api/v1/ready")
    assert response.status_code == 503, response.text
    assert response.json()["error"] == {
        "code": "SERVICE_UNAVAILABLE",
        "message": "认证或数据库服务尚未就绪，请稍后重试。",
        "retryable": True,
    }
    assert ready.status_code == 503
    request_id = response.headers["X-Request-ID"]
    lines = [record.getMessage() for record in caplog.records]
    assert any(line.startswith("database_role_check_skipped exception_type=") for line in lines)
    assert any(
        line.startswith(f"database_unreachable request_id={request_id} exception_type=")
        for line in lines
    ), lines
    assert any(f"request_id={request_id} " in line and "status=503" in line for line in lines)
    assert not any("unhandled_error" in line for line in lines)
    assert not any(str(port) in line or "not-a-real-password" in line for line in lines), lines


class FakeDriverError(Exception):
    def __init__(self, sqlstate: str | None):
        super().__init__("driver text with host db.internal:5432")
        self.sqlstate = sqlstate


def db_error(sqlstate: str | None, *, invalidated: bool = False) -> DBAPIError:
    return DBAPIError("SELECT 1", {}, FakeDriverError(sqlstate), connection_invalidated=invalidated)


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        (db_error(None, invalidated=True), True),  # SQLAlchemy 判断连接已经不能用
        (db_error("08006"), True),  # connection_failure
        (db_error("08P01"), True),
        (db_error("57P01"), True),  # admin_shutdown
        (db_error("57P03"), True),  # cannot_connect_now
        (db_error("53300"), True),  # too_many_connections
        (db_error("25P03"), True),  # idle_in_transaction_session_timeout
        (db_error("23505"), False),
        (db_error("XX000"), False),
        (db_error(None), False),
    ],
)
def test_lost_connection_is_decided_by_invalidation_or_sqlstate(error, expected):
    assert lost_connection(error) is expected


def handler_app(error: Exception) -> TestClient:
    """只装错误处理器的小应用：一个接口，抛指定的异常。"""
    application = FastAPI()

    @application.middleware("http")
    async def request_id(request: Request, call_next):
        request.state.request_id = "req-1"
        return await call_next(request)

    @application.get("/boom")
    async def boom():
        raise error

    register_error_handlers(application)
    return TestClient(application, raise_server_exceptions=False)


def role_row(role: str, *hit: str) -> tuple:
    """ROLE_CHECK_QUERY 的一行：``hit`` 里的属性为真，其余为假，最后是角色名。"""
    assert set(hit) <= set(ROLE_FLAGS)
    return (*(name in hit for name in ROLE_FLAGS), role)


@pytest.mark.parametrize("flag", ROLE_FLAGS)
def test_every_role_flag_alone_is_refused_and_named_in_the_log(flag):
    """七项里任何一项单独命中都拒绝；日志的 flags 写的就是这一项（空格换成下划线）。"""
    with pytest.raises(UnsafeDatabaseRole) as raised:
        _raise_if_unsafe(role_row("app_runtime", flag))
    assert raised.value.problems == [flag]
    expected = f"reason=unsafe_role flags={flag.replace(' ', '_')} role='app_runtime'"
    assert describe_for_log(raised.value) == expected


def test_role_flags_are_the_seven_agreed_ones_in_query_order():
    assert ROLE_FLAGS == (
        "superuser",
        "bypassrls",
        "table owner",
        "createrole",
        "createdb",
        "replication",
        "role member",
    )


def test_unsafe_role_503_logs_the_reason_and_role_but_does_not_return_them(caplog):
    with pytest.raises(UnsafeDatabaseRole) as raised:
        _raise_if_unsafe(role_row("postgres", "bypassrls", "table owner"))
    _raise_if_unsafe(role_row("app_runtime"))
    with caplog.at_level("INFO", logger="uvicorn.error"):
        response = handler_app(raised.value).get("/boom")
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "SERVICE_UNAVAILABLE"
    assert "postgres" not in response.text and "bypassrls" not in response.text
    assert [record.getMessage() for record in caplog.records] == [
        "database_not_servable request_id=req-1 "
        "reason=unsafe_role flags=bypassrls+table_owner role='postgres'"
    ]


def test_log_text_escapes_the_role_name_and_explains_a_stale_schema():
    forged = UnsafeDatabaseRole(["superuser"], "x\nunhandled_error request_id=fake")
    assert "\n" not in describe_for_log(forged)
    with pytest.raises(StaleSchema) as raised:
        _raise_if_stale(["t0003"])
    text = describe_for_log(raised.value)
    assert text.startswith("reason=stale_schema detail=") and "t0003" in text


def test_dropped_connection_is_503_and_other_database_errors_stay_500(caplog):
    with caplog.at_level("INFO", logger="uvicorn.error"):
        dropped = handler_app(db_error("08006")).get("/boom")
        other = handler_app(db_error("XX000")).get("/boom")
    assert (dropped.status_code, dropped.json()["error"]["code"]) == (503, "SERVICE_UNAVAILABLE")
    assert dropped.json()["error"]["retryable"] is True
    assert (other.status_code, other.json()["error"]["code"]) == (500, "INTERNAL_ERROR")
    lines = [record.getMessage() for record in caplog.records]
    assert lines == [
        "database_unreachable request_id=req-1 exception_type=FakeDriverError",
        "database_error exception_type=DBAPIError",
    ]
    assert "db.internal" not in dropped.text + other.text


class FailingSession:
    """/ready 用的会话替身：第一条语句就抛指定的异常。"""

    def __init__(self, error: Exception):
        self.error = error

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return False

    async def execute(self, *_args, **_kwargs):
        raise self.error


def ready_with(error: Exception, caplog):
    with TestClient(create_app(Settings(app_env="test", database_url=""))) as client:
        client.app.state.session_factory = lambda: FailingSession(error)
        with caplog.at_level("INFO", logger="uvicorn.error"):
            return client.get("/api/v1/ready")


def test_ready_says_which_revision_the_database_has_and_which_the_program_needs(caplog):
    """库的修订号不对：/ready 的 503 和业务接口说的是同一句话（QA EA-QA-37 2-2）。"""
    with pytest.raises(StaleSchema) as raised:
        _raise_if_stale(["tb0001"])
    sentence = f"数据库修订号为 tb0001，程序需要 {EXPECTED_SCHEMA_REVISION}"
    response = ready_with(raised.value, caplog)
    assert response.status_code == 503
    assert response.json()["error"] == {
        "code": "SERVICE_UNAVAILABLE",
        "message": f"数据库结构与程序版本不一致：{sentence}。",
        "retryable": True,
    }
    assert response.json()["request_id"] == response.headers["X-Request-ID"]
    business = handler_app(raised.value).get("/boom")
    assert business.json()["error"] == response.json()["error"]
    lines = [record.getMessage() for record in caplog.records]
    assert any(line.startswith("readiness_failed reason=stale_schema detail=") for line in lines)


def test_ready_does_not_name_the_role_when_the_role_is_unsafe(caplog):
    unsafe = UnsafeDatabaseRole(["createrole", "role member"], "app_runtime")
    response = ready_with(unsafe, caplog)
    assert response.status_code == 503
    assert response.json()["error"] == {
        "code": "SERVICE_UNAVAILABLE",
        "message": "认证或数据库服务尚未就绪，请稍后重试。",
        "retryable": True,
    }
    for word in ("app_runtime", "createrole", "role", "member"):
        assert word not in response.text
    assert (
        "readiness_failed reason=unsafe_role flags=createrole+role_member role='app_runtime'"
        in [record.getMessage() for record in caplog.records]
    )
