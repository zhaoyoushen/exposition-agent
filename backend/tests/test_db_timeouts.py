"""数据库不回应时的上限和 503（EA-CLOUD-01 1a，QA EA-QA-39 F1）。

要证明的：数据库“不回应也不断开”时，请求不会一直等，也不会变成 500——

- 建连接、取出池里的连接、等连接池空位、单条语句，每一步都有上限；
- 超过上限都是 503 ``SERVICE_UNAVAILABLE``（可重试），日志是
  ``database_unreachable … exception_type=…``；
- 数据库恢复后同一个进程继续服务，不用重启。

前几条不需要真实数据库（转发器自己就能不回应）；后面的经 ``tcp_forwarder`` 连真实的测试栈。
并发的两条用的是生产的默认值（建连 5、等池 5、语句 5、客户端 8 秒），所以这个文件要跑一分钟
左右：验收条件“20 个并发请求 15 秒内全部得到 503”说的就是默认值下的表现。每条都把各个请求的
耗时打印出来（``pytest -s`` 或失败时可见）。
"""

import asyncio
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from local_stack import connect_local, require_local_dsn
from pydantic import SecretStr
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.exc import TimeoutError as PoolTimeoutError
from sqlalchemy.ext.asyncio import async_sessionmaker
from tcp_forwarder import Forwarder
from team_support import Api, as_admin, runtime_url
from test_db_unavailable import Verifier, db_error, handler_app
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.exhibitions.infrastructure.repository import SqlWorkspaceRepository
from app.shared.infrastructure.config import Settings
from app.shared.infrastructure.db_availability import (
    DatabaseTimeouts,
    DatabaseUnreachable,
    create_runtime_engine,
    statement_timed_out,
)
from app.shared.infrastructure.role_check import check_new_connection, install_role_guard

needs_database = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in"
)
CONCURRENT = 20
DEADLINE_SECONDS = 15


def burst(
    client: TestClient, headers: dict, count: int = CONCURRENT, path: str = "/api/v1/exhibitions"
) -> list[tuple[int, float]]:
    """同时发 ``count`` 个读请求（默认读列表）；返回每个请求的 (状态码, 耗时秒)。"""

    def call(_index: int) -> tuple[int, float]:
        started = time.perf_counter()
        response = client.get(path, headers=headers)
        return response.status_code, time.perf_counter() - started

    with ThreadPoolExecutor(max_workers=count) as pool:
        results = list(pool.map(call, range(count)))
    print("burst (status, seconds):", sorted((s, round(t, 1)) for s, t in results))
    return results


def log_lines(caplog) -> list[str]:
    return [record.getMessage() for record in caplog.records]


def test_default_timeouts_reach_the_driver_and_the_pool():
    """生产的值（建连、等池、语句 5，客户端 8，事务空闲 30 秒）传到了驱动和连接池。不连数据库。"""
    assert DatabaseTimeouts() == DatabaseTimeouts(
        connect_seconds=5,
        pool_seconds=5,
        statement_seconds=5,
        client_seconds=8,
        idle_transaction_seconds=30,
    )
    seen = {}
    engine = create_runtime_engine("postgresql+asyncpg://app_runtime:x@127.0.0.1:1/postgres")
    engine.sync_engine.dialect.connect = lambda *args, **kwargs: seen.update(kwargs)
    with pytest.raises(Exception):  # noqa: B017, PT011 - 假的 connect 不返回连接，后面必然失败
        engine.sync_engine.raw_connection()
    assert seen["timeout"] == 5
    assert seen["command_timeout"] == 8
    assert seen["server_settings"] == {
        "statement_timeout": "5000",
        "idle_in_transaction_session_timeout": "30000",
    }
    assert engine.pool.timeout() == 5


def test_blackhole_database_gives_503_to_every_concurrent_request_within_15_seconds(caplog):
    """从没连上过：转发器接受连接但不回应。20 个并发请求全部 503，没有 500，没有一直等的。

    15 个请求各自建连、5 秒后超时；另外 5 个先等连接池的空位，等到空位（前面的建连失败后让出）
    再建连，或者等满 5 秒得到“连接池排满”。两种都是 503。
    """
    with Forwarder(mode="blackhole") as forwarder:
        url = f"postgresql+asyncpg://app_runtime:not-a-real-password@127.0.0.1:{forwarder.port}/x"
        with caplog.at_level("INFO", logger="uvicorn.error"):
            with TestClient(create_app(Settings(app_env="test", database_url=url))) as client:
                client.app.state.verifier = Verifier()
                results = burst(client, {"Authorization": f"Bearer {uuid4()}"})
                ready = client.get("/api/v1/ready")
    assert [status for status, _ in results] == [503] * CONCURRENT, results
    assert max(seconds for _, seconds in results) < DEADLINE_SECONDS, results
    assert ready.status_code == 503
    lines = log_lines(caplog)
    unreachable = [line for line in lines if line.startswith("database_unreachable request_id=")]
    assert len(unreachable) == CONCURRENT, lines
    assert {line.rsplit("=", 1)[1] for line in unreachable} <= {"TimeoutError", "PoolTimeout"}
    assert not any("unhandled_error" in line or "status=500" in line for line in lines), lines
    assert not any("not-a-real-password" in line for line in lines)


def test_pool_wait_timeout_is_503_with_its_own_log_name(caplog):
    """API 自己的连接池排满：SQLAlchemy 抛的 TimeoutError 不是内置的那个，单独映射。"""
    error = PoolTimeoutError("QueuePool limit of size 5 overflow 10 reached")
    with caplog.at_level("INFO", logger="uvicorn.error"):
        response = handler_app(error).get("/boom")
    assert response.status_code == 503
    assert response.json()["error"] == {
        "code": "SERVICE_UNAVAILABLE",
        "message": "认证或数据库服务尚未就绪，请稍后重试。",
        "retryable": True,
    }
    assert log_lines(caplog) == ["database_unreachable request_id=req-1 exception_type=PoolTimeout"]
    assert "QueuePool" not in response.text


def test_statement_cancelled_by_the_server_is_503_and_other_states_are_not(caplog):
    assert statement_timed_out(db_error("57014")) is True
    assert statement_timed_out(db_error("55P03")) is False  # lock_timeout：没有配置，保持 500
    assert statement_timed_out(db_error(None)) is False
    with caplog.at_level("INFO", logger="uvicorn.error"):
        response = handler_app(db_error("57014")).get("/boom")
    assert (response.status_code, response.json()["error"]["code"]) == (503, "SERVICE_UNAVAILABLE")
    assert log_lines(caplog) == [
        "database_unreachable request_id=req-1 exception_type=FakeDriverError"
    ]


class SilentConnection:
    """连接建好了，但角色检查的查询没有回应：超时（内置 TimeoutError）或等的人被取消。"""

    def __init__(self, error: BaseException):
        self.error, self.terminated = error, False
        self.driver_connection = self  # 适配器和驱动连接用同一个替身

    def run_async(self, _probe):
        raise self.error

    def terminate(self):
        self.terminated = True


def test_role_probe_that_gets_no_answer_is_database_unreachable_not_500():
    """新连接上的角色检查超时：换成 DatabaseUnreachable（503），并且不再等这条连接。"""
    connection = SilentConnection(TimeoutError())
    with pytest.raises(DatabaseUnreachable, match="^TimeoutError$"):
        check_new_connection(connection)
    assert connection.terminated is True


def test_role_probe_that_is_cancelled_drops_the_connection_and_stays_a_cancellation():
    """等角色检查时被取消（/ready 的 3 秒到点）：连接也要断开，取消原样往外抛（EA-QA-43）。"""
    connection = SilentConnection(asyncio.CancelledError())
    with pytest.raises(asyncio.CancelledError):
        check_new_connection(connection)
    assert connection.terminated is True


# ---------------------------------------------------------------- 真实数据库，经转发器


def through(forwarder: Forwarder, settings: Settings) -> Settings:
    """同一份配置，只把运行连接改成经过转发器。"""
    url = settings.database_url.get_secret_value()
    target = require_local_dsn(runtime_url(settings))
    endpoint = f"@{target['host']}:{target['port']}/"
    assert url.count(endpoint) == 1, "unexpected DATABASE_URL shape"
    moved = url.replace(endpoint, f"@127.0.0.1:{forwarder.port}/")
    return settings.model_copy(update={"database_url": SecretStr(moved)})


def database_endpoint(settings: Settings) -> tuple[str, int]:
    target = require_local_dsn(runtime_url(settings))
    return target["host"], int(target["port"])


LIMITS = ("statement_timeout", "idle_in_transaction_session_timeout")


async def shown_limits(url: str) -> list[str]:
    """部署清单里的核对：在 API 的运行引擎建出的连接上 ``SHOW`` 两个服务器端的上限。"""
    engine = create_runtime_engine(url)
    try:
        async with engine.connect() as connection:
            return [
                (await connection.execute(text(f"SHOW {name}"))).scalar_one() for name in LIMITS
            ]
    finally:
        await engine.dispose()


@needs_database
def test_only_api_connections_carry_the_statement_and_idle_transaction_limits(local_users):  # noqa: F811
    """API 的连接上语句上限是 5s、事务空闲上限是 30s；迁移角色的连接、同一运行角色的别的连接都不是。

    上限是连接的启动参数，只跟着 API 的引擎走，没有改角色或数据库的默认值，所以迁移不受影响。
    """
    settings, _users = local_users
    assert asyncio.run(shown_limits(settings.database_url.get_secret_value())) == ["5s", "30s"]
    with as_admin(settings) as admin:
        migration = [admin.execute(f"SHOW {name}").fetchone()[name] for name in LIMITS]
        role_default = admin.execute(
            "SELECT count(*) AS n FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole "
            "WHERE r.rolname = 'app_runtime'"
        ).fetchone()["n"]
    with connect_local(runtime_url(settings)) as other:
        outside_the_api = [other.execute(f"SHOW {name}").fetchone()[0] for name in LIMITS]
    for statement, idle in (migration, outside_the_api):
        assert statement != "5s" and idle != "30s", (migration, outside_the_api)
    assert role_default == 0


@needs_database
def test_frozen_database_gives_503_within_15_seconds_and_recovers_without_restart(
    local_users,  # noqa: F811
    caplog,
):
    """运行中数据库不再回应（连接池里已经有连接）：20 个并发请求 15 秒内全部 503；恢复后照常。

    最慢的是拿到池里旧连接的请求：探测等满客户端上限 8 秒，丢掉它，再等 5 秒建不上新连接，
    共 13 秒。其余的要么直接建连（5 秒），要么先等连接池的空位。
    被冻住的连接永远不会再有回应，也不会断开。恢复靠的是探测把它们丢掉了，之后的新连接是通的。
    """
    settings, (alice, _bob) = local_users
    with Forwarder(database_endpoint(settings)) as forwarder:
        with TestClient(create_app(through(forwarder, settings))) as client:
            # 先并发几次，让连接池里有不止一条已建立的连接。
            assert {status for status, _ in burst(client, alice["headers"], 5)} == {200}
            forwarder.mode = "freeze"
            with caplog.at_level("INFO", logger="uvicorn.error"):
                frozen = burst(client, alice["headers"])
                ready = client.get("/api/v1/ready")
            forwarder.mode = "pass"
            recovered = burst(client, alice["headers"])
            ready_again = client.get("/api/v1/ready")
    assert [status for status, _ in frozen] == [503] * CONCURRENT, frozen
    assert max(seconds for _, seconds in frozen) < DEADLINE_SECONDS, frozen
    assert ready.status_code == 503
    lines = log_lines(caplog)
    assert sum(line.startswith("database_unreachable request_id=") for line in lines) == CONCURRENT
    assert not any("unhandled_error" in line or "status=500" in line for line in lines), lines
    assert [status for status, _ in recovered] == [200] * CONCURRENT, recovered
    assert ready_again.status_code == 200


def slots_in_use(pool, wait_seconds: float = 1.0) -> int:
    """还没有还回连接池的位置数；会话收尾在另一个任务里，所以给它一点时间，等到 0 就返回。"""
    deadline = time.perf_counter() + wait_seconds
    while pool.checkedout() and time.perf_counter() < deadline:
        time.sleep(0.02)
    return pool.checkedout()


@needs_database
def test_ready_gives_up_in_three_seconds_and_returns_its_pool_slot_every_time(
    local_users,  # noqa: F811
    caplog,
):
    """``/ready`` 自己拿到不回应的旧连接：约 3 秒得到 503，位置还回连接池，不累积（EA-QA-43）。

    ``/ready`` 到 3 秒是“取消”，不是驱动的超时，走的是另一条路：以前取消之后没有直接断开连接，
    SQLAlchemy 改为礼貌关闭，而那一步没有时限，于是响应挂住、位置不还。
    所以这里在业务请求丢掉旧连接**之前**直接发 ``/ready``；每轮 3 个、共 6 轮，18 次大于连接池的
    15 个位置：每次漏一个的话，最后一轮之前就排满了。
    """
    settings, (alice, _bob) = local_users
    with Forwarder(database_endpoint(settings)) as forwarder:
        with TestClient(create_app(through(forwarder, settings))) as client:
            pool = client.app.state.session_factory.kw["bind"].pool
            for round_number in range(6):
                # 热池：保证冻结时池里有不止 3 条已建立的连接。
                warm = burst(client, alice["headers"], 5)
                assert {status for status, _ in warm} == {200}, (round_number, warm)
                assert pool.checkedin() >= 3, pool.status()
                forwarder.mode = "freeze"
                with caplog.at_level("INFO", logger="uvicorn.error"), forwarder.cut_after(10):
                    ready = burst(client, {}, 3, "/api/v1/ready")
                assert [status for status, _ in ready] == [503] * 3, (round_number, ready)
                assert all(2.9 <= seconds < 4 for _, seconds in ready), (round_number, ready)
                assert slots_in_use(pool) == 0, (round_number, pool.status())
                forwarder.mode = "pass"
            recovered = burst(client, alice["headers"])
            ready_again = client.get("/api/v1/ready")
            assert slots_in_use(pool) == 0, pool.status()
    assert [status for status, _ in recovered] == [200] * CONCURRENT, recovered
    assert ready_again.status_code == 200
    assert not any("unhandled_error" in line for line in log_lines(caplog))


@needs_database
@pytest.mark.parametrize("moment", ["ping", "new_connection", "statement", "commit"])
def test_cancelled_work_on_a_silent_database_ends_at_once_and_returns_the_slot(
    local_users,  # noqa: F811
    moment,
):
    """业务代码在等数据库时被取消（外层时限到点、进程关闭）：立刻结束，位置还回连接池。

    四个会等数据库的时刻各一次：取出旧连接时的探测、新连接上的角色检查、语句、COMMIT。
    用 API 自己的引擎和角色检查，上限是生产的值（8 秒），取消在 0.5 秒：1.5 秒内结束说明没有等到
    任何一个上限。之后恢复转发，同一个引擎照常使用。
    """
    settings, _users = local_users

    async def run(forwarder: Forwarder) -> tuple[float, int, int, int]:
        engine = create_runtime_engine(through(forwarder, settings).database_url.get_secret_value())
        install_role_guard(engine)
        factory = async_sessionmaker(engine)
        try:
            async with factory() as session:  # 引擎第一次连接的初始化；之后池里有一条连接
                await session.execute(text("SELECT 1"))
            if moment == "new_connection":
                await engine.dispose()
                forwarder.mode = "login_silent"
            elif moment == "ping":
                forwarder.mode = "freeze"
            started = time.perf_counter()
            with pytest.raises(TimeoutError):
                async with asyncio.timeout(0.5) as limit, factory() as session:
                    await session.execute(text("SELECT 1"))
                    limit.reschedule(asyncio.get_running_loop().time() + 0.5)
                    forwarder.mode = "freeze"
                    if moment == "commit":
                        await session.commit()
                    await session.execute(text("SELECT 1"))
            waited = time.perf_counter() - started
            await asyncio.sleep(0.2)
            in_use, still_open = engine.pool.checkedout(), forwarder.open_connections
            forwarder.mode = "pass"
            async with factory() as session:
                value = (await session.execute(text("SELECT 7"))).scalar_one()
            return waited, in_use, still_open, value
        finally:
            await engine.dispose()

    with Forwarder(database_endpoint(settings)) as forwarder, forwarder.cut_after(10):
        waited, in_use, still_open, value = asyncio.run(run(forwarder))
    print("cancelled during", moment, round(waited, 2))
    assert waited < 1.5, waited
    assert (in_use, still_open, value) == (0, 0, 7)  # 坏连接和“请求取消”的那条都断开了


def hold_table_lock(settings: Settings, locked: threading.Event, release: threading.Event) -> None:
    """迁移角色锁住展会表和回执表，直到 ``release``：读列表和 /ready 的语句会一直等这把锁。"""
    with as_admin(settings) as admin:
        admin.execute("LOCK TABLE app.exhibitions, app.sync_receipts IN ACCESS EXCLUSIVE MODE")
        locked.set()
        release.wait(60)


@needs_database
def test_statement_over_the_limit_is_cancelled_by_the_server_and_the_connection_survives(
    local_users,  # noqa: F811
    caplog,
):
    """语句超过 statement_timeout：服务器取消它（SQLSTATE 57014），业务接口和 /ready 都是 503。

    连接没有坏，锁放开后同一个进程照常服务。语句上限调成 1 秒，客户端上限仍是 8 秒、没有用到。
    /ready 自己还有 3 秒的总上限；这里 1 秒多就返回，说明起作用的是语句上限（QA EA-QA-39 F7：
    语句超时在 /ready 上曾经是 500）。
    """
    settings, (alice, _bob) = local_users
    locked, release = threading.Event(), threading.Event()
    holder = threading.Thread(target=hold_table_lock, args=(settings, locked, release))
    timeouts = DatabaseTimeouts(statement_seconds=1)
    with TestClient(create_app(settings, database_timeouts=timeouts)) as client:
        assert client.get("/api/v1/exhibitions", headers=alice["headers"]).status_code == 200
        holder.start()
        try:
            assert locked.wait(30)
            started = time.perf_counter()
            with caplog.at_level("INFO", logger="uvicorn.error"):
                blocked = client.get("/api/v1/exhibitions", headers=alice["headers"])
                waited = time.perf_counter() - started
                ready = client.get("/api/v1/ready")
                ready_waited = time.perf_counter() - started - waited
        finally:
            release.set()
            holder.join(30)
        after = client.get("/api/v1/exhibitions", headers=alice["headers"])
        ready_after = client.get("/api/v1/ready")
    print("statement timeout: business", round(waited, 1), "ready", round(ready_waited, 1))
    assert blocked.status_code == 503, blocked.text
    assert blocked.json()["error"] == {
        "code": "SERVICE_UNAVAILABLE",
        "message": "认证或数据库服务尚未就绪，请稍后重试。",
        "retryable": True,
    }
    assert 1 <= waited < 4, waited
    assert ready.status_code == 503, ready.text
    assert ready.json()["error"]["code"] == "SERVICE_UNAVAILABLE"
    assert 1 <= ready_waited < 2.5, ready_waited
    assert not any("unhandled_error" in line for line in log_lines(caplog))
    request_id = blocked.headers["X-Request-ID"]
    assert (
        f"database_unreachable request_id={request_id} exception_type=QueryCanceledError"
        in log_lines(caplog)
    )
    assert (after.status_code, ready_after.status_code) == (200, 200)


@needs_database
def test_statement_that_never_gets_an_answer_ends_after_one_client_timeout_not_two(
    local_users,  # noqa: F811
    caplog,
):
    """语句发出去之后数据库不再回应：客户端等满 8 秒放弃，连接直接丢掉，不在上面 ROLLBACK。

    用生产的值。造法：语句先被一把表锁挡住（保证它还在执行），这时冻住转发器；服务器 5 秒时的
    取消也传不回来。请求在 8 秒多结束——如果超时之后还在这条连接上 ROLLBACK（或礼貌地关闭它），
    就要再等一轮，是 16 秒（或 10 秒）。之后放开锁、恢复转发，同一个进程用新连接继续服务，
    连接池里没有留下那条坏连接。
    """
    settings, (alice, _bob) = local_users
    locked, release = threading.Event(), threading.Event()
    holder = threading.Thread(target=hold_table_lock, args=(settings, locked, release))
    with Forwarder(database_endpoint(settings)) as forwarder:
        with TestClient(create_app(through(forwarder, settings))) as client:
            assert client.get("/api/v1/exhibitions", headers=alice["headers"]).status_code == 200
            holder.start()
            try:
                assert locked.wait(30)
                threading.Timer(0.4, setattr, (forwarder, "mode", "freeze")).start()
                started = time.perf_counter()
                with caplog.at_level("INFO", logger="uvicorn.error"):
                    silent = client.get("/api/v1/exhibitions", headers=alice["headers"])
                waited = time.perf_counter() - started
            finally:
                release.set()
                holder.join(30)
            forwarder.mode = "pass"
            started = time.perf_counter()
            after = client.get("/api/v1/exhibitions", headers=alice["headers"])
            after_waited = time.perf_counter() - started
    print("never answered: request", round(waited, 1), "next request", round(after_waited, 1))
    assert silent.status_code == 503, silent.text
    assert 8 <= waited < 9.5, waited
    assert after_waited < 2, after_waited  # 没有再碰那条坏连接
    request_id = silent.headers["X-Request-ID"]
    lines = log_lines(caplog)
    assert f"database_unreachable request_id={request_id} exception_type=TimeoutError" in lines
    assert not any("unhandled_error" in line for line in lines), lines
    assert after.status_code == 200


@needs_database
def test_idle_transaction_is_ended_by_the_server_and_its_row_lock_is_released(
    local_users,  # noqa: F811
    caplog,
    monkeypatch,
):
    """事务锁住一行之后不再发语句：到上限服务器断开连接、放开锁，别人拿到锁（QA EA-QA-43 2-D）。

    走真实的“修改展会”接口：它先给展会加行锁（``get_for_update``），再写回。在两步之间停住，
    停的时间比上限（这里调成 1 秒）长；停的是协程，和真实情况一样，事件循环照常运行。
    另一条连接这时要同一把行锁，约 1 秒后拿到，不用等接口结束；接口的下一条语句发现连接没了，
    返回 503 而不是 500；事务已回滚，展会没有被改；连接池的位置还回来，下一次修改照常成功。
    """
    settings, (alice, _bob) = local_users
    locked, resume = threading.Event(), threading.Event()
    real = SqlWorkspaceRepository.get_for_update

    async def lock_then_stay_idle(self, exhibition_id):
        row = await real(self, exhibition_id)
        locked.set()
        await asyncio.to_thread(resume.wait, 20)
        return row

    timeouts = DatabaseTimeouts(idle_transaction_seconds=1)
    with TestClient(create_app(settings, database_timeouts=timeouts)) as client:
        call = Api(client)
        exhibition = call.exhibition(alice, "空闲事务")
        pool = client.app.state.session_factory.kw["bind"].pool
        path, headers = f"/api/v1/exhibitions/{exhibition['id']}", alice["headers"]

        def rename(name: str):
            body = {"name": name, "request_id": str(uuid4())}
            return client.patch(path, json=body, headers=headers)

        monkeypatch.setattr(SqlWorkspaceRepository, "get_for_update", lock_then_stay_idle)
        with ThreadPoolExecutor(1) as threads, caplog.at_level("INFO", logger="uvicorn.error"):
            pending = threads.submit(rename, "不会保存")
            try:
                assert locked.wait(10)
                with as_admin(settings) as admin:
                    admin.execute("SET LOCAL lock_timeout = '10s'")
                    started = time.perf_counter()
                    name = admin.execute(
                        "SELECT name FROM app.exhibitions WHERE id = %s FOR UPDATE",
                        (exhibition["id"],),
                    ).fetchone()["name"]
                    waited = time.perf_counter() - started
                    still_running = not pending.done()
            finally:
                resume.set()
            ended = pending.result(20)
        in_use = slots_in_use(pool)
        monkeypatch.setattr(SqlWorkspaceRepository, "get_for_update", real)
        after = rename("保存了")
    print("idle transaction: lock released after", round(waited, 2))
    assert still_running and name == "空闲事务"
    assert 0.5 < waited < 5, waited
    assert ended.status_code == 503, ended.text
    assert ended.json()["error"]["code"] == "SERVICE_UNAVAILABLE"
    assert in_use == 0
    assert (after.status_code, after.json()["name"]) == (200, "保存了")
    lines = log_lines(caplog)
    request_id = ended.headers["X-Request-ID"]
    print([line for line in lines if request_id in line])
    assert any(line.startswith(f"database_unreachable request_id={request_id} ") for line in lines)
    assert not any("unhandled_error" in line for line in lines), lines


def test_unrelated_database_errors_are_still_500():
    assert handler_app(db_error("XX000")).get("/boom").status_code == 500
    assert isinstance(db_error("XX000"), DBAPIError)
