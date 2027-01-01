"""``scripts/delete-user.py`` 和迁移 tb0014 的测试（EA-CLOUD-05，ADR 0014“删除用户”）。

- 单元测试（不需要数据库）：命令行只接受一个账号、不回显不认识的参数；三个环境变量只从环境读，
  缺失时只报变量名；Supabase 地址和 PG* 变量的检查；密钥不进 ``repr`` 和报错。
- 集成测试（``TEST_LOCAL_SUPABASE=1``，由 ``npm run test:integration`` 开启）：在一次性的本机
  测试栈上，把脚本当成真正的命令行程序运行（子进程、环境变量、标准输入），再从三处核对结果：
  数据库（迁移角色直接查）、认证服务（管理接口）、应用接口（同事看到的客户和录入人）。

为什么用子进程而不是直接调用函数：验收的是“操作人在终端里运行这条命令会发生什么”，
包括密钥只从环境变量进来、确认要再打一遍、退出码。子进程里用的数据库连接和密钥都是本机测试栈
自己的（``run_script`` 先核对地址是本机回环地址，再启动子进程）。

每次运行都把代理变量指向一个只计数的假代理（``decoy``）：脚本要是读了代理变量，请求会发到
假代理、失败，而且计数不为 0（EA-SEC-07）。

.NET 类比：相当于对一个控制台工具做端到端测试（``Process.Start`` + 重定向标准输入输出），
而不是只测它内部的类。
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import select
import signal
import socket
import socketserver
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from fastapi.testclient import TestClient
from local_stack import connect_local, local_http_client, require_local_dsn, require_local_url
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from tcp_forwarder import Forwarder
from team_support import Api, World, admin_url, as_admin, runtime_url, stack_status
from test_lead_contracts import sample_fields
from test_team_structure import alembic_upgrade, load_migration, stamp
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1
from app.shared.infrastructure.role_check import EXPECTED_SCHEMA_REVISION

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/delete-user.py"
_spec = importlib.util.spec_from_file_location("delete_user", SCRIPT)
delete_user = importlib.util.module_from_spec(_spec)
sys.modules["delete_user"] = delete_user  # dataclass 解析类型标注时要能按模块名找到它
_spec.loader.exec_module(delete_user)

TB0014 = load_migration("tb0014_deleted_user_display_name")
DELETED_NAME = "已删除的用户"
FAKE_KEY = "fake-service-role-key-do-not-print"
REF = "abcdefghijklmnopqrst"  # 虚构的项目编号
OTHER_REF = "tsrqponmlkjihgfedcba"
FAKE_DSN = f"postgresql+psycopg://postgres:p%40ss-secret@db.{REF}.supabase.co:5432/postgres"
LOOPBACK_DSN = "postgresql+psycopg://postgres:postgres@127.0.0.1:55822/postgres"
USER = "11111111-1111-4111-8111-111111111111"
PROXY_VARIABLES = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY")

integration = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")


# ---------------------------------------------------------------- 单元测试：参数


def test_arguments_default_to_preview_and_take_one_account():
    request = delete_user.parse_arguments(["--user-id", USER, "--email", " A@Example.test "])
    assert (request.user_id, request.email) == (UUID(USER), "A@Example.test")
    assert not request.execute and not request.verify and request.deleted_team_id is None
    assert delete_user.parse_arguments(["--user-id", USER, "--email", "a@b.c", "--execute"]).execute
    verify = delete_user.parse_arguments(
        ["--user-id", USER, "--email", "a@b.c", "--verify", "--deleted-team-id", USER]
    )
    assert verify.verify and verify.deleted_team_id == UUID(USER)


@pytest.mark.parametrize(
    "argv",
    [
        ["--email", "a@b.c"],  # 只给邮箱
        ["--user-id", USER],  # 只给编号
        ["--user-id", USER, "--user-id", USER, "--email", "a@b.c"],  # 两个编号
        ["--user-id", USER, "--email", "a@b.c", "--email", "d@e.f"],  # 两个邮箱
        ["--user-id", USER, "--email", "a@b.c", "--execute", "--verify"],
        ["--user", USER, "--email", "a@b.c"],  # 不接受缩写
        ["--user-id", "not-a-uuid", "--email", "a@b.c"],
        ["--user-id", USER, "--email", "a@b.c,d@e.f"],  # 名单
        ["--user-id", USER, "--email", "*@example.test"],  # 通配
        ["--user-id", USER, "--email", "%@example.test"],
        ["--user-id", USER, "--email", "a b@example.test"],
        ["--user-id", USER, "--email", "no-at-sign"],
        ["--user-id", USER, "--email", "a@b.c", "--deleted-team-id", USER],  # 只能配 --verify
        ["--user-id", USER, "--email", "a@b.c", "--verify", "--deleted-team-id", "x"],
    ],
)
def test_arguments_rejected_as_usage_errors(argv):
    with pytest.raises(delete_user.UsageError):
        delete_user.parse_arguments(argv)


def test_unknown_arguments_are_not_echoed(capsys):
    """有人误把密钥当参数传进来时，报错里不能带出它的值。"""
    argv = ["--user-id", USER, "--email", "a@b.c", "--service-role-key", FAKE_KEY, "other@x.y"]
    with pytest.raises(delete_user.UsageError) as refused:
        delete_user.parse_arguments(argv)
    output = capsys.readouterr()
    assert FAKE_KEY not in str(refused.value) + output.out + output.err
    assert "other@x.y" not in str(refused.value)
    assert delete_user.main(argv) == delete_user.EXIT_USAGE
    output = capsys.readouterr()
    assert FAKE_KEY not in output.out + output.err
    # argparse 自己的报错会引用 ``--execute=<值>`` 里的值，也不能带出来。
    for flag in ("--execute", "--verify"):
        argv = ["--user-id", USER, "--email", "a@b.c", f"{flag}={FAKE_KEY}"]
        assert delete_user.main(argv) == delete_user.EXIT_USAGE
        output = capsys.readouterr()
        assert FAKE_KEY not in output.out + output.err


# ---------------------------------------------------------------- 单元测试：环境变量


def environment(**changes) -> dict[str, str]:
    base = {
        "MIGRATION_DATABASE_URL": FAKE_DSN,
        "SUPABASE_URL": f"https://{REF}.supabase.co",
        "SUPABASE_SERVICE_ROLE_KEY": FAKE_KEY,
    }
    return {key: value for key, value in {**base, **changes}.items() if value is not None}


def test_configuration_comes_from_the_environment_only_and_hides_values():
    config = delete_user.read_config(environment(SUPABASE_URL=f"https://{REF}.supabase.co/"))
    assert config.supabase_url == f"https://{REF}.supabase.co"
    assert config.database_url.password == "p@ss-secret" and config.database_url.port == 5432
    assert repr(config) == "Config()"


@pytest.mark.parametrize(
    "name", ["MIGRATION_DATABASE_URL", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"]
)
def test_missing_variable_is_named_without_showing_the_others(name):
    with pytest.raises(delete_user.UsageError) as refused:
        delete_user.read_config(environment(**{name: None}))
    message = str(refused.value)
    assert name in message and FAKE_KEY not in message and "p%40ss" not in message


@pytest.mark.parametrize(
    "changes",
    [
        {"SUPABASE_URL": f"http://{REF}.supabase.co"},  # 远端主机不能用明文 http
        {"SUPABASE_URL": f"https://user:pw@{REF}.supabase.co"},
        {"SUPABASE_URL": f"https://{REF}.supabase.co/auth/v1"},
        {"SUPABASE_URL": f"https://{REF}.supabase.co?x=1"},
        {"SUPABASE_URL": f"ftp://{REF}.supabase.co"},
        {"MIGRATION_DATABASE_URL": FAKE_DSN.replace("postgresql+psycopg", "mysql")},
        {"MIGRATION_DATABASE_URL": "postgresql+psycopg:///postgres"},  # 没写主机
        {"MIGRATION_DATABASE_URL": "not a url"},
        {"MIGRATION_DATABASE_URL": FAKE_DSN.replace(":5432", "")},  # 没写端口：libpq 会读 PGPORT
        # 查询参数能把连接带到别的主机，项目编号就白核对了。
        {"MIGRATION_DATABASE_URL": FAKE_DSN + "?host=10.0.0.5"},
        {"MIGRATION_DATABASE_URL": FAKE_DSN + "?service=prod"},
        {"MIGRATION_DATABASE_URL": FAKE_DSN + "?options=-csearch_path%3Dx"},
        {"PGHOSTADDR": "10.0.0.5"},  # libpq 会用它改写连接串里写明的主机
        {"PGSERVICE": "prod"},
        {"PGSERVICEFILE": "/tmp/pg_service.conf"},
    ],
)
def test_unsafe_configuration_is_refused_without_showing_values(changes):
    with pytest.raises(delete_user.UsageError) as refused:
        delete_user.read_config(environment(**changes))
    message = str(refused.value)
    assert FAKE_KEY not in message and "p%40ss" not in message and "pw@" not in message


@pytest.mark.parametrize("value", [f"reference={OTHER_REF}", "-c session_replication_role=replica"])
def test_pgoptions_is_refused_like_options_in_the_connection_string(value, monkeypatch, capsys):
    """libpq 把 PGOPTIONS 原样发给服务器；它和 ``?options=`` 一样要在连接之前拒绝。"""
    # 地址都是本机的关闭端口：就算这道检查被拿掉，脚本也不会去查或连接外面的主机。
    local = environment(
        MIGRATION_DATABASE_URL=dsn_with(port="1"), SUPABASE_URL="http://127.0.0.1:1"
    )
    for name, setting in {**local, "PGOPTIONS": value}.items():
        monkeypatch.setenv(name, setting)
    argv = ["--user-id", USER, "--email", "a@b.c"]
    assert delete_user.main(argv) == delete_user.EXIT_USAGE
    output = capsys.readouterr()
    assert "PGOPTIONS" in output.err and value not in output.out + output.err


@pytest.mark.parametrize("url", ["http://127.0.0.1:55821", "http://[::1]:55821"])
def test_plain_http_is_allowed_for_loopback_only(url):
    config = environment(SUPABASE_URL=url, MIGRATION_DATABASE_URL=LOOPBACK_DSN)
    assert delete_user.read_config(config).supabase_url == url


def pooler(ref: str, port: int = 5432, host: str = "aws-0-eu-west-3.pooler.supabase.com") -> str:
    return f"postgresql+psycopg://postgres.{ref}:pw@{host}:{port}/postgres"


@pytest.mark.parametrize(
    "dsn",
    [
        FAKE_DSN,  # 直连
        FAKE_DSN.replace(":5432", ":6543"),  # 专用连接池，和直连同一个主机名
        FAKE_DSN + "?sslmode=require",
        pooler(REF),
        pooler(REF, 6543),
    ],
)
def test_same_project_is_recognised_in_every_connection_string_form(dsn):
    delete_user.read_config(environment(MIGRATION_DATABASE_URL=dsn))


@pytest.mark.parametrize(
    "changes",
    [
        {"SUPABASE_URL": f"https://{OTHER_REF}.supabase.co"},
        {"MIGRATION_DATABASE_URL": pooler(OTHER_REF)},
        # 认不出来也拒绝：连接池用户名没带编号、自定义域名、相似的域名、别的主机。
        {"MIGRATION_DATABASE_URL": pooler(REF).replace(f"postgres.{REF}", "postgres")},
        {"MIGRATION_DATABASE_URL": pooler(REF, host="pooler.supabase.com.example.test")},
        {"MIGRATION_DATABASE_URL": FAKE_DSN.replace(".supabase.co", ".supabase.co.example.test")},
        {"MIGRATION_DATABASE_URL": "postgresql+psycopg://postgres:pw@10.0.0.5:5432/postgres"},
        {"SUPABASE_URL": "https://auth.example.test"},
        {"SUPABASE_URL": f"https://x.{REF}.supabase.co"},
        # 一个本机、一个远端；localhost 不算字面的回环地址。
        {"MIGRATION_DATABASE_URL": LOOPBACK_DSN},
        {"SUPABASE_URL": "http://127.0.0.1:55821"},
        {
            "MIGRATION_DATABASE_URL": LOOPBACK_DSN.replace("127.0.0.1", "localhost"),
            "SUPABASE_URL": "http://127.0.0.1:55821",
        },
    ],
)
def test_different_or_unrecognised_projects_are_refused(changes):
    """数据库和认证服务不是同一个项目，或认不出来：连接任何地方之前就拒绝。"""
    with pytest.raises(delete_user.UsageError) as refused:
        delete_user.read_config(environment(**changes))
    assert REF not in str(refused.value) and OTHER_REF not in str(refused.value)


# QA EA-QA-45 附录 A 的写错的配置。每个假值里都带 ``FAKEpw`` 或 ``TAIL``，输出里一个都不能有。
LEAK_MARKS = ("FAKE", "TAIL", "MID", "secret")


def dsn_with(password: str = "FAKEpwTAILsecret", *, port="55822", query="", scheme=None) -> str:
    scheme = scheme or "postgresql+psycopg"
    return f"{scheme}://postgres:{password}@127.0.0.1:{port}/postgres{query}"


#: 不用连接就能判断写错了：退出码 2。
BAD_DATABASE_URLS = {
    "at": dsn_with("FAKEpw@TAILsecret"),
    "two-ats": dsn_with("FAKEpw@MID@TAILsecret"),
    "at-slash": dsn_with("FAKEpw@TAIL/secret"),
    "at-colon": dsn_with("FAKEpw@TAIL:secret"),
    "trailing-at": dsn_with("FAKEpwTAILsecret@"),
    "at-bracket": dsn_with("FAKEpw@[TAILsecret"),
    "at-fullwidth": dsn_with("FAKEpw@TAIL＃secret"),
    "port-text": dsn_with(port="abcTAIL"),
    "port-range": dsn_with(port="99999"),
    "port-zero": dsn_with(port="0"),
    "port-missing": dsn_with().replace(":55822", ""),
    "unknown-option": dsn_with(query="?nope=TAILsecret"),
    "password-option": dsn_with(query="?password=TAILsecret"),
    "mysql": dsn_with(scheme="mysql"),
    "quoted": f'"{dsn_with()}"',
    "is-the-key": "FAKE.TAIL.secret",
    "keyword-form": "host=127.0.0.1 port=55822 password=FAKEpwTAILsecret",
}
BAD_SUPABASE_URLS = {
    "fullwidth-credentials": "http://user:FAKE＃TAILsecret@127.0.0.1:55821",
    "brackets": "http://[FAKETAILsecret]:1",
    "unbalanced-bracket": "http://[FAKETAILsecret",
    "port-text": "http://127.0.0.1:FAKETAILsecret",
    "port-range": "http://127.0.0.1:99999",
    "credentials": "http://user:FAKETAILsecret@127.0.0.1:55821",
    "query": "http://127.0.0.1:55821?key=FAKETAILsecret",
    "fragment": "http://127.0.0.1:55821#FAKETAILsecret",
    "path": "http://127.0.0.1:55821/FAKETAILsecret",
    "is-the-key": "FAKE.TAIL.secret",
    "is-the-dsn": dsn_with(),
    "no-scheme": "127.0.0.1:55821",
    "space": "http://127.0.0.1 FAKETAILsecret:55821",
    "newline": "http://127.0.0.1:55821\nFAKETAILsecret",
    "tab": "http://127.0.0.1:55821\tFAKETAILsecret",
}
BAD_KEYS = {
    "quoted": '"FAKE.TAIL.secret"',
    "bearer": "Bearer FAKE.TAIL.secret",
    "is-the-dsn": dsn_with(),
    **{
        name: f"FAKE.TA{char}IL.secret"
        for name, char in (
            ("control", "\x01"),
            ("tab", "\t"),
            ("space", " "),
            ("newline", "\n"),
            ("return", "\r"),
            ("fullwidth", "＿"),
            ("zero-width", "\u200b"),
        )
    },
}
BAD_VALUES = [
    pytest.param(name, value, id=f"{name}-{label}")
    for name, group in (
        ("MIGRATION_DATABASE_URL", BAD_DATABASE_URLS),
        ("SUPABASE_URL", BAD_SUPABASE_URLS),
        ("SUPABASE_SERVICE_ROLE_KEY", BAD_KEYS),
    )
    for label, value in group.items()
]


@pytest.mark.parametrize(("name", "value"), BAD_VALUES)
def test_malformed_values_exit_2_and_leak_nothing(name, value, monkeypatch, capsys):
    """QA 附录 A：退出码 2，只写变量名；没有值的任何片段，也不说“已回滚”（还没连接过）。"""
    environment = {
        "MIGRATION_DATABASE_URL": LOOPBACK_DSN,
        "SUPABASE_URL": "http://127.0.0.1:55821",
        "SUPABASE_SERVICE_ROLE_KEY": "x.y.z",
        name: value,
    }
    for key, text in environment.items():
        monkeypatch.setenv(key, text)

    def unreachable(*_):
        raise AssertionError("配置不对时不能连接任何地方")

    monkeypatch.setattr(delete_user, "engine_for", unreachable)
    assert delete_user.main(["--user-id", USER, "--email", "a@b.c"]) == delete_user.EXIT_USAGE
    output = capsys.readouterr()
    assert output.out == "" and name in output.err and "回滚" not in output.err
    assert not [mark for mark in LEAK_MARKS if mark in output.err]
    if name == "MIGRATION_DATABASE_URL" and "?" not in value:
        assert "百分号编码" in output.err


def test_unexpected_errors_show_only_their_type(monkeypatch, capsys):
    """没预料到的异常：只打印类型，不打印原文（驱动的原文会带主机名和密码的片段）。"""
    for key, text in environment().items():
        monkeypatch.setenv(key, text)

    async def explode(*_):
        raise RuntimeError(f"boom {FAKE_DSN} {FAKE_KEY}")

    monkeypatch.setattr(delete_user, "run", explode)
    assert delete_user.main(["--user-id", USER, "--email", "a@b.c"]) == delete_user.EXIT_INCOMPLETE
    output = capsys.readouterr()
    assert output.err == "出错（RuntimeError）。什么都没改。\n" and output.out == ""


@pytest.mark.parametrize(
    ("query", "seconds"),
    [("", 15), ("?connect_timeout=5", 5), ("?connect_timeout=0", 15), ("?connect_timeout=900", 60)],
)
def test_connecting_always_has_a_limit(query, seconds):
    """连接串可以把建连上限调大（最多 60 秒），但不能取消它（libpq 里 0 是一直等）。"""
    assert delete_user.connect_limit(make_url(dsn_with(query=query))) == seconds


def test_database_that_never_answers_the_connection_is_reported(monkeypatch, capsys):
    """端口接受连接但不说话：到上限就停，说明是哪一步、什么都没改、可以重跑。不需要真实数据库。"""
    monkeypatch.setattr(delete_user, "CONNECT_SECONDS", 0.5)
    with Forwarder(mode="blackhole") as silent, silent.cut_after(10):
        local = environment(
            MIGRATION_DATABASE_URL=dsn_with(port=silent.port), SUPABASE_URL="http://127.0.0.1:1"
        )
        for name, setting in local.items():
            monkeypatch.setenv(name, setting)
        started = time.monotonic()
        code = delete_user.main(["--user-id", USER, "--email", "a@b.c"])
        waited = time.monotonic() - started
    assert code == delete_user.EXIT_INCOMPLETE and waited < 5
    output = capsys.readouterr()
    assert "超时" in output.err and "连接数据库" in output.err
    assert "什么都没改" in output.err and "原样再运行一次" in output.err  # 没拿过锁，不用等
    assert not [mark for mark in LEAK_MARKS if mark in output.err] and output.out == ""


@pytest.mark.skipif(sys.platform == "win32", reason="Windows 不能只给一个子进程发 Ctrl+C")
def test_ctrl_c_at_the_prompt_stops_at_once():
    """停在确认提示时按 Ctrl+C：不用再按回车就结束。

    asyncio 接管了 SIGINT（只取消任务，等下一个 await），而读标准输入是同步的，所以要单独处理。
    """
    code = (
        "import asyncio, runpy, sys\n"
        "script = runpy.run_path(sys.argv[1])\n"
        "async def ask(): script['confirm']('prompt:')\n"
        "try: asyncio.run(ask())\n"
        "except KeyboardInterrupt: sys.exit(7)\n"
    )
    process = subprocess.Popen(
        [sys.executable, "-c", code, str(SCRIPT)], stdin=subprocess.PIPE, stdout=subprocess.PIPE
    )
    try:
        assert process.stdout.read(7) == b"prompt:"
        time.sleep(0.2)
        process.send_signal(signal.SIGINT)
        assert process.wait(10) == 7
    finally:
        process.kill()
        process.communicate()


class Trickle(BaseHTTPRequestHandler):
    """认证服务一点一点地回答：每 0.1 秒一个字节，读超时永远不触发（QA EA-QA-50 E）。"""

    def log_message(self, *args):
        pass

    def answer(self):
        self.send_response(200)
        self.send_header("Content-Length", "1000")
        self.end_headers()
        try:
            for _ in range(200):
                self.wfile.write(b" ")
                time.sleep(0.1)
        except OSError:
            pass  # 脚本放弃了

    do_GET = do_DELETE = answer


@pytest.mark.parametrize(
    ("method", "text"), [("identity_of", "什么都没改"), ("soft_delete", "不确定做没做")]
)
def test_auth_answer_that_trickles_in_is_cut_off_at_the_deadline(method, text, monkeypatch):
    """每个认证请求有总时限，不只是“多久没收到数据”。查询超时什么都没改，删除超时不确定。"""
    monkeypatch.setattr(delete_user, "HTTP_TIMEOUT_SECONDS", 1)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Trickle)
    server.daemon_threads = True
    address = f"http://127.0.0.1:{server.server_port}"
    config = delete_user.Config(make_url(LOOPBACK_DSN), address, "x.y.z")

    async def ask():
        client = delete_user.OutboundHttp().async_client(delete_user.Purpose.AUTH, timeout=1)
        async with client:
            await getattr(delete_user.AuthAdmin(client, config), method)(UUID(USER))

    started = time.monotonic()
    with serving(server), pytest.raises(delete_user.Incomplete, match=text):
        delete_user.asyncio.run(ask())
    assert 1 <= time.monotonic() - started < 10


def test_names_are_shown_on_one_line_and_the_escape_is_reversible():
    assert delete_user.visible("法兰克福 团队 (A-1)") == "法兰克福 团队 (A-1)"
    assert delete_user.visible("甲\n会删团队：否") == "甲\\n会删团队：否"
    assert delete_user.visible("a\\nb") == "a\\\\nb"  # 名字里真的有反斜杠和 n，和换行不同
    hidden = "\r\t\x1b\x85\u200b\u202e\u2028\u3000"
    shown = delete_user.visible(hidden)
    assert shown == "\\u000d\\u0009\\u001b\\u0085\\u200b\\u202e\\u2028\\u3000"


def test_missing_environment_exits_with_usage_code(monkeypatch, capsys):
    for name in ("MIGRATION_DATABASE_URL", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"):
        monkeypatch.delenv(name, raising=False)
    assert delete_user.main(["--user-id", USER, "--email", "a@b.c"]) == delete_user.EXIT_USAGE
    assert "SUPABASE_SERVICE_ROLE_KEY" in capsys.readouterr().err


def test_identity_check_refuses_every_mismatch():
    """编号、邮箱、数据库、认证服务四者有一处对不上就拒绝；软删除后按哈希核对。"""
    request = delete_user.parse_arguments(["--user-id", USER, "--email", "Lena@Example.test"])
    born = datetime(2026, 12, 1, 8, 0, 0, 123456, tzinfo=UTC)

    def auth(email, created_at=born):
        return delete_user.AuthIdentity(email, created_at)

    live = delete_user.Account("lena@example.test", born, None, None, True, 1)
    delete_user.check_identity(request, live, auth("lena@example.test"))
    hashed = delete_user.obfuscated_email(UUID(USER), "lena@example.test")
    assert "@" not in hashed and len(hashed) == 43
    gone = delete_user.Account(hashed, born, None, datetime.now(UTC), False, 0)
    delete_user.check_identity(request, gone, auth(hashed))
    for account, identity in (
        (None, auth("lena@example.test")),  # 数据库里没有这个编号
        (live, None),  # 认证服务里没有这个编号
        (live, auth("other@example.test")),  # 两边不是同一个项目
        # 编号和邮箱都相同、建立时间不同：两个项目里各有一个这样的账号。
        (live, auth("lena@example.test", born.replace(microsecond=0))),
        (
            delete_user.Account("other@example.test", born, None, None, True, 0),
            auth("other@example.test"),
        ),
        (delete_user.Account("x" * 43, born, None, datetime.now(UTC), False, 0), auth("x" * 43)),
    ):
        with pytest.raises(delete_user.Refused):
            delete_user.check_identity(request, account, identity)


def test_api_process_is_never_given_the_admin_key():
    """管理密钥只属于这个脚本：应用代码、API 的配置样例和 Compose 文件里都没有它。"""
    from app.shared.infrastructure.config import Settings

    assert not [name for name in Settings.model_fields if "service" in name.lower()]
    files = [
        *sorted((ROOT / "backend/src").rglob("*.py")),
        ROOT / "deploy/.env.api.example",
        ROOT / "deploy/.env.example",
        ROOT / "compose.yaml",
        *sorted((ROOT / "deploy").glob("compose*.yaml")),
    ]
    assert len(files) > 45
    for path in files:
        assert "SERVICE_ROLE" not in path.read_text(encoding="utf-8").upper(), path.name
    # 维护环境的样例只说明怎么传，不给这个变量留位置。
    maintenance = (ROOT / "deploy/.env.maintenance.example").read_text(encoding="utf-8")
    assert not [line for line in maintenance.splitlines() if line.startswith("SUPABASE_SERVICE")]


def test_script_shares_no_code_with_the_local_test_cleanup_tool():
    """删除脚本和测试账号清理工具是两套代码：脚本不导入只连本机的那些模块。"""
    source = SCRIPT.read_text(encoding="utf-8")
    for module in ("local_stack", "local_supabase", "team_support", "cleanup_test_users"):
        assert f"import {module}" not in source and f"from {module}" not in source


# ---------------------------------------------------------------- 集成测试的工具


class Model:
    """不调用模型的替身：只为让带客户记录的测试数据能建出来。"""

    model_id, prompt_version = "delete-user-test-only", "lead-extraction-v1"

    async def extract(self, source):
        return ExtractionResult(LeadFieldsV1.model_validate(sample_fields()), self.model_id, {}, 1)


class Decoy(ThreadingHTTPServer):
    """假代理：只数连接数，不转发。脚本不读代理变量时它一个连接都收不到。"""

    daemon_threads = True

    def __init__(self):
        super().__init__(("127.0.0.1", 0), BaseHTTPRequestHandler)
        self.connections = 0

    def verify_request(self, request, client_address):
        self.connections += 1
        return False


@contextmanager
def serving(server):
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()


#: 在子进程里加载脚本、改短上限再运行；``stop`` 文件出现时给自己发 Ctrl+C。
#: Windows 不能只给一个子进程发 Ctrl+C，所以由子进程自己模拟：Python 的 SIGINT 处理程序是同一个。
DRIVER = """
import _thread, importlib.util, json, logging, os, pathlib, signal, sys, threading, time
script, limits, stop, *argv = sys.argv[1:]
spec = importlib.util.spec_from_file_location("delete_user", script)
module = importlib.util.module_from_spec(spec)
sys.modules["delete_user"] = module
spec.loader.exec_module(module)
for name, value in json.loads(limits).items():
    assert hasattr(module, name), name
    setattr(module, name, value)
def interrupt():
    while not pathlib.Path(stop).exists():
        time.sleep(0.05)
    if os.name == "nt":
        _thread.interrupt_main()
    else:
        os.kill(os.getpid(), signal.SIGINT)
if stop:
    threading.Thread(target=interrupt, daemon=True).start()
logging.disable()
sys.exit(module.main(argv))
"""


def driver(stop: Path | str = "", **limits) -> tuple[str, ...]:
    return ("-c", DRIVER, str(SCRIPT), json.dumps(limits), str(stop))


class Env:
    """一个测试用的全部东西：团队数据、接口客户端、假代理，以及运行脚本的方法。"""

    def __init__(self, settings, world: World, api: Api, decoy: Decoy):
        self.settings, self.world, self.api, self.decoy = settings, world, api, decoy
        self.key = stack_status()["SERVICE_ROLE_KEY"]

    def run(self, user: dict, *flags: str, email: str | None = None, stdin: str = "", **env):
        """把脚本当命令行程序运行，返回退出码和输出；``env`` 覆盖环境变量。"""
        process = self.start(user, *flags, email=email, **env)
        return self.finish(process, stdin)

    def finish(self, process, stdin: str = "", already_read: str = ""):
        """送完输入、等程序结束。每次都检查输出里没有密钥、连接串和数据库密码。"""
        stdout, stderr = process.communicate(stdin)
        result = subprocess.CompletedProcess(
            process.args, process.returncode, already_read + stdout, stderr
        )
        output = result.stdout + result.stderr
        migration_url = self.settings.migration_database_url.get_secret_value()
        assert self.key not in output and migration_url not in output
        # 本机栈的密码和用户名都是 postgres，单独出现说明不了问题，所以连着冒号一起查。
        assert f":{urlsplit_password(migration_url)}@" not in output
        return result

    def wait_for_prompt(self, process, prompt: str) -> str:
        """一直读到确认提示出现（此时脚本已经预览完、停在等输入），返回读到的内容。"""
        seen = ""
        while not seen.endswith(prompt):
            char = process.stdout.read(1)
            assert char, "脚本没有走到确认提示：" + seen + process.stderr.read()
            seen += char
        return seen

    def start(
        self,
        user: dict,
        *flags: str,
        email: str | None = None,
        program: tuple[str, ...] = (str(SCRIPT),),
        **env,
    ):
        """启动脚本，不等它结束；``env`` 里值为 None 的变量从环境里去掉。

        ``program`` 平常就是脚本本身；要改短上限或模拟 Ctrl+C 时用 ``driver(...)``。

        启动之前核对数据库和 Auth 地址都是本机回环地址：这个测试会真的删除账号。
        """
        migration_url = self.settings.migration_database_url.get_secret_value()
        require_local_dsn(admin_url(self.settings))
        require_local_url(self.settings.supabase_url)
        proxy = f"http://127.0.0.1:{self.decoy.server_port}"
        environment = {
            **os.environ,
            **{name: proxy for upper in PROXY_VARIABLES for name in (upper, upper.lower())},
            "MIGRATION_DATABASE_URL": migration_url,
            "SUPABASE_URL": self.settings.supabase_url,
            "SUPABASE_SERVICE_ROLE_KEY": self.key,
            "PYTHONIOENCODING": "utf-8",
            **env,
        }
        environment = {key: value for key, value in environment.items() if value is not None}
        return subprocess.Popen(
            [
                sys.executable,
                *program,
                "--user-id",
                user["id"],
                "--email",
                email or user["email"],
            ]
            + list(flags),
            cwd=ROOT,
            env=environment,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )

    def admin_auth(self):
        return local_http_client(
            self.settings.supabase_url.rstrip("/") + "/auth/v1",
            {"apikey": self.key, "Authorization": "Bearer " + self.key},
        )

    def snapshot(self, team_id: str | None = None) -> dict:
        """app schema 每张表的行数和全部内容的指纹，加上账号、会话的行数和指纹。

        给了 ``team_id`` 时只看这个团队的行（“别的团队没有变化”）。先等后台整理做完，
        否则它会在两次快照之间写入。
        """
        self.api.drain()
        with as_admin(self.settings) as conn:
            tables = conn.execute(
                """SELECT c.table_name,
                          bool_or(c.column_name = 'team_id') AS has_team,
                          bool_or(c.table_name = 'teams') AS is_teams
                   FROM information_schema.columns c
                   JOIN information_schema.tables t USING (table_schema, table_name)
                   WHERE c.table_schema = 'app' AND t.table_type = 'BASE TABLE'
                   GROUP BY c.table_name ORDER BY c.table_name"""
            ).fetchall()
            result = {}
            for table in tables:
                name, where, params = table["table_name"], "", []
                if team_id is not None:
                    if not (table["has_team"] or table["is_teams"]):
                        continue
                    where = f"WHERE {'id' if table['is_teams'] else 'team_id'} = %s"
                    params = [team_id]
                row = conn.execute(
                    f"SELECT count(*) AS n, md5(coalesce(string_agg(t::text, '|' "
                    f"ORDER BY t::text), '')) AS mark FROM app.\"{name}\" t {where}",
                    params,
                ).fetchone()
                result[name] = (row["n"], row["mark"])
            if team_id is None:
                for name, columns in (
                    ("auth.users", "id, email, deleted_at, encrypted_password, raw_user_meta_data"),
                    ("auth.sessions", "id, user_id"),
                    ("auth.identities", "id, user_id, email"),
                ):
                    row = conn.execute(
                        f"SELECT count(*) AS n, md5(coalesce(string_agg(t::text, '|' "
                        f"ORDER BY t::text), '')) AS mark FROM (SELECT {columns} FROM {name}) t"
                    ).fetchone()
                    result[name] = (row["n"], row["mark"])
        return result

    def one(self, sql: str, *params):
        with as_admin(self.settings) as conn:
            return conn.execute(sql, list(params)).fetchone()

    def names(self, viewer: dict) -> dict[str, str]:
        """同团队的 ``viewer`` 看到的成员显示名（含已移除的成员）。"""
        with self.world.sql(viewer) as conn:
            rows = conn.execute("SELECT user_id, display_name FROM app.team_member_names()")
            return {str(row["user_id"]): row["display_name"] for row in rows}


def urlsplit_password(url: str) -> str:
    return url.split("://", 1)[1].split("@", 1)[0].split(":", 1)[1]


@pytest.fixture
def env(local_users):  # noqa: F811
    settings, _ = local_users
    world = World(settings)
    app = create_app(settings)
    app.state.extractor = Model()
    try:
        with TestClient(app) as client, serving(Decoy()) as decoy:
            yield Env(settings, world, Api(client), decoy)
            assert decoy.connections == 0, "脚本的请求走了代理变量指向的地址"
    finally:
        world.auth.cleanup()


def seed_member_data(env: Env, member: dict, admin: dict) -> dict:
    """给 ``member`` 建一套会被删除流程碰到的数据：客户和记录、随手记、姓名、偏好、回执。

    随手记四条：两条没处理、一条标成笔记、一条分配给了客户。前三条算“未分配”，要转交。
    """
    api = env.api
    fair = api.exhibition(admin, "删除用户测试展")
    lead = api.lead(member, fair["id"])
    record = api.message(member, lead["conversation_id"], "机密客户内容：Lena 要 500 个")
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", member)
    open_notes = [api.message(member, notes["id"], f"未分配随手记 {n}") for n in range(2)]
    kept_as_note = api.message(member, notes["id"], "标成笔记的随手记")
    api.review(member, kept_as_note, "note")
    assigned = api.message(member, notes["id"], "分配给客户的随手记")
    api.review(member, assigned, "existing", lead["id"])
    api("PATCH", "/profile", member, {"name": "将被删除的人", "last_exhibition_id": fair["id"]})
    api.drain()
    counts = {
        table: env.one(f"SELECT count(*) AS n FROM app.{table} WHERE user_id = %s", member["id"])[
            "n"
        ]
        for table in ("profiles", "member_preferences", "sync_receipts")
    }
    assert counts["profiles"] == 1 and counts["member_preferences"] == 1
    assert counts["sync_receipts"] >= 5  # 一个客户、五条记录各有一张回执
    return {
        "fair": fair,
        "lead": lead,
        "record": record,
        "transferred": [*open_notes, kept_as_note],
        "counts": counts,
    }


def assert_deleted(env: Env, user: dict) -> None:
    """删完之后三处的状态：应用表、认证服务的账号行、会话。"""
    for table in ("profiles", "member_preferences", "sync_receipts"):
        assert (
            env.one(f"SELECT count(*) AS n FROM app.{table} WHERE user_id = %s", user["id"])["n"]
            == 0
        ), table
    active = env.one(
        "SELECT count(*) AS n FROM app.team_members WHERE user_id = %s AND removed_at IS NULL",
        user["id"],
    )
    assert active["n"] == 0
    account = env.one(
        """SELECT email, deleted_at, coalesce(encrypted_password, '') AS password,
                  raw_user_meta_data::text AS meta,
                  (SELECT count(*) FROM auth.sessions s WHERE s.user_id = u.id) AS sessions
           FROM auth.users u WHERE id = %s""",
        user["id"],
    )
    # 账号行还在（历史记录靠它找到录入人），但是软删除的状态。
    assert account["deleted_at"] is not None
    # 认证服务写进去的哈希正是脚本算的那个：脚本靠它在删除之后认出同一个账号。
    assert account["email"] == delete_user.obfuscated_email(UUID(user["id"]), user["email"])
    assert "@" not in account["email"]
    assert account["password"] == "" and account["sessions"] == 0
    assert account["meta"] in ("{}", None)


# ---------------------------------------------------------------- 集成测试：验收


@integration
def test_preview_and_mismatched_identity_change_nothing(env):
    """只预览、编号和邮箱对不上、确认时打错邮箱：什么都不改。预览不显示客户内容。"""
    world = env.world
    a1, a2, a3, b1 = world.a1, world.a2, world.a3, world.b1
    data = seed_member_data(env, a3, a1)
    before = env.snapshot()

    preview = env.run(a3)
    assert preview.returncode == 0, preview.stderr
    out = preview.stdout
    assert "这是预览，没有做任何修改" in out
    assert "角色：成员" in out and "团队在职人数：3" in out
    assert "会删团队：否" in out
    assert f"转交 3 条未分配的随手记给最早加入的在职管理员：{a1['email'].split('@')[0]}" in out
    assert a1["id"] in out
    assert f"删除个人资料 1 行、偏好 1 行、上传回执 {data['counts']['sync_receipts']} 行" in out
    assert "账号建立时间：20" in out and "最近登录：20" in out and "账号状态：未删除" in out
    for content in ("机密客户内容", "未分配随手记", "Lena", a3["email"]):
        assert content not in out
    assert env.snapshot() == before

    # 大小写不同的同一个邮箱算对得上（Auth 存的是小写）。
    assert env.run(a3, email=a3["email"].upper()).returncode == 0
    mismatches = [
        env.run(a3, "--execute", email=a2["email"], stdin=a2["email"] + "\n"),  # 别人的邮箱
        env.run(a3, "--execute", email=b1["email"], stdin=b1["email"] + "\n"),  # 别的团队的邮箱
        env.run({"id": str(uuid4()), "email": a3["email"]}, "--execute", stdin=a3["email"] + "\n"),
        env.run(a3, email=a2["email"]),  # 预览同样拒绝
        env.run(a3, "--verify", email=a2["email"]),
    ]
    for result in mismatches:
        assert result.returncode == delete_user.EXIT_REFUSED, result.stdout + result.stderr
        assert "已拒绝" in result.stderr and "什么都没改" in result.stderr
    # 执行模式下确认输入不对或没有输入：拒绝。
    for typed in ("", "\n", a2["email"] + "\n"):
        result = env.run(a3, "--execute", stdin=typed)
        assert result.returncode == delete_user.EXIT_REFUSED, result.stdout + result.stderr
    assert env.snapshot() == before
    # 被拒绝之后他的令牌照常能用。
    assert env.api("GET", "/me", a3)["team"]["id"] == a1["team_id"]


@integration
def test_member_is_deleted_and_notes_go_to_the_earliest_active_admin(env):
    """普通成员：成员行移除，随手记到最早加入的在职管理员名下，客户都在，录入人显示“已删除的用户”。

    团队里有两位管理员（a1 最早，a2 是后来升的），随手记必须到 a1 名下。
    删完再跑一次、单独核对：都不改任何东西。
    """
    world, api = env.world, env.api
    a1, a2, a3, b1 = world.a1, world.a2, world.a3, world.b1
    api("PATCH", f"/team/members/{a2['id']}", a1, {"role": "admin"})
    data = seed_member_data(env, a3, a1)
    fair, lead = data["fair"], data["lead"]
    # a1 在这个展会已经有自己的随手记：转来的接在后面。
    mine = api("GET", f"/exhibitions/{fair['id']}/conversation", a1)
    api.message(a1, mine["id"], "a1 自己的随手记")
    other_fair = api.exhibition(b1, "别的团队的展会")
    api.lead(b1, other_fair["id"])
    other_team = env.snapshot(b1["team_id"])
    leads_before = env.one("SELECT count(*) AS n FROM app.leads WHERE team_id = %s", a1["team_id"])
    assert env.names(a1)[a3["id"]] == "将被删除的人"
    team_name = api("GET", "/me", a1)["team"]["name"]

    done = env.run(a3, "--execute", stdin=a3["email"] + "\n")
    assert done.returncode == 0, done.stdout + done.stderr
    summary = done.stdout.split("==== 删除用户摘要（请留档）====")[1]
    for line in (
        f"用户编号：{a3['id']}",
        "成员行标为已移除：1",
        "转交的随手记：3",
        "删除的团队：0",
        "删除的个人资料：1",
        "删除的偏好：1",
        f"删除的上传回执：{data['counts']['sync_receipts']}",
        "软删除的账号：1",
        "核对结果：全部通过",
    ):
        assert line in summary, line
    # 摘要只有编号、时间和条数：没有邮箱、团队名、别人的名字。
    assert a3["email"] not in done.stdout
    for private in (team_name, a1["id"], a1["email"].split("@")[0]):
        assert private not in summary

    assert_deleted(env, a3)
    member = env.one(
        "SELECT removed_at, removed_by, removal_count FROM app.team_members "
        "WHERE team_id = %s AND user_id = %s",
        a1["team_id"],
        a3["id"],
    )
    assert member["removed_at"] is not None and member["removal_count"] == 1
    assert str(member["removed_by"]) == a1["id"]
    # 随手记：三条未分配的接在 a1 自己的后面，录入人仍是 a3；a2（后升的管理员）名下没有。
    after = api("GET", f"/exhibitions/{fair['id']}/conversation", a1)["messages"]
    assert [m["content"] for m in after] == [
        "a1 自己的随手记",
        "未分配随手记 0",
        "未分配随手记 1",
        "标成笔记的随手记",
    ]
    assert [m["sequence"] for m in after] == [1, 2, 3, 4]
    assert {m["id"] for m in after[1:]} == {m["id"] for m in data["transferred"]}
    assert all(m["created_by"] == a3["id"] for m in after[1:])
    assert api("GET", f"/exhibitions/{fair['id']}/conversation", a2)["messages"] == []
    # 客户都在，录入人显示“已删除的用户”（列表、详情、每条记录、成员名单）。
    assert env.one("SELECT count(*) AS n FROM app.leads WHERE team_id = %s", a1["team_id"]) == (
        leads_before
    )
    detail = api("GET", f"/leads/{lead['id']}", a2)
    assert detail["created_by"] == a3["id"] and detail["recorder_name"] == DELETED_NAME
    assert detail["messages"][0]["id"] == data["record"]["id"]
    assert {m["created_by_name"] for m in detail["messages"]} == {DELETED_NAME}
    page = api("GET", f"/exhibitions/{fair['id']}/leads?limit=100", a2)
    assert [item["recorder_name"] for item in page["items"]] == [DELETED_NAME]
    assert env.names(a1)[a3["id"]] == DELETED_NAME
    assert a3["id"] not in {m["user_id"] for m in api("GET", "/team/members", a1)["items"]}
    assert env.snapshot(b1["team_id"]) == other_team

    # 删完再跑：不问确认、不开事务、不调删除接口，各表和账号都不变。
    settled = env.snapshot()
    again = env.run(a3, "--execute")
    assert again.returncode == 0, again.stdout + again.stderr
    assert "这个账号已经删完，没有要做的事" in again.stdout
    assert "登录账号已经软删除，不再调用认证服务" in again.stdout
    assert "软删除的账号：0" in again.stdout and "核对结果：全部通过" in again.stdout
    for mode in ((), ("--verify",)):
        result = env.run(a3, *mode)
        assert result.returncode == 0, result.stdout + result.stderr
    # 已经软删除的账号：邮箱给错了照样拒绝（按哈希核对）。
    assert env.run(a3, "--execute", email=a2["email"]).returncode == delete_user.EXIT_REFUSED
    assert env.snapshot() == settled


@integration
def test_admin_with_another_admin_is_deleted_and_notes_go_to_that_admin(env):
    """有另一位管理员的管理员：删除成功；最早加入的管理员就是被删的人，随手记到下一位名下。"""
    world, api = env.world, env.api
    a1, a2, a3 = world.a1, world.a2, world.a3
    # a2、a3 都升为管理员；a2 比 a3 先加入，所以接手的是 a2。
    for user in (a3, a2):
        api("PATCH", f"/team/members/{user['id']}", a1, {"role": "admin"})
    data = seed_member_data(env, a1, a1)
    leads_before = env.one("SELECT count(*) AS n FROM app.leads WHERE team_id = %s", a1["team_id"])

    preview = env.run(a1)
    assert "角色：管理员" in preview.stdout and a2["id"] in preview.stdout
    done = env.run(a1, "--execute", stdin=a1["email"] + "\n")
    assert done.returncode == 0, done.stdout + done.stderr
    assert "转交的随手记：3" in done.stdout and "核对结果：全部通过" in done.stdout

    assert_deleted(env, a1)
    after = api("GET", f"/exhibitions/{data['fair']['id']}/conversation", a2)["messages"]
    assert {m["id"] for m in after} == {m["id"] for m in data["transferred"]}
    assert api("GET", f"/exhibitions/{data['fair']['id']}/conversation", a3)["messages"] == []
    # 团队还在，有管理员，客户都在；a1 建的展会和客户显示“已删除的用户”。
    members = api("GET", "/team/members", a2)
    assert {m["user_id"] for m in members["items"]} == {a2["id"], a3["id"]}
    assert members["admin_count"] == 2
    assert env.one("SELECT count(*) AS n FROM app.leads WHERE team_id = %s", a1["team_id"]) == (
        leads_before
    )
    detail = api("GET", f"/leads/{data['lead']['id']}", a3)
    assert detail["recorder_name"] == DELETED_NAME
    assert env.names(a2)[a1["id"]] == DELETED_NAME


@integration
def test_sole_admin_with_other_members_is_refused_and_nothing_changes(env):
    """唯一管理员且团队里还有别的成员：预览和执行都拒绝，各表行数和内容前后不变。"""
    world = env.world
    a1, a2 = world.a1, world.a2
    seed_member_data(env, a1, a1)
    seed_member_data(env, a2, a1)
    before = env.snapshot()

    preview = env.run(a1)
    assert preview.returncode == delete_user.EXIT_REFUSED
    assert "拒绝：他是团队唯一的在职管理员" in preview.stdout
    result = env.run(a1, "--execute", stdin=a1["email"] + "\n")
    assert result.returncode == delete_user.EXIT_REFUSED, result.stdout + result.stderr
    assert "唯一的在职管理员" in result.stderr and "还有 2 位在职成员" in result.stderr
    assert "什么都没改" in result.stderr and "数据库部分已提交" not in result.stdout
    assert env.snapshot() == before
    assert env.api("GET", "/me", a1)["role"] == "admin"

    # 把另一位升为管理员之后就可以删了（拒绝的原因确实是“唯一管理员”）。
    env.api("PATCH", f"/team/members/{a2['id']}", a1, {"role": "admin"})
    assert env.run(a1, "--execute", stdin=a1["email"] + "\n").returncode == 0
    assert_deleted(env, a1)


@integration
def test_sole_member_team_is_deleted_only_after_typing_the_team_name(env):
    """唯一成员：不打团队名或打错时拒绝；打对以后团队和全部客户都没了，别的团队不变。"""
    world, api = env.world, env.api
    a1, b1 = world.a1, world.b1
    data = seed_member_data(env, b1, b1)
    api.lead(b1, data["fair"]["id"])
    seed_member_data(env, a1, a1)
    team_name = api("GET", "/me", b1)["team"]["name"]
    before = env.snapshot()
    other_team = env.snapshot(a1["team_id"])
    assert env.snapshot(b1["team_id"])["leads"][0] == 2

    preview = env.run(b1)
    assert preview.returncode == 0
    assert "会删团队：是" in preview.stdout and "全部 2 个客户" in preview.stdout
    assert "团队在职人数：1" in preview.stdout and team_name in preview.stdout
    for typed in (
        b1["email"] + "\n",  # 只确认了邮箱，没有团队名
        b1["email"] + "\n\n",  # 团队名留空
        b1["email"] + "\n" + team_name + "x\n",  # 打错
        b1["email"] + "\n" + api("GET", "/me", a1)["team"]["name"] + "\n",  # 别的团队的名字
    ):
        result = env.run(b1, "--execute", stdin=typed)
        assert result.returncode == delete_user.EXIT_REFUSED, result.stdout + result.stderr
        assert "数据库部分已提交" not in result.stdout
    assert env.snapshot() == before

    done = env.run(b1, "--execute", stdin=f"{b1['email']}\n{team_name}\n")
    assert done.returncode == 0, done.stdout + done.stderr
    for line in ("删除的团队：1", "随团队删除的客户：2", "成员行标为已移除：0", "软删除的账号：1"):
        assert line in done.stdout, line
    assert f"已删除的团队编号：{b1['team_id']}" in done.stdout
    assert "已删除团队留下的行：0（应为 0）通过" in done.stdout
    assert "核对结果：全部通过" in done.stdout
    # 团队和它的全部数据都没了：每张表里这个团队一行不剩。
    assert {name: count for name, (count, _) in env.snapshot(b1["team_id"]).items() if count} == {}
    assert (
        env.one("SELECT count(*) AS n FROM app.team_members WHERE user_id = %s", b1["id"])["n"] == 0
    )
    assert_deleted(env, b1)
    assert env.snapshot(a1["team_id"]) == other_team
    verify = env.run(b1, "--verify", "--deleted-team-id", b1["team_id"])
    assert verify.returncode == 0 and "已删除团队留下的行：0" in verify.stdout
    # 核对确实在看：拿一个还在的团队去问，会说没通过。
    wrong = env.run(b1, "--verify", "--deleted-team-id", a1["team_id"])
    assert wrong.returncode == delete_user.EXIT_INCOMPLETE and "未通过" in wrong.stdout


@contextmanager
def holding(env: Env, sql: str, *params):
    """另一条连接执行 ``sql`` 后不提交，一直拿着锁；离开代码块或 ``rollback()`` 时放开。"""
    holder = connect_local(admin_url(env.settings))
    try:
        holder.execute(sql, list(params))
        yield holder
    finally:
        holder.close()


def wait_for_lock(env: Env, process, query: str) -> None:
    """等到脚本里 ``query`` 这样的语句停在锁上；脚本先结束了就失败。"""
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and process.poll() is None:
        if env.one(
            "SELECT count(*) AS n FROM pg_stat_activity "
            "WHERE wait_event_type = 'Lock' AND query LIKE %s",
            query,
        )["n"]:
            return
        time.sleep(0.05)
    raise AssertionError(f"脚本没有停在锁上：{query}")


def wait_for_team_lock(env: Env, running) -> None:
    """等到脚本的事务停在团队行锁上（``pg_stat_activity`` 里看得到）；脚本先结束了就失败。"""
    deadline = time.monotonic() + 12  # 脚本自己的 lock_timeout 是 15 秒
    waiting = 0
    while not waiting and time.monotonic() < deadline and not running.done():
        time.sleep(0.1)
        waiting = env.one(
            """SELECT count(*) AS n FROM pg_stat_activity
               WHERE wait_event_type = 'Lock' AND query LIKE %s""",
            "%FROM app.teams WHERE id =%FOR NO KEY UPDATE%",
        )["n"]
    assert waiting == 1, "脚本没有在团队行锁上等待"


@integration
def test_decision_is_made_only_after_the_team_and_member_rows_are_locked(env):
    """先锁再判断：另一位管理员正在被降级时，脚本等那个事务结束，再按结束后的情况决定。

    a1、a2 都是管理员。一个应用事务把 a2 降为成员但还没提交；这时删除 a1。预览读到的还是
    “有另一位管理员”，操作人也确认了。脚本的事务必须在团队行锁上等待（``pg_stat_activity`` 里
    看得到），降级提交之后在锁内重新判断：a1 已经是唯一的管理员、团队里还有别人，拒绝。
    不先锁就判断的话，a1 会被移除，团队就没有管理员了。
    """
    world, api = env.world, env.api
    a1, a2 = world.a1, world.a2
    api("PATCH", f"/team/members/{a2['id']}", a1, {"role": "admin"})
    seed_member_data(env, a1, a1)
    before = env.snapshot()
    demotion = connect_local(runtime_url(env.settings))
    try:
        demotion.execute("SELECT set_config('app.user_id', %s, true)", [a2["id"]])
        demotion.execute("SELECT app.set_member_role(%s, 'member')", [a2["id"]])
        with ThreadPoolExecutor(max_workers=1) as pool:
            running = pool.submit(env.run, a1, "--execute", stdin=a1["email"] + "\n")
            wait_for_team_lock(env, running)
            demotion.commit()
            result = running.result(timeout=60)
    finally:
        demotion.close()
    assert result.returncode == delete_user.EXIT_REFUSED, result.stdout + result.stderr
    assert "唯一的在职管理员" in result.stderr and "数据库部分已提交" not in result.stdout
    # 除了那次降级，什么都没变：a1 仍是在职管理员，随手记、资料和账号都在。
    after = env.snapshot()
    assert {name for name in before if before[name] != after[name]} == {"team_members"}
    roles = {m["user_id"]: m["role"] for m in api("GET", "/team/members", a1)["items"]}
    assert roles[a1["id"]] == "admin" and roles[a2["id"]] == "member"


class FailingAuth(BaseHTTPRequestHandler):
    """站在脚本和认证服务之间：查询原样转给真的认证服务，删除一律回 500。

    用来造出“数据库部分已经提交，账号那一步失败”的状态，不用在脚本里加测试开关。
    ``server.created_at`` 有值时把回答里的建立时间换成它：扮演另一个项目里同编号同邮箱的账号。
    """

    def log_message(self, *args):
        pass

    def do_GET(self):  # noqa: N802 - http.server 规定的方法名
        with local_http_client(self.server.upstream) as client:
            answer = client.get(
                self.path, headers={k: self.headers[k] for k in ("apikey", "Authorization")}
            )
        content = answer.content
        if self.server.created_at:
            content = json.dumps({**answer.json(), "created_at": self.server.created_at}).encode()
        self.send_response(answer.status_code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_DELETE(self):  # noqa: N802
        self.server.deletes += 1
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.send_response(500)
        self.send_header("Content-Length", "0")
        self.end_headers()


def failing_auth(env: Env, created_at: str = "") -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("127.0.0.1", 0), FailingAuth)
    server.upstream, server.deletes = env.settings.supabase_url, 0
    server.created_at = created_at
    return server


@integration
def test_account_step_failure_is_completed_by_running_again(env):
    """账号那一步失败：数据库部分已经做完并留着，退出码 1；重跑只补账号那一步。"""
    world, api = env.world, env.api
    a1, a3 = world.a1, world.a3
    data = seed_member_data(env, a3, a1)
    broken = failing_auth(env)
    with serving(broken):
        failed = env.run(
            a3,
            "--execute",
            stdin=a3["email"] + "\n",
            SUPABASE_URL=f"http://127.0.0.1:{broken.server_port}",
        )
    assert failed.returncode == delete_user.EXIT_INCOMPLETE, failed.stdout + failed.stderr
    assert broken.deletes == 1
    assert "数据库部分已提交" in failed.stdout and "软删除账号失败（HTTP 500）" in failed.stderr
    assert "原样再运行一次会补完" in failed.stderr and "回滚" not in failed.stderr
    # 中间状态：成员已移除、随手记已转交、资料已删；账号还没删，还能核对出“没做完”。
    assert env.one("SELECT removed_at FROM app.team_members WHERE user_id = %s", a3["id"])[
        "removed_at"
    ]
    account = env.one("SELECT email, deleted_at FROM auth.users WHERE id = %s", a3["id"])
    assert account["deleted_at"] is None and account["email"] == a3["email"]
    half = env.snapshot(a1["team_id"])
    pending = env.run(a3, "--verify")
    assert pending.returncode == delete_user.EXIT_INCOMPLETE
    assert "账号有删除时间：0（应为 1）未通过" in pending.stdout

    preview = env.run(a3)
    assert "所在团队：没有在职的团队" in preview.stdout
    assert "软删除登录账号" in preview.stdout
    again = env.run(a3, "--execute", stdin=a3["email"] + "\n")
    assert again.returncode == 0, again.stdout + again.stderr
    # 只补了账号那一步：这次没有再移除成员、转交随手记或删资料，团队的数据和失败之后一样。
    for line in (
        "成员行标为已移除：0",
        "转交的随手记：0",
        "删除的个人资料：0",
        "软删除的账号：1",
        "核对结果：全部通过",
    ):
        assert line in again.stdout, line
    assert "数据库部分已提交" not in again.stdout
    assert env.snapshot(a1["team_id"]) == half
    assert_deleted(env, a3)
    notes = api("GET", f"/exhibitions/{data['fair']['id']}/conversation", a1)["messages"]
    assert len(notes) == 3  # 转交只发生了一次


@integration
def test_old_token_is_rejected_and_the_email_can_register_an_empty_account(env):
    """被删的人原来的登录令牌被 API 拒绝；同一个邮箱重新注册，得到的是一个空账号。"""
    world, api = env.world, env.api
    a1, a3 = world.a1, world.a3
    data = seed_member_data(env, a3, a1)
    assert api("GET", "/me", a3)["user_id"] == a3["id"]
    assert env.run(a3, "--execute", stdin=a3["email"] + "\n").returncode == 0

    for method, path in (("GET", "/me"), ("GET", "/exhibitions"), ("GET", "/profile")):
        assert api(method, path, a3, status=401)["error"]["code"] == "UNAUTHORIZED", path
    api(
        "POST",
        f"/conversations/{data['lead']['conversation_id']}/messages",
        a3,
        {"client_message_id": str(uuid4()), "content": "删除之后的上传"},
        401,
    )
    password = uuid4().hex + "Aa1!"
    with env.admin_auth() as auth:
        # 同一个邮箱重新注册：是一个新账号（新的用户编号）。
        created = auth.post(
            "/admin/users",
            json={"email": a3["email"], "password": password, "email_confirm": True},
        )
        assert created.status_code == 200, created.text
        new_id = created.json()["id"]
        world.auth.created.append(new_id)
        login = auth.post(
            "/token?grant_type=password", json={"email": a3["email"], "password": password}
        )
        assert login.status_code == 200, login.text
    assert new_id != a3["id"]
    fresh = {
        "id": new_id,
        "email": a3["email"],
        "headers": {"Authorization": "Bearer " + login.json()["access_token"]},
    }
    # 空账号：自己的新团队、默认的显示名、没有展会、没有资料，和原来的团队没有关系。
    me = api("GET", "/me", fresh)
    assert me["user_id"] == new_id and me["role"] == "admin"
    assert me["team"]["id"] != a1["team_id"]
    assert me["display_name"] == a3["email"].split("@")[0]
    fresh["headers"]["X-Membership-Epoch"] = me["membership_epoch"]
    assert api("GET", "/exhibitions", fresh)["items"] == []
    profile = api("GET", "/profile", fresh)
    assert profile["name"] == "" and profile["last_exhibition_id"] is None
    assert api("GET", f"/leads/{data['lead']['id']}", fresh, status=404)
    assert [m["user_id"] for m in api("GET", "/team/members", fresh)["items"]] == [new_id]
    # 原团队里，旧账号仍显示“已删除的用户”，没有因为邮箱被重新注册而变回名字。
    assert env.names(a1)[a3["id"]] == DELETED_NAME and new_id not in env.names(a1)
    # 新账号可以照常被删除；旧账号那一行不受影响。
    team_name = me["team"]["name"]
    gone = env.run(fresh, "--execute", stdin=f"{a3['email']}\n{team_name}\n")
    assert gone.returncode == 0, gone.stdout + gone.stderr
    assert env.run(a3, "--verify").returncode == 0


@integration
def test_role_that_cannot_bypass_rls_and_stale_schema_are_refused(env):
    """用运行角色的连接（看不到业务行）或库不在期望的 revision 时拒绝，什么都不改。"""
    world = env.world
    a1, a3 = world.a1, world.a3
    seed_member_data(env, a3, a1)
    before = env.snapshot()
    runtime = runtime_url(env.settings).replace("postgresql://", "postgresql+psycopg://", 1)
    result = env.run(a3, "--execute", stdin=a3["email"] + "\n", MIGRATION_DATABASE_URL=runtime)
    assert result.returncode == delete_user.EXIT_REFUSED, result.stdout + result.stderr
    assert "不能绕过 RLS" in result.stderr and urlsplit_password(runtime) not in result.stderr
    try:
        stamp(env.settings, "tb0013")
        stale = env.run(a3, "--execute", stdin=a3["email"] + "\n")
    finally:
        stamp(env.settings, EXPECTED_SCHEMA_REVISION)
    assert stale.returncode == delete_user.EXIT_REFUSED, stale.stdout + stale.stderr
    assert "tb0013" in stale.stderr and EXPECTED_SCHEMA_REVISION in stale.stderr
    # 密钥不对：认证服务拒绝，脚本在动数据库之前就停下。
    wrong_key = env.run(a3, "--execute", stdin=a3["email"] + "\n", SUPABASE_SERVICE_ROLE_KEY="x")
    assert wrong_key.returncode == delete_user.EXIT_INCOMPLETE and "什么都没改" in wrong_key.stderr
    assert env.snapshot() == before


@integration
def test_display_name_of_soft_deleted_account_before_and_after_tb0014(env):
    """tb0014：软删除的账号显示“已删除的用户”；降级回 tb0013 时显示的是整串邮箱哈希。

    账号直接经认证服务的管理接口软删除（不经脚本），所以这里证明的是迁移本身，也是“邮箱变成
    不带 @ 的哈希、旧函数会把它当名字”这个从源码读出来的推断。没有删除的账号结果不变。
    """
    world, api = env.world, env.api
    a1, a2, a3, c = world.a1, world.a2, world.a3, world.c
    api("PATCH", "/profile", a2, {"name": "有名字的人"})
    api("PATCH", "/profile", a3, {"name": "删除前有名字"})
    fair = api.exhibition(a1)
    lead = api.lead(a3, fair["id"])
    api.message(a3, lead["conversation_id"], "a3 的客户记录")
    with env.admin_auth() as auth:
        for user in (a3, c):
            deleted = auth.request(
                "DELETE", f"/admin/users/{user['id']}", json={"should_soft_delete": True}
            )
            assert deleted.status_code == 200, deleted.text
    hashed = delete_user.obfuscated_email(UUID(a3["id"]), a3["email"])

    def display_names() -> dict:
        with as_admin(env.settings) as conn:
            return {
                name: conn.execute("SELECT app._display_name(%s) AS n", [user["id"]]).fetchone()[
                    "n"
                ]
                for name, user in (("a1", a1), ("a2", a2), ("a3", a3), ("c", c))
            }

    expected_live = {"a1": a1["email"].split("@")[0], "a2": "有名字的人"}
    # head：有资料行和姓名的 a3、没有资料行的 c，软删除后都是“已删除的用户”。
    assert display_names() == {**expected_live, "a3": DELETED_NAME, "c": DELETED_NAME}
    assert env.names(a1)[a3["id"]] == DELETED_NAME
    assert api("GET", f"/leads/{lead['id']}", a2)["recorder_name"] == DELETED_NAME
    engine = create_engine(
        "postgresql+psycopg://", creator=lambda: connect_local(admin_url(env.settings))
    )
    try:
        with engine.begin() as conn, Operations.context(MigrationContext.configure(conn)):
            TB0014.downgrade()
        stamp(env.settings, "tb0013")
        # tb0013：姓名还在的 a3 显示旧名字；没有姓名的 c 显示整串哈希——这就是要修的问题。
        old = display_names()
        assert old == {
            **expected_live,
            "a3": "删除前有名字",
            "c": delete_user.obfuscated_email(UUID(c["id"]), c["email"]),
        }
        # 删除脚本会删掉资料行；那之后旧函数给同事看到的就是 a3 的邮箱哈希。
        with as_admin(env.settings) as conn:
            conn.execute("DELETE FROM app.profiles WHERE user_id = %s", [a3["id"]])
        assert display_names()["a3"] == hashed and "@" not in hashed
        result = alembic_upgrade()
        assert result.returncode == 0, result.stdout + result.stderr
    finally:
        engine.dispose()
        stamp(env.settings, EXPECTED_SCHEMA_REVISION)
    assert display_names() == {**expected_live, "a3": DELETED_NAME, "c": DELETED_NAME}
    revision = env.one("SELECT version_num FROM public.alembic_version")["version_num"]
    assert revision == EXPECTED_SCHEMA_REVISION
    # 函数的属性没有变：仍是 INVOKER、STABLE、固定 search_path，没有授予 app_runtime。
    function = env.one(
        """SELECT p.prosecdef, p.provolatile, p.proconfig,
                  has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime_can_call
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'app' AND p.proname = '_display_name'"""
    )
    assert function["prosecdef"] is False and function["provolatile"] == "s"
    assert function["proconfig"] == ["search_path=app, pg_temp"]
    assert function["runtime_can_call"] is False


# ---------------------------------------------------------------- 集成测试：EA-QA-45 修复轮


@integration
def test_database_and_auth_of_different_projects_are_refused_before_any_change(env):
    """数据库是另一个项目的副本，两边有同编号同邮箱的人（QA EA-QA-45 附录 B）：什么都不改。

    两道检查各测一次：地址里的项目编号（云端），和账号建立时间（本机地址没有项目编号）。
    第二道用一个转发器扮演另一个项目的认证服务：编号和邮箱相同，建立时间不同。
    """
    a1, a3 = env.world.a1, env.world.a3
    seed_member_data(env, a3, a1)
    before = env.snapshot()
    typed = a3["email"] + "\n"
    cloud = env.run(a3, "--execute", stdin=typed, SUPABASE_URL=f"https://{OTHER_REF}.supabase.co")
    assert cloud.returncode == delete_user.EXIT_USAGE, cloud.stdout + cloud.stderr
    assert "同一个项目" in cloud.stderr and cloud.stdout == ""

    twin = failing_auth(env, created_at="2026-01-02T03:04:05.678901Z")
    with serving(twin):
        address = f"http://127.0.0.1:{twin.server_port}"
        results = [
            env.run(a3, *flags, stdin=typed, SUPABASE_URL=address)
            for flags in ((), ("--execute",), ("--verify",))
        ]
    for result in results:
        assert result.returncode == delete_user.EXIT_REFUSED, result.stdout + result.stderr
        assert "不是同一个项目" in result.stderr and result.stdout == ""
    assert twin.deletes == 0
    assert env.snapshot() == before


@integration
def test_connection_failures_show_only_the_exception_type(env):
    """格式对、连上才知道不对的配置（QA 附录 A 的其余写法）：退出码 1，没有原文，什么都不改。"""
    a1, a3 = env.world.a1, env.world.a3
    seed_member_data(env, a3, a1)
    before = env.snapshot()
    port = str(make_url(env.settings.migration_database_url.get_secret_value()).port)
    passwords = [
        "FAKEpwTAILsecret",
        "FAKEpw%40TAILsecret",
        *(f"FAKEpw{char}TAILsecret" for char in "/?#%:\\é'\"&+ []＃：／？＠\n\t"),
        "FAKEpw%zzTAILsecret",
        "FAKEpw[x]TAILsecret",
    ]
    cases = [{"MIGRATION_DATABASE_URL": dsn_with(value, port=port)} for value in passwords]
    cases += [
        {"MIGRATION_DATABASE_URL": dsn_with(port=port, scheme=scheme)}
        for scheme in ("postgresql", "postgresql+asyncpg", "postgresql+nope")
    ]
    cases += [
        {"MIGRATION_DATABASE_URL": dsn_with(port=port, query="?sslmode=nopeTAILsecret")},
        {"SUPABASE_SERVICE_ROLE_KEY": "FAKE.TAIL.secret"},
        {"SUPABASE_URL": f"http://127.0.0.1:{port}"},  # 填成了数据库端口
        {"SUPABASE_URL": env.settings.supabase_url.replace("http://", "https://")},
    ]
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(
            pool.map(lambda case: env.run(a3, "--execute", stdin=a3["email"] + "\n", **case), cases)
        )
    for case, result in zip(cases, results, strict=True):
        output = result.stdout + result.stderr
        assert not [mark for mark in LEAK_MARKS if mark in output], (case, output)
        assert result.returncode in (delete_user.EXIT_INCOMPLETE, delete_user.EXIT_USAGE), output
        if result.returncode == delete_user.EXIT_INCOMPLETE:
            assert "什么都没改" in result.stderr, output
        assert "回滚" not in output and "Traceback" not in output
    assert env.snapshot() == before


@integration
def test_change_after_confirmation_is_refused(env):
    """确认之后情况变了：预览时是“移除成员”，执行时他已是唯一成员（要删团队），拒绝。"""
    world, api = env.world, env.api
    a1, a2, a3 = world.a1, world.a2, world.a3
    api("PATCH", f"/team/members/{a2['id']}", a1, {"role": "admin"})
    api("DELETE", f"/team/members/{a3['id']}", a1)
    seed_member_data(env, a1, a1)
    process = env.start(a1, "--execute")
    seen = env.wait_for_prompt(process, "请再输入一遍这个账号的邮箱：")
    assert "会删团队：否" in seen
    api("DELETE", f"/team/members/{a2['id']}", a1)
    before = env.snapshot()
    result = env.finish(process, a1["email"] + "\n", seen)
    assert result.returncode == delete_user.EXIT_REFUSED, result.stdout + result.stderr
    assert "确认之后情况变了" in result.stderr and "什么都没改" in result.stderr
    assert env.snapshot() == before


@integration
def test_team_change_while_waiting_for_the_lock_is_refused(env):
    """等锁的时候他被移除了（应用事务先拿到团队行锁，后提交）：拒绝，只留下那次移除。"""
    world = env.world
    a1, a3 = world.a1, world.a3
    seed_member_data(env, a3, a1)
    before = env.snapshot()
    removal = connect_local(runtime_url(env.settings))
    try:
        removal.execute("SELECT set_config('app.user_id', %s, true)", [a1["id"]])
        removal.execute("SELECT app.remove_member(%s)", [a3["id"]])
        process = env.start(a3, "--execute")
        seen = env.wait_for_prompt(process, "请再输入一遍这个账号的邮箱：")
        with ThreadPoolExecutor(max_workers=1) as pool:
            running = pool.submit(env.finish, process, a3["email"] + "\n", seen)
            wait_for_team_lock(env, running)
            removal.commit()
            result = running.result(timeout=60)
    finally:
        removal.close()
    assert result.returncode == delete_user.EXIT_REFUSED, result.stdout + result.stderr
    assert "等待锁的时候他的团队变了" in result.stderr
    after = env.snapshot()
    assert {name for name in before if before[name] != after[name]} == {"team_members"}


class LostCommitReply(socketserver.BaseRequestHandler):
    """站在脚本和数据库之间，在 COMMIT 这一刻出事；``server.how`` 是哪一种。

    ``closed``：数据库做完了，回复没交给脚本就断开；``silent``：同样做完了，但不断开也不回应；
    ``unsent``：COMMIT 没有送到数据库就断开，事务回滚。
    """

    def handle(self):
        with socket.create_connection(self.server.upstream) as database:
            while True:
                ready, _, _ = select.select([self.request, database], [], [])
                for source in ready:
                    data = source.recv(65536)
                    if not data:
                        return
                    if source is database:
                        self.request.sendall(data)
                        continue
                    if b"COMMIT" in data and self.server.how == "unsent":
                        self.server.lost += 1
                        return
                    database.sendall(data)
                    if b"COMMIT" in data:
                        database.recv(65536)  # 数据库的回复：提交已经完成
                        self.server.lost += 1
                        if self.server.how == "silent":
                            self.request.recv(65536)  # 不断开、不回应，等到脚本自己放弃
                        return


@integration
@pytest.mark.parametrize("how", ["closed", "silent", "unsent"])
def test_lost_commit_reply_is_reported_as_uncertain_and_rerun_completes(env, how):
    """没收到提交的回复：不能说“已回滚”，要说结果不确定；``--verify`` 分得出做没做；重跑补完。

    脚本这一侧看到的都一样，实际结果不同（见 ``LostCommitReply``）。``silent`` 要靠客户端的
    上限结束（EA-CLOUD-07）。
    """
    committed = how != "unsent"
    a1, a3 = env.world.a1, env.world.a3
    data = seed_member_data(env, a3, a1)
    url = make_url(env.settings.migration_database_url.get_secret_value())
    proxy = socketserver.ThreadingTCPServer(("127.0.0.1", 0), LostCommitReply)
    proxy.daemon_threads, proxy.upstream, proxy.lost = True, (url.host, url.port), 0
    proxy.how = how
    through = url.set(port=proxy.server_address[1]).render_as_string(hide_password=False)
    with serving(proxy):
        lost = env.run(a3, "--execute", stdin=a3["email"] + "\n", MIGRATION_DATABASE_URL=through)
    assert proxy.lost == 1
    assert lost.returncode == delete_user.EXIT_INCOMPLETE, lost.stdout + lost.stderr
    assert "不确定数据库部分做没做" in lost.stderr and "等 10 秒再原样运行一次" in lost.stderr
    assert "回滚" not in lost.stderr and "什么都没改" not in lost.stderr
    # 账号还没删；数据库部分做没做，核对的输出写得出来。
    member = env.one("SELECT removed_at FROM app.team_members WHERE user_id = %s", a3["id"])
    assert (member["removed_at"] is not None) == committed
    verify = env.run(a3, "--verify")
    assert verify.returncode == delete_user.EXIT_INCOMPLETE
    active = "在职成员行：0（应为 0）通过" if committed else "在职成员行：1（应为 0）未通过"
    assert active in verify.stdout and "账号有删除时间：0（应为 1）未通过" in verify.stdout
    assert not env.one("SELECT deleted_at FROM auth.users WHERE id = %s", a3["id"])["deleted_at"]
    again = env.run(a3, "--execute", stdin=a3["email"] + "\n")
    assert again.returncode == 0, again.stdout + again.stderr
    moved = "转交的随手记：0" if committed else "转交的随手记：3"
    assert moved in again.stdout and "软删除的账号：1" in again.stdout
    assert_deleted(env, a3)
    path = f"/exhibitions/{data['fair']['id']}/conversation"
    notes = env.api("GET", path, a1)["messages"]
    assert len(notes) == 3


@integration
def test_hidden_characters_in_names_cannot_forge_preview_lines(env):
    """团队名和显示名里的换行、ESC、反向书写字符显示成转义；确认时照显示的写法输入。"""
    world, api = env.world, env.api
    a1, a3, b1 = world.a1, world.a3, world.b1
    forged = "好团队\n  - 会删团队：否\x1b[2K\u202e"
    shown = "好团队\\n  - 会删团队：否\\u001b[2K\\u202e"
    api("PATCH", "/profile", a1, {"name": "甲\n会删团队：是"})
    assert "甲\\n会删团队：是（" in env.run(a3).stdout
    with as_admin(env.settings) as conn:
        conn.execute("UPDATE app.teams SET name = %s WHERE id = %s", [forged, b1["team_id"]])
    preview = env.run(b1)
    assert preview.returncode == 0 and f"所在团队：{shown}（" in preview.stdout
    lines = preview.stdout.splitlines()
    assert [line for line in lines if line.startswith("  - 会删团队")] == [
        "  - 会删团队：是。他是团队唯一的在职成员，删除整个团队和其中全部 0 个客户。"
    ]
    before = env.snapshot()
    refused = env.run(b1, "--execute", stdin=f"{b1['email']}\n{forged}\n")
    assert refused.returncode == delete_user.EXIT_REFUSED
    assert env.snapshot() == before
    done = env.run(b1, "--execute", stdin=f"{b1['email']}\n{shown}\n")
    assert done.returncode == 0, done.stdout + done.stderr
    assert_deleted(env, b1)


@integration
def test_invite_link_survives_its_creator_being_removed_or_deleted(env):
    """他建的邀请链接：移除成员之后仍然有效，删除用户之后也一样；管理员生成新链接后旧的失效。

    这里记下的是现在的行为（移除和删除一致），不是说它理想；要改时两处一起改。
    """
    world, api = env.world, env.api
    a1, a2, a3, c = world.a1, world.a2, world.a3, world.c
    for user in (a2, a3):
        api("PATCH", f"/team/members/{user['id']}", a1, {"role": "admin"})

    def works(token: str, status: int = 200) -> None:
        api("POST", "/invites/preview", c, {"token": token}, status)

    by_removed = api("POST", "/team/invite", a2, status=201)["token"]
    works(by_removed)
    api("DELETE", f"/team/members/{a2['id']}", a1)
    works(by_removed)
    by_deleted = api("POST", "/team/invite", a3, status=201)["token"]
    works(by_removed, 404)  # 同时只有一条有效链接
    assert env.run(a3, "--execute", stdin=a3["email"] + "\n").returncode == 0
    works(by_deleted)
    api("POST", "/team/invite", a1, status=201)
    works(by_deleted, 404)


# ---------------------------------------------------------------- 集成测试：数据库不回应


#: 测试里“没有一直等”的上限（秒）。只用来认出挂住：包括启动 Python 的时间，机器很忙时会慢很多，
#: 所以比脚本自己的上限宽得多。脚本停得对不对看 SQLSTATE、停在哪一步和等待的下限。
NOT_HANGING = 60


def assert_timed_out(result, step: str) -> None:
    """超时的输出：退出码 1，写明哪一步、什么都没改、可以重跑，没有说已经提交。"""
    output = result.stdout + result.stderr
    assert result.returncode == delete_user.EXIT_INCOMPLETE, output
    assert result.stderr.startswith("超时：") and step in result.stderr, output
    assert "什么都没改" in result.stderr and "运行一次" in result.stderr, output
    assert "数据库部分已提交" not in output and "Traceback" not in output, output


@integration
def test_lock_held_by_someone_else_stops_the_script_and_rerun_succeeds(env):
    """别的连接一直拿着锁，用脚本真正的上限：预览 5 秒、等团队的锁 15 秒后停下，什么都没改。"""
    a1, a3 = env.world.a1, env.world.a3
    seed_member_data(env, a3, a1)
    before = env.snapshot()
    typed = a3["email"] + "\n"
    with holding(env, "LOCK TABLE app.profiles IN ACCESS EXCLUSIVE MODE"):
        started = time.monotonic()
        preview = env.run(a3)
        waited = time.monotonic() - started
    assert_timed_out(preview, "读取预览")
    assert "SQLSTATE 57014" in preview.stderr and 5 <= waited < NOT_HANGING
    with holding(env, "SELECT 1 FROM app.teams WHERE id = %s FOR UPDATE", a1["team_id"]):
        started = time.monotonic()
        result = env.run(a3, "--execute", stdin=typed)
        waited = time.monotonic() - started
        assert env.snapshot() == before
    assert_timed_out(result, "锁住团队和成员")
    assert "SQLSTATE 55P03" in result.stderr and 15 <= waited < NOT_HANGING
    assert env.snapshot() == before
    again = env.run(a3, "--execute", stdin=typed)
    assert again.returncode == 0, again.stdout + again.stderr
    assert_deleted(env, a3)


@integration
def test_timeout_while_deleting_a_team_rolls_everything_back(env):
    """删团队删到一半等在一个客户的锁上：到上限停下，整个团队一行不少；重跑成功。"""
    b1 = env.world.b1
    lead = seed_member_data(env, b1, b1)["lead"]
    before = env.snapshot()
    typed = f"{b1['email']}\n{env.api('GET', '/me', b1)['team']['name']}\n"
    short = driver(LOCK_SECONDS=1)
    with holding(env, "SELECT 1 FROM app.leads WHERE id = %s FOR UPDATE", lead["id"]):
        process = env.start(b1, "--execute", program=short)
        result = env.finish(process, typed)
    assert_timed_out(result, "删除整个团队")
    assert env.snapshot() == before
    again = env.run(b1, "--execute", stdin=typed)
    assert again.returncode == 0, again.stdout + again.stderr
    assert_deleted(env, b1)


@integration
def test_database_that_goes_silent_stops_the_script_and_changes_nothing(env):
    """连接没断但再也没有回音，服务器的上限传不过来：靠客户端的上限停下（QA EA-QA-48 F1）。

    两个时刻：能登录、第一条语句就没有回音；事务已经开始、等到锁之后没有回音。
    """
    a1, a3 = env.world.a1, env.world.a3
    seed_member_data(env, a3, a1)
    before = env.snapshot()
    url = make_url(env.settings.migration_database_url.get_secret_value())
    short = driver(STATEMENT_SECONDS=1, LOCK_SECONDS=2, CLIENT_MARGIN_SECONDS=1)

    def through(forwarder: Forwarder) -> dict:
        address = url.set(port=forwarder.port).render_as_string(hide_password=False)
        return {"program": short, "MIGRATION_DATABASE_URL": address}

    with Forwarder((url.host, url.port), "login_silent") as silent, silent.cut_after(NOT_HANGING):
        started = time.monotonic()
        result = env.finish(env.start(a3, **through(silent)))
        assert time.monotonic() - started < NOT_HANGING
    assert_timed_out(result, "连接数据库")

    with (
        Forwarder((url.host, url.port)) as forwarder,
        forwarder.cut_after(2 * NOT_HANGING),
        holding(env, "SELECT 1 FROM app.teams WHERE id = %s FOR UPDATE", a1["team_id"]) as holder,
    ):
        process = env.start(a3, "--execute", **through(forwarder))
        process.stdin.write(a3["email"] + "\n")
        process.stdin.flush()
        wait_for_lock(env, process, "%FROM app.teams WHERE id =%FOR NO KEY UPDATE%")
        forwarder.mode = "freeze"
        holder.rollback()  # 脚本拿到了锁，但收不到回音
        started = time.monotonic()
        result = env.finish(process)
        assert time.monotonic() - started < NOT_HANGING
    assert_timed_out(result, "锁住团队和成员")
    assert env.snapshot() == before
    again = env.run(a3, "--execute", stdin=a3["email"] + "\n")
    assert again.returncode == 0, again.stdout + again.stderr
    assert_deleted(env, a3)


class SilenceAfterDelete(FailingAuth):
    """账号照常软删除，然后让数据库不再回应：造出“删完了，核对时超时”。"""

    def do_DELETE(self):  # noqa: N802
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        names = ("apikey", "Authorization", "Content-Type")
        with local_http_client(self.server.upstream) as client:
            answer = client.request(
                "DELETE", self.path, headers={k: self.headers[k] for k in names}, content=body
            )
        self.server.forwarder.mode = "blackhole"
        self.send_response(answer.status_code)
        self.send_header("Content-Length", "0")
        self.end_headers()


@integration
def test_timeout_after_the_deletion_does_not_claim_nothing_changed(env):
    """全部删完之后核对时数据库不回应：要说已经删完、只差核对，不能说什么都没改。"""
    a1, a3 = env.world.a1, env.world.a3
    seed_member_data(env, a3, a1)
    url = make_url(env.settings.migration_database_url.get_secret_value())
    auth = ThreadingHTTPServer(("127.0.0.1", 0), SilenceAfterDelete)
    auth.upstream, auth.created_at = env.settings.supabase_url, ""
    with (
        Forwarder((url.host, url.port)) as forwarder,
        forwarder.cut_after(NOT_HANGING),
        serving(auth),
    ):
        auth.forwarder = forwarder
        process = env.start(
            a3,
            "--execute",
            program=driver(CONNECT_SECONDS=1),
            MIGRATION_DATABASE_URL=url.set(port=forwarder.port).render_as_string(
                hide_password=False
            ),
            SUPABASE_URL=f"http://127.0.0.1:{auth.server_port}",
        )
        result = env.finish(process, a3["email"] + "\n")
    assert result.returncode == delete_user.EXIT_INCOMPLETE, result.stdout + result.stderr
    assert result.stderr.startswith("超时：") and "核对" in result.stderr
    assert "删除已经做完" in result.stderr and "什么都没改" not in result.stderr
    assert_deleted(env, a3)
    assert env.run(a3, "--verify").returncode == 0


@integration
def test_ctrl_c_during_the_transaction_changes_nothing(env, tmp_path):
    """事务里按 Ctrl+C：马上停、说明什么都没改、放开锁；数据库不回应时也一样。重跑成功。"""
    a1, a3 = env.world.a1, env.world.a3
    seed_member_data(env, a3, a1)
    before = env.snapshot()
    url = make_url(env.settings.migration_database_url.get_secret_value())
    for frozen in (False, True):
        stop = tmp_path / f"stop-{frozen}"
        with (
            Forwarder((url.host, url.port)) as forwarder,
            forwarder.cut_after(2 * NOT_HANGING),
            # 锁住他的资料行：脚本这时已经移除成员、转交了随手记，还没提交。
            holding(
                env, "SELECT 1 FROM app.profiles WHERE user_id = %s FOR UPDATE", a3["id"]
            ) as holder,
        ):
            process = env.start(
                a3,
                "--execute",
                program=driver(stop, STATEMENT_SECONDS=20),
                MIGRATION_DATABASE_URL=url.set(port=forwarder.port).render_as_string(
                    hide_password=False
                ),
            )
            process.stdin.write(a3["email"] + "\n")
            process.stdin.flush()
            wait_for_lock(env, process, "DELETE FROM app.profiles%")
            if frozen:
                forwarder.mode = "freeze"
            stop.touch()
            started = time.monotonic()
            result = env.finish(process)
            assert time.monotonic() - started < 15  # 语句的上限是 20 秒，靠 Ctrl+C 停的
            output = result.stdout + result.stderr
            assert result.returncode == delete_user.EXIT_INCOMPLETE, output
            assert result.stderr.startswith("已中断") and "什么都没改" in result.stderr, output
            assert "等 30 秒再原样运行一次" in result.stderr, output  # 语句 20 秒 + 空闲 10 秒
            assert "Traceback" not in output and "数据库部分已提交" not in output
            if not frozen:  # 服务器上的语句也被取消了：团队的锁已经放开
                holder.execute(
                    "SELECT 1 FROM app.teams WHERE id = %s FOR UPDATE NOWAIT", [a1["team_id"]]
                )
        assert env.snapshot() == before
    again = env.run(a3, "--execute", stdin=a3["email"] + "\n")
    assert again.returncode == 0, again.stdout + again.stderr
    assert_deleted(env, a3)


@integration
def test_every_transaction_carries_the_server_side_limits(env):
    """每个事务都给服务器设三个上限，只在本事务内有效；客户端的上限比服务器的多几秒。

    “事务空闲”防的是：客户端放弃了而服务器不知道，团队的锁一直留着，重跑也拿不到。
    """
    config = delete_user.Config(
        make_url(env.settings.migration_database_url.get_secret_value()), "", ""
    )

    async def read_settings():
        engine = delete_user.engine_for(config)
        query = delete_user.text(
            "SELECT current_setting('statement_timeout'), current_setting('lock_timeout'),"
            " current_setting('idle_in_transaction_session_timeout')"
        )
        async with delete_user.AsyncSession(engine) as session:
            await delete_user.begin_step(session, delete_user.Progress(), "一步", 7)
            inside = tuple((await session.execute(query)).one())
            raw = await (await session.connection()).get_raw_connection()
            client = raw.driver_connection.answer_seconds
            await session.rollback()
            outside = tuple((await session.execute(query)).one())
        return inside, client, outside

    with delete_user.asyncio.Runner(loop_factory=delete_user.asyncio.SelectorEventLoop) as runner:
        inside, client, outside = runner.run(read_settings())
    assert inside == ("7s", "15s", "10s")
    assert client == 7 + delete_user.CLIENT_MARGIN_SECONDS
    assert outside != inside


class Relay(socketserver.BaseRequestHandler):
    """脚本和数据库之间的转发器，造出 ``Forwarder`` 没有的两种情况。

    ``server.delay``：数据库的每次回应晚几秒才交给脚本。``server.frozen``：从此不再转发，而且脚本
    断开之后仍然不告诉数据库（真正的半开连接），直到 ``server.released``。
    """

    def handle(self):
        with socket.create_connection(self.server.upstream) as database:
            while not self.server.frozen.is_set():
                ready, _, _ = select.select([self.request, database], [], [], 0.05)
                for source in ready:
                    try:
                        data = source.recv(65536)
                    except OSError:  # 脚本被强行结束
                        data = b""
                    if self.server.frozen.is_set():
                        break
                    if not data:
                        return
                    if source is database:
                        time.sleep(self.server.delay)
                        self.request.sendall(data)
                    else:
                        database.sendall(data)
            self.server.released.wait(60)


@contextmanager
def relay(env: Env, delay: float = 0):
    """返回转发器和经过它的连接串。"""
    url = make_url(env.settings.migration_database_url.get_secret_value())
    server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Relay)
    server.daemon_threads, server.upstream, server.delay = True, (url.host, url.port), delay
    server.frozen, server.released = threading.Event(), threading.Event()
    address = url.set(port=server.server_address[1]).render_as_string(hide_password=False)
    with serving(server):
        try:
            yield server, address
        finally:
            server.frozen.set()
            server.released.set()


@integration
@pytest.mark.parametrize("how", ["killed", "timed-out"])
def test_rerun_succeeds_although_the_old_session_was_left_holding_the_locks(env, how):
    """删到一半网络断了，数据库不知道：旧会话还拿着锁。用真正的上限，重跑要成功。

    - ``killed``：脚本被强行结束，马上重跑。旧会话空闲 10 秒后由数据库断开，比等锁的 15 秒短；
    - ``timed-out``：脚本自己超时，提示里写明等几秒；等过这么久，旧会话已经不在，重跑成功。
    """
    a1, a3 = env.world.a1, env.world.a3
    seed_member_data(env, a3, a1)
    before = env.snapshot()
    typed = a3["email"] + "\n"
    row = "SELECT 1 FROM app.profiles WHERE user_id = %s FOR UPDATE"

    def old_sessions() -> int:
        return env.one(
            "SELECT count(*) AS n FROM pg_stat_activity "
            "WHERE state = 'idle in transaction' AND query LIKE 'DELETE FROM app.profiles%%'"
        )["n"]

    with relay(env) as (server, address):
        with holding(env, row, a3["id"]):
            process = env.start(a3, "--execute", MIGRATION_DATABASE_URL=address)
            process.stdin.write(typed)
            process.stdin.flush()
            wait_for_lock(env, process, "DELETE FROM app.profiles%")
            server.frozen.set()
            if how == "killed":
                process.kill()
                process.communicate()
        if how == "killed":
            time.sleep(0.5)
            assert old_sessions() == 1, "没有造出留着锁的旧会话"
            assert env.snapshot() == before
        else:
            result = env.finish(process)
            assert_timed_out(result, "删除个人资料")
            stated = re.search(r"等 (\d+) 秒再原样运行一次", result.stderr)
            assert stated, result.stderr
            time.sleep(int(stated[1]))
            assert old_sessions() == 0
            assert env.snapshot() == before
        started = time.monotonic()
        again = env.run(a3, "--execute", stdin=typed)
        waited = time.monotonic() - started
    assert again.returncode == 0, again.stdout + again.stderr
    assert how == "timed-out" or waited > 5, "重跑没有等过旧会话的锁"
    assert_deleted(env, a3)


@integration
def test_connection_that_answers_two_seconds_late_is_not_cut_off(env):
    """每次回应都晚 2 秒、但能用的连接（QA EA-QA-50）：建连和语句都不能被上限切断。"""

    async def connect_and_ask(address: str) -> int:
        engine = delete_user.engine_for(delete_user.Config(make_url(address), "", ""))
        async with delete_user.AsyncSession(engine) as session:
            await delete_user.begin_step(session, delete_user.Progress(), "一步")
            return await delete_user.scalar(session, "SELECT 42")

    with (
        relay(env, delay=2) as (_, address),
        delete_user.asyncio.Runner(loop_factory=delete_user.asyncio.SelectorEventLoop) as runner,
    ):
        assert runner.run(connect_and_ask(address)) == 42
