"""EA-SEC-05：测试工具（账号清理、集成测试造数据）只能连本机，环境变量不能把连接改到别处。

``test_test_cleanup.py`` 检查的是连接串/URL 本身；这里检查 libpq 和 httpx 读取的环境变量：

- libpq：连接串写了 ``host=127.0.0.1``、没写 ``hostaddr`` 时，``PGHOSTADDR`` 会补上
  hostaddr，libpq 直接连这个 IP（host 只用于认证/TLS）。``PGSERVICE``/``PGSERVICEFILE``
  指向的服务文件也能补参数。
- httpx（默认 ``trust_env=True``）：``HTTP_PROXY``/``HTTPS_PROXY``/``ALL_PROXY``（及小写）
  会让发往 ``http://127.0.0.1:54321`` 的请求交给代理；代理眼里的 127.0.0.1 是代理自己那台机器，
  service role key 就在请求头里。

做法（架构师决定，2026-12-23）：PGHOST/PGHOSTADDR/PGPORT 不拒绝，而是按构造忽略——
连接时把 host、hostaddr、port 全部显式传给 libpq（libpq 只对没给的参数读环境变量），并在 stderr
提示一行；PGSERVICE/PGSERVICEFILE 设置了就拒绝；HTTP 客户端一律 ``trust_env=False``。

本文件的测试不连任何非本机地址：数据库要么是桩函数，要么是 127.0.0.1/127.0.0.2（都是回环）上
只接受连接就关闭的监听器；代理和 Auth 服务也是回环监听器。只有显式开启 TEST_LOCAL_SUPABASE=1
的那组测试会连本地 Supabase，并把 PG* 设成 192.0.2.1（修复后的代码不会去连它）。

验收第 9 点：``test_pg_env_cannot_redirect_db_connection`` 和
``test_proxy_env_cannot_route_auth_requests`` 在修复前（main 0f62448）失败，修复后通过。
"""

from __future__ import annotations

import importlib.util
import json
import os
import socket
import sys
import threading
from contextlib import contextmanager
from ipaddress import ip_address
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import psycopg
import pytest
import team_support
from pydantic import SecretStr
from team_support import CleanupRefused, LocalAuth, as_admin, as_user, delete_test_users

FAKE_KEY = "fake-service-role-key-for-tests"
PROXY_VARS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")
PG_VARS = ("PGHOST", "PGHOSTADDR", "PGPORT", "PGSERVICE", "PGSERVICEFILE", "PGSYSCONFDIR")
STACK_DB_PORT = 54322
LOCAL_DSN = f"postgresql://postgres:postgres@127.0.0.1:{STACK_DB_PORT}/postgres"


# ---- 测试工具


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    """每个测试从“没有代理、没有 PG* 变量”开始，避免开发机自己的设置影响结果。"""
    for name in (*PROXY_VARS, "NO_PROXY", "no_proxy", *PG_VARS):
        monkeypatch.delenv(name, raising=False)
    # local_stack 每个进程只提示一次被忽略的 PG* 变量；每个测试都要能看到这一行。
    # 经被测函数自己的全局变量清空，确保清的就是 connect_local 实际使用的那个集合。
    # 修复前（main）没有 connect_local，这一步什么都不做，证明测试照常运行并失败。
    connect = getattr(team_support, "connect_local", None)
    getattr(connect, "__globals__", {}).get("_warned_env", set()).clear()


class EmptyResult(list):
    def fetchall(self):
        return []

    def fetchone(self):
        return None


class FakeConnection:
    """代替 psycopg 连接：报告的对端是本机 127.0.0.1:54322，数据库里没有要删的团队。"""

    def __init__(self, hostaddr: str = "127.0.0.1", port: int = STACK_DB_PORT):
        self.info = SimpleNamespace(hostaddr=hostaddr, port=port)
        self.statements: list[str] = []
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False

    def close(self):
        self.closed = True

    @contextmanager
    def transaction(self):
        yield

    def execute(self, query, *args, **kwargs):
        self.statements.append(query)
        return EmptyResult()


@pytest.fixture
def db_calls(monkeypatch):
    """把 ``psycopg.connect`` 换成桩：记录调用参数，返回一个空数据库。"""
    calls: list[tuple[tuple, dict]] = []

    def fake_connect(*args, **kwargs):
        calls.append((args, kwargs))
        return FakeConnection()

    monkeypatch.setattr(psycopg, "connect", fake_connect)
    return calls


def free_port(host: str = "127.0.0.1") -> int:
    """一个当前没人监听的回环端口。"""
    with socket.socket() as probe:
        probe.bind((host, 0))
        return probe.getsockname()[1]


class Listener:
    """只监听回环地址的 TCP 服务，记录每个连接收到的请求行和是否带 apikey/Authorization。

    - ``mode="close"``：接受连接后立即关闭（假数据库：libpq 报连接错误，但连接已经到达这里）；
    - ``mode="http"``：读完请求头，回 ``status``（默认 200，JSON 里带 id/access_token），
      CONNECT 请求回 403（假代理收到 HTTPS 隧道请求时）。
    连接一被接受就记录，即使对方发来的是 TLS 握手。
    """

    def __init__(self, host="127.0.0.1", port=0, mode="http", status=200, headers=()):
        self.sock = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET)
        self.sock.bind((host, port))
        self.sock.listen()
        self.sock.settimeout(0.1)
        self.port = self.sock.getsockname()[1]
        self.mode, self.status, self.headers = mode, status, headers
        self.requests: list[dict] = []
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self):
        while not self._stop.is_set():
            try:
                conn, _ = self.sock.accept()
            except OSError:
                continue
            record = {"line": "", "credentials": False, "tls": False}
            self.requests.append(record)
            with conn:
                if self.mode == "close":
                    continue
                self._answer(conn, record)

    def _answer(self, conn, record):
        conn.settimeout(2)
        data = b""
        try:
            while b"\r\n\r\n" not in data:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                data += chunk
                if data[:1] == b"\x16":  # TLS ClientHello：不是明文 HTTP，记录后关闭
                    record["tls"] = True
                    return
        except OSError:
            return
        lines = data.split(b"\r\n\r\n", 1)[0].decode("latin-1").split("\r\n")
        record["line"] = lines[0]
        record["credentials"] = any(
            line.lower().startswith(("authorization:", "apikey:")) for line in lines[1:]
        )
        if lines[0].startswith("CONNECT"):
            status, body = 403, b""
        else:
            status = self.status
            body = b'{"id": "%s", "access_token": "t"}' % str(uuid4()).encode()
        extra = "".join(f"{k}: {v}\r\n" for k, v in self.headers)
        try:
            conn.sendall(
                f"HTTP/1.1 {status} X\r\nContent-Type: application/json\r\n{extra}"
                f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode()
                + body
            )
        except OSError:
            pass

    def close(self):
        self._stop.set()
        self._thread.join(timeout=2)
        self.sock.close()


@contextmanager
def listening(*args, **kwargs):
    try:
        listener = Listener(*args, **kwargs)
    except OSError as error:
        pytest.skip(f"cannot listen on {args or kwargs}: {error}")
    try:
        yield listener
    finally:
        listener.close()


def settings_for(supabase_url: str, dsn: str = LOCAL_DSN) -> SimpleNamespace:
    """``Settings`` 的最小替身：只带测试工具用到的字段。"""
    return SimpleNamespace(
        supabase_url=supabase_url,
        migration_database_url=SecretStr(dsn.replace("postgresql://", "postgresql+psycopg://")),
        database_url=SecretStr(dsn.replace("postgresql://", "postgresql+asyncpg://")),
    )


def cleanup_cli():
    import cleanup_test_users

    return cleanup_test_users


@pytest.fixture
def stack(monkeypatch):
    """替换 ``supabase status``：``stack(api_url=..., db_url=...)`` 设定“正在运行的本机栈”。

    修复前后读取状态的位置不同（修复后在 local_stack 模块并带缓存），这里都替换。
    """

    def configure(api_url: str, db_url: str = LOCAL_DSN) -> dict:
        status = {
            "API_URL": api_url,
            "DB_URL": db_url,
            "ANON_KEY": "anon",
            "SERVICE_ROLE_KEY": FAKE_KEY,
        }
        modules = [team_support, cleanup_cli(), sys.modules.get("local_stack")]
        for module in filter(None, modules):
            monkeypatch.setattr(module, "local_supabase_status", lambda: status, raising=False)
            cached = getattr(module, "stack_status", None)
            if cached is not None and hasattr(cached, "cache_clear"):
                cached.cache_clear()
                monkeypatch.setattr(module, "stack_status", lambda: status)
        return status

    return configure


def run_ignoring_errors(call) -> BaseException | None:
    """被测代码连到“只会关闭连接”的假服务时一定报错；这些测试只关心连接到了哪里。"""
    try:
        call()
    except BaseException as error:  # noqa: BLE001
        return error
    return None


def run_cli(settings) -> tuple[int | None, BaseException | None]:
    cli = cleanup_cli()
    cli.Settings = lambda: settings
    try:
        return cli.main([str(uuid4())]), None
    except BaseException as error:  # noqa: BLE001
        return None, error


@pytest.fixture(autouse=True)
def restore_cli_settings():
    cli = cleanup_cli()
    original = cli.Settings
    yield
    cli.Settings = original


# ---- 验收 1/9：PG* 不能改变数据库目标


def db_targets(settings, auth_url):
    return {
        "as_admin": lambda: as_admin(settings).__enter__(),
        "as_user": lambda: as_user(settings, None).__enter__(),
        "delete_test_users": lambda: delete_test_users(
            team_support.admin_url(settings), auth_url, {}, [str(uuid4())]
        ),
        "cleanup_cli": lambda: run_cli(settings),
    }


@pytest.mark.parametrize("target", ["as_admin", "as_user", "delete_test_users", "cleanup_cli"])
def test_pg_env_cannot_redirect_db_connection(monkeypatch, capfd, stack, target):
    """连接串指向 127.0.0.1:P（“本机栈”），PGHOST/PGHOSTADDR 指向 127.0.0.2:P（诱饵），PGPORT 写错。

    修复前：libpq 采用 PGHOSTADDR，连接到了诱饵。修复后：连接到 127.0.0.1:P，诱饵 0 个连接，
    stderr 有一行提示忽略了哪些变量。两个监听器都只接受连接就关闭，所以被测代码随后报连接错误。
    """
    with (
        listening("127.0.0.1", mode="close") as real,
        listening("127.0.0.2", port=real.port, mode="close") as decoy,
    ):
        dsn = f"postgresql://postgres:x@127.0.0.1:{real.port}/postgres"
        auth_url = f"http://127.0.0.1:{free_port()}"
        stack(api_url=auth_url, db_url=dsn)
        settings = settings_for(auth_url, dsn)
        monkeypatch.setenv("PGHOST", "127.0.0.2")
        monkeypatch.setenv("PGHOSTADDR", "127.0.0.2")
        monkeypatch.setenv("PGPORT", str(free_port()))
        run_ignoring_errors(db_targets(settings, auth_url + "/auth/v1")[target])
    assert decoy.requests == [], "PG* 环境变量把数据库连接改到了别处"
    assert real.requests, "没有连到连接串里的本机数据库"
    err = capfd.readouterr().err
    assert all(name in err for name in ("PGHOST", "PGHOSTADDR", "PGPORT")), err


# ---- 验收 2：PGSERVICE/PGSERVICEFILE 直接拒绝


@pytest.mark.parametrize("name", ["PGSERVICE", "PGSERVICEFILE"])
def test_pg_service_env_refuses_before_connecting(monkeypatch, tmp_path, db_calls, stack, name):
    auth_url = f"http://127.0.0.1:{free_port()}"
    stack(api_url=auth_url)
    value = str(tmp_path / "pg_service.conf") if name == "PGSERVICEFILE" else "elsewhere"
    monkeypatch.setenv(name, value)
    with pytest.raises(CleanupRefused, match=name):
        delete_test_users(LOCAL_DSN, auth_url + "/auth/v1", {}, [str(uuid4())])
    code, error = run_cli(settings_for(auth_url))
    assert (code, error) == (1, None)
    for helper in (
        lambda: as_admin(settings_for(auth_url)),
        lambda: as_user(settings_for(auth_url), None),
    ):
        with pytest.raises(CleanupRefused, match=name), helper():
            pass
    assert db_calls == [], "设置了 PGSERVICE/PGSERVICEFILE 仍然连接了数据库"


# ---- 验收 6/9：代理变量不能接走 Auth 请求


def auth_targets(auth_url: str):
    settings = settings_for(auth_url)
    headers = {"apikey": FAKE_KEY, "Authorization": "Bearer " + FAKE_KEY}

    def local_auth():
        auth = LocalAuth(settings)
        try:
            auth.create_user("proxy")
        finally:
            auth.client.close()

    return {
        "delete_test_users": lambda: delete_test_users(
            LOCAL_DSN, auth_url + "/auth/v1", headers, [str(uuid4())]
        ),
        "LocalAuth": local_auth,
        "cleanup_cli": lambda: run_cli(settings),
    }


@pytest.mark.parametrize("target", ["delete_test_users", "LocalAuth", "cleanup_cli"])
@pytest.mark.parametrize("name", PROXY_VARS)
def test_proxy_env_cannot_route_auth_requests(monkeypatch, db_calls, stack, name, target):
    """代理变量指向回环上的假代理；Auth 是另一个回环端口上的桩。

    修复前：请求（带 service role key）交给了代理。修复后：代理 0 个连接，请求直接到达 Auth 桩。
    HTTPS_PROXY 只对 https 地址生效，所以那两种情况用 https 地址：桩不懂 TLS，只记录收到了
    TLS 握手（请求因此失败，这里不关心）。
    """
    scheme = "https" if name.lower() == "https_proxy" else "http"
    with listening() as proxy, listening() as auth:
        monkeypatch.setenv(name, f"http://127.0.0.1:{proxy.port}")
        auth_url = f"{scheme}://127.0.0.1:{auth.port}"
        stack(api_url=auth_url)
        run_ignoring_errors(auth_targets(auth_url)[target])
    assert proxy.requests == [], f"请求经代理发出了：{proxy.requests}"
    assert auth.requests, "请求没有到达本机 Auth"
    if scheme == "http":
        assert all(r["credentials"] for r in auth.requests if r["line"])
    else:
        assert any(r["tls"] for r in auth.requests)


# ---- CLI 子进程：不带代理变量，关闭遥测


STATUS_JSON = json.dumps({"API_URL": "http://127.0.0.1:54321", "DB_URL": LOCAL_DSN})


def test_supabase_status_runs_cli_without_proxy_and_telemetry(monkeypatch):
    """``supabase status`` 子进程不继承代理变量，并关闭 CLI 遥测（否则遥测经代理发往 PostHog）。"""
    import local_stack

    seen: dict = {}

    def fake_run(command, **kwargs):
        seen.update(kwargs)
        return SimpleNamespace(returncode=0, stdout=STATUS_JSON, stderr="")

    monkeypatch.setattr(local_stack.subprocess, "run", fake_run)
    for name in PROXY_VARS:
        monkeypatch.setenv(name, "http://127.0.0.1:9")
    assert local_stack.local_supabase_status()["API_URL"] == "http://127.0.0.1:54321"
    env = seen["env"]
    assert not [key for key in env if key.lower() in ("http_proxy", "https_proxy", "all_proxy")]
    assert env["SUPABASE_TELEMETRY_DISABLED"] == "1" and env["DO_NOT_TRACK"] == "1"


# ---- 验收 1：本地 Supabase 上的真实连接


@pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Requires explicit local integration opt-in"
)
@pytest.mark.parametrize(
    "env",
    [
        {"PGHOST": "192.0.2.1"},
        {"PGHOSTADDR": "192.0.2.1"},
        {"PGPORT": "1"},
        {"PGHOST": "192.0.2.1", "PGHOSTADDR": "192.0.2.1", "PGPORT": "1"},
    ],
    ids=["PGHOST", "PGHOSTADDR", "PGPORT", "all"],
)
def test_pg_env_ignored_against_local_stack(monkeypatch, capfd, env):
    """PG* 指向 192.0.2.1（TEST-NET-1）或错误端口时，仍连到本机栈。

    驱动报告的对端必须是回环地址和预期端口。
    """
    from app.shared.infrastructure.config import Settings

    settings = Settings()
    expected = team_support.require_local_dsn(team_support.admin_url(settings))["port"]
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    for helper in (lambda: as_admin(settings), lambda: as_user(settings, None)):
        with helper() as conn:
            assert ip_address(conn.info.hostaddr).is_loopback
            assert conn.info.port == expected
            assert conn.execute("SELECT 1 AS one").fetchone()["one"] == 1
    err = capfd.readouterr().err
    assert all(name in err for name in env), err


# ---- 验收 3：连接串本身不明确，连接前拒绝


@pytest.mark.parametrize(
    "dsn",
    [
        "postgresql://postgres:x@127.0.0.1:54322/postgres?host=db.example.com",
        "postgresql://postgres:x@127.0.0.1:54322/postgres?hostaddr=127.0.0.1",
        "postgresql://postgres:x@127.0.0.1:54322/postgres?hostaddr=10.0.0.5",
        "service=prod",
        "postgresql://postgres:x@127.0.0.1:54322,127.0.0.1:54322/postgres",
        "postgresql:///postgres",
        "dbname=postgres port=54322",
        "postgresql://postgres@%2Ftmp:54322/postgres",
        "host=/var/run/postgresql port=54322 dbname=postgres",
    ],
    ids=[
        "?host",
        "?hostaddr-loopback",
        "?hostaddr",
        "service",
        "two-hosts",
        "no-host-url",
        "no-host-kv",
        "socket-url",
        "socket-kv",
    ],
)
def test_ambiguous_dsn_refused_before_connecting(db_calls, stack, dsn):
    stack(api_url="http://127.0.0.1:54321")
    from local_stack import connect_local

    with pytest.raises(CleanupRefused):
        connect_local(dsn)
    with pytest.raises(CleanupRefused):
        delete_test_users(dsn, "http://127.0.0.1:54321/auth/v1", {}, [str(uuid4())])
    assert db_calls == []


# ---- 验收 4：驱动报告的对端不是本机


@pytest.mark.parametrize(
    ("hostaddr", "port"),
    [("203.0.113.10", STACK_DB_PORT), ("127.0.0.1", 5432), ("", STACK_DB_PORT), (None, None)],
    ids=["non-loopback", "wrong-port", "empty", "unknown"],
)
def test_unexpected_peer_refused_before_any_statement(monkeypatch, stack, hostaddr, port):
    stack(api_url="http://127.0.0.1:54321")
    fake = FakeConnection(hostaddr=hostaddr, port=port)
    monkeypatch.setattr(psycopg, "connect", lambda *a, **k: fake)
    with pytest.raises(CleanupRefused, match="对端"):
        with as_admin(settings_for("http://127.0.0.1:54321")):
            pass
    assert fake.statements == [] and fake.closed


def test_connect_passes_only_explicit_loopback_parameters(db_calls, stack):
    """libpq 只对没给的参数读环境变量：host、hostaddr、port 必须都显式给出。

    连接串里的其他参数（sslmode、options 等）不传给 libpq。
    """
    stack(api_url="http://127.0.0.1:54321")
    with as_admin(
        settings_for("http://127.0.0.1:54321", LOCAL_DSN + "?sslmode=disable&options=-c")
    ):
        pass
    ((args, kwargs),) = db_calls
    assert args == ()
    assert {k: kwargs[k] for k in ("host", "hostaddr", "port")} == {
        "host": "127.0.0.1",
        "hostaddr": "127.0.0.1",
        "port": STACK_DB_PORT,
    }
    assert "sslmode" not in kwargs and "options" not in kwargs and "service" not in kwargs


# ---- 验收 5：端口与正在运行的栈不一致


@pytest.mark.parametrize(
    "dsn",
    [
        "postgresql://postgres:x@127.0.0.1:54399/postgres",
        "postgresql://postgres:x@[::1]:54322/postgres",
    ],
    ids=["other-port", "other-loopback-host"],
)
def test_dsn_not_matching_running_stack_refused(db_calls, stack, dsn):
    stack(api_url="http://127.0.0.1:54321")
    with pytest.raises(CleanupRefused, match="DB_URL"):
        delete_test_users(dsn, "http://127.0.0.1:54321/auth/v1", {}, [str(uuid4())])
    with pytest.raises(CleanupRefused, match="DB_URL"):
        with as_admin(settings_for("http://127.0.0.1:54321", dsn)):
            pass
    assert db_calls == []


# ---- 验收 7：HTTP 地址不是字面回环地址


@pytest.mark.parametrize(
    "host_part",
    [
        "localhost",
        "10.0.0.5",
        "127.0.0.1.evil.test",
        "user@127.0.0.1",
        "user:pw@127.0.0.1",
        "evil.test@127.0.0.1",
        "127.0.0.1@evil.test",
    ],
)
def test_non_literal_loopback_auth_url_refused_without_request(db_calls, stack, host_part):
    with listening() as auth:
        url = f"http://{host_part}:{auth.port}"
        stack(api_url=f"http://127.0.0.1:{auth.port}")
        with pytest.raises(CleanupRefused):
            delete_test_users(LOCAL_DSN, url + "/auth/v1", {"apikey": FAKE_KEY}, [str(uuid4())])
        with pytest.raises(CleanupRefused):
            LocalAuth(settings_for(url))
        code, error = run_cli(settings_for(url))
    assert (code, error) == (1, None)
    assert auth.requests == [] and db_calls == []


def test_auth_url_not_matching_running_stack_refused(db_calls, stack):
    with listening() as auth, listening() as other:
        stack(api_url=f"http://127.0.0.1:{other.port}")
        url = f"http://127.0.0.1:{auth.port}/auth/v1"
        with pytest.raises(CleanupRefused, match="API_URL"):
            delete_test_users(LOCAL_DSN, url, {"apikey": FAKE_KEY}, [str(uuid4())])
    assert auth.requests == [] and other.requests == [] and db_calls == []


def test_ipv6_loopback_auth_url_accepted(db_calls, stack):
    with listening("::1") as auth:
        url = f"http://[::1]:{auth.port}"
        stack(api_url=url)
        delete_test_users(LOCAL_DSN, url + "/auth/v1", {"apikey": FAKE_KEY}, [str(uuid4())])
    assert [r["line"].split(" ")[0] for r in auth.requests] == ["DELETE"]


# ---- 验收 8：3xx 不跟随，清理失败


@pytest.mark.parametrize("status", [301, 302, 307, 308])
def test_redirect_not_followed_and_fails(db_calls, stack, status):
    with listening("127.0.0.2") as elsewhere:
        location = f"http://127.0.0.2:{elsewhere.port}/auth/v1/admin/users/x"
        with listening(status=status, headers=[("Location", location)]) as auth:
            url = f"http://127.0.0.1:{auth.port}"
            stack(api_url=url)
            with pytest.raises(CleanupRefused, match="重定向"):
                delete_test_users(LOCAL_DSN, url + "/auth/v1", {"apikey": FAKE_KEY}, [str(uuid4())])
            code, error = run_cli(settings_for(url))
    assert (code, error) == (1, None)
    assert len(auth.requests) == 2 and elsewhere.requests == []


@pytest.mark.parametrize("option", ["sslmode", "options", "host", "hostaddr", "service"])
def test_connect_local_accepts_only_psycopg_options(db_calls, option):
    """关键字参数只放行 row_factory、autocommit、prepare_threshold、cursor_factory。"""
    from local_stack import connect_local

    with pytest.raises(TypeError, match=option):
        connect_local(LOCAL_DSN, **{option: "x"})
    assert db_calls == []


# ---- EA-SEC-05 后续：reset-app-schema.py（DROP SCHEMA）和 configure-local.py（建角色）


def load_script(filename: str):
    """按文件名加载 scripts/ 下带连字符的脚本模块（不执行 main）。"""
    path = Path(__file__).resolve().parents[2] / "scripts" / filename
    spec = importlib.util.spec_from_file_location(filename.replace("-", "_")[:-3], path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def set_pg_case(monkeypatch, tmp_path, case: str, other_port: int) -> None:
    if case in ("PGHOSTADDR", "PGHOST"):
        monkeypatch.setenv(case, "127.0.0.2")
    elif case == "PGPORT":
        monkeypatch.setenv("PGPORT", str(other_port))
    elif case == "PGSERVICEFILE":
        monkeypatch.setenv("PGSERVICEFILE", str(tmp_path / "pg_service.conf"))
    else:
        monkeypatch.setenv("PGSERVICE", "elsewhere")


def run_reset(monkeypatch, dsn: str, port: int) -> BaseException | None:
    reset = load_script("reset-app-schema.py")
    monkeypatch.setattr(reset, "supabase_status", lambda: {"DB_URL": dsn})
    monkeypatch.setattr(reset, "DEV_DB_PORT", port)
    monkeypatch.setattr(reset, "apply_migrations", lambda *a, **k: pytest.fail("migrated"))
    monkeypatch.setattr(sys, "argv", ["reset-app-schema.py", "--yes"])
    return run_ignoring_errors(reset.main)


def run_configure(monkeypatch, tmp_path, dsn: str) -> BaseException | None:
    configure = load_script("configure-local.py")
    monkeypatch.setattr(configure, "ROOT", tmp_path)
    status = {"DB_URL": dsn, "API_URL": "http://127.0.0.1:54321", "ANON_KEY": "anon"}
    monkeypatch.setattr(configure, "supabase_status", lambda: status)
    monkeypatch.setattr(configure, "apply_migrations", lambda *a, **k: pytest.fail("migrated"))
    return run_ignoring_errors(configure.main)


PG_CASES = ["PGHOSTADDR", "PGHOST", "PGPORT", "PGSERVICE", "PGSERVICEFILE"]


@pytest.mark.parametrize("case", PG_CASES)
@pytest.mark.parametrize("script", ["reset-app-schema", "configure-local"])
def test_local_scripts_are_pinned_or_refused_under_pg_env(monkeypatch, tmp_path, script, case):
    """PGHOST/PGHOSTADDR/PGPORT：连接仍到连接串里的 127.0.0.1:P（诱饵 0）；PGSERVICE/PGSERVICEFILE：
    连接之前拒绝。假数据库只接受连接就关闭，所以脚本随后报连接错误，不会执行 DROP 或写配置文件。"""
    with (
        listening("127.0.0.1", mode="close") as real,
        listening("127.0.0.2", port=real.port, mode="close") as decoy,
        listening("127.0.0.1", mode="close") as decoy_port,
    ):
        dsn = f"postgresql://postgres:x@127.0.0.1:{real.port}/postgres"
        set_pg_case(monkeypatch, tmp_path, case, decoy_port.port)
        if script == "reset-app-schema":
            error = run_reset(monkeypatch, dsn, real.port)
        else:
            error = run_configure(monkeypatch, tmp_path, dsn)
    assert decoy.requests == [] and decoy_port.requests == [], f"{case} 改变了 {script} 的目标"
    if case.startswith("PGSERVICE"):
        assert isinstance(error, CleanupRefused) and real.requests == [], error
    else:
        assert real.requests and isinstance(error, psycopg.OperationalError), error
    assert not (tmp_path / "backend/.env").exists()


@pytest.mark.parametrize("script", ["reset-app-schema", "configure-local"])
def test_local_scripts_refuse_localhost_database(monkeypatch, tmp_path, db_calls, script):
    """数据库主机只接受字面回环地址：localhost 要经过名称解析，拒绝，不连接。"""
    dsn = "postgresql://postgres:x@localhost:54322/postgres"
    if script == "reset-app-schema":
        error = run_reset(monkeypatch, dsn, 54322)
    else:
        error = run_configure(monkeypatch, tmp_path, dsn)
    assert isinstance(error, CleanupRefused) and db_calls == [], error


def test_configure_local_refuses_existing_localhost_config(monkeypatch, tmp_path, db_calls):
    (tmp_path / "backend").mkdir()
    (tmp_path / "backend/.env").write_text(
        'DATABASE_URL="postgresql+asyncpg://app_runtime:pw@localhost:54322/postgres"\n',
        encoding="utf-8",
    )
    error = run_configure(monkeypatch, tmp_path, LOCAL_DSN)
    assert isinstance(error, RuntimeError) and "not local" in str(error)
    assert db_calls == []


@pytest.mark.parametrize("case", ["PGHOSTADDR", "PGOPTIONS", "pgsslmode", "PGSERVICE"])
def test_alembic_child_env_drops_every_pg_variable(monkeypatch, case):
    """按前缀去掉所有 PG 开头的变量（含 PGOPTIONS、小写形式），迁移连接串显式写入。"""
    from local_stack import alembic_child_env

    monkeypatch.setenv(case, "x")
    monkeypatch.setenv("migration_database_url", "postgresql+psycopg://u:p@10.0.0.5:5432/db")
    url = "postgresql+psycopg://postgres:x@127.0.0.1:54322/postgres"
    env = alembic_child_env(url, {"PGHOST": "10.0.0.5", "OTHER": "kept"})
    assert not [key for key in env if key.upper().startswith("PG")]
    assert [key for key in env if key.upper() == "MIGRATION_DATABASE_URL"] == [
        "MIGRATION_DATABASE_URL"
    ]
    assert env["MIGRATION_DATABASE_URL"] == url and env["OTHER"] == "kept"


@pytest.mark.parametrize(
    "url",
    [
        "postgresql+psycopg://postgres:x@localhost:54322/postgres",
        "postgresql+psycopg://postgres:x@10.0.0.5:54322/postgres",
        "postgresql+psycopg://postgres:x@127.0.0.1/postgres",
        "postgresql+psycopg://postgres:x@127.0.0.1:54322/postgres?hostaddr=10.0.0.5",
    ],
)
def test_alembic_child_env_refuses_non_literal_loopback(url):
    from local_stack import alembic_child_env

    with pytest.raises(CleanupRefused):
        alembic_child_env(url)
