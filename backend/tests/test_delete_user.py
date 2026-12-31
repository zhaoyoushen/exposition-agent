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
import os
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
FAKE_DSN = "postgresql+psycopg://admin:p%40ss-secret@db.example.test:5432/postgres"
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
    ],
)
def test_arguments_rejected_by_the_parser(argv, capsys):
    with pytest.raises(SystemExit) as stopped:
        delete_user.parse_arguments(argv)
    assert stopped.value.code == 2
    capsys.readouterr()


@pytest.mark.parametrize(
    "argv",
    [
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


# ---------------------------------------------------------------- 单元测试：环境变量


def environment(**changes) -> dict[str, str]:
    base = {
        "MIGRATION_DATABASE_URL": FAKE_DSN,
        "SUPABASE_URL": "https://project.supabase.example",
        "SUPABASE_SERVICE_ROLE_KEY": FAKE_KEY,
    }
    return {key: value for key, value in {**base, **changes}.items() if value is not None}


def test_configuration_comes_from_the_environment_only_and_hides_values():
    config = delete_user.read_config(environment(SUPABASE_URL="https://project.supabase.example/"))
    assert config.supabase_url == "https://project.supabase.example"
    assert FAKE_KEY not in repr(config) and "p%40ss" not in repr(config)
    # 连接串里的密码按原文和解码后的写法都要遮住。
    assert {FAKE_KEY, FAKE_DSN, "p%40ss-secret", "p@ss-secret"} <= set(config.secrets())
    shown = delete_user.redact(f"boom {FAKE_DSN} / p@ss-secret / {FAKE_KEY}", config.secrets())
    assert shown == "boom *** / *** / ***"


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
        {"SUPABASE_URL": "http://project.supabase.example"},  # 远端主机不能用明文 http
        {"SUPABASE_URL": "https://user:pw@project.supabase.example"},
        {"SUPABASE_URL": "https://project.supabase.example/auth/v1"},
        {"SUPABASE_URL": "https://project.supabase.example?x=1"},
        {"SUPABASE_URL": "ftp://project.supabase.example"},
        {"MIGRATION_DATABASE_URL": "mysql://admin:pw@db.example.test/app"},
        {"MIGRATION_DATABASE_URL": "postgresql+psycopg:///postgres"},  # 没写主机
        {"MIGRATION_DATABASE_URL": "not a url"},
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


@pytest.mark.parametrize("url", ["http://127.0.0.1:54321", "http://[::1]:54321"])
def test_plain_http_is_allowed_for_loopback_only(url):
    assert delete_user.read_config(environment(SUPABASE_URL=url)).supabase_url == url


def test_missing_environment_exits_with_usage_code(monkeypatch, capsys):
    for name in ("MIGRATION_DATABASE_URL", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"):
        monkeypatch.delenv(name, raising=False)
    assert delete_user.main(["--user-id", USER, "--email", "a@b.c"]) == delete_user.EXIT_USAGE
    assert "SUPABASE_SERVICE_ROLE_KEY" in capsys.readouterr().err


def test_identity_check_refuses_every_mismatch():
    """编号、邮箱、数据库、认证服务四者有一处对不上就拒绝；软删除后按哈希核对。"""
    request = delete_user.parse_arguments(["--user-id", USER, "--email", "Lena@Example.test"])
    live = delete_user.Account("lena@example.test", None, None, None, True, 1)
    delete_user.check_identity(request, live, "lena@example.test")
    hashed = delete_user.obfuscated_email(UUID(USER), "lena@example.test")
    assert "@" not in hashed and len(hashed) == 43
    gone = delete_user.Account(hashed, None, None, datetime.now(UTC), False, 0)
    delete_user.check_identity(request, gone, hashed)
    for account, auth_email in (
        (None, "lena@example.test"),  # 数据库里没有这个编号
        (live, None),  # 认证服务里没有这个编号
        (live, "other@example.test"),  # 两边不是同一个项目
        (
            delete_user.Account("other@example.test", None, None, None, True, 0),
            "other@example.test",
        ),
        (delete_user.Account("x" * 43, None, None, datetime.now(UTC), False, 0), "x" * 43),
    ):
        with pytest.raises(delete_user.Refused):
            delete_user.check_identity(request, account, auth_email)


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


class Env:
    """一个测试用的全部东西：团队数据、接口客户端、假代理，以及运行脚本的方法。"""

    def __init__(self, settings, world: World, api: Api, decoy: Decoy):
        self.settings, self.world, self.api, self.decoy = settings, world, api, decoy
        self.key = stack_status()["SERVICE_ROLE_KEY"]

    def run(self, user: dict, *flags: str, email: str | None = None, stdin: str = "", **env):
        """把脚本当命令行程序运行；``env`` 里值为 None 的变量从环境里去掉。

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
        result = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "--user-id",
                user["id"],
                "--email",
                email or user["email"],
            ]
            + list(flags),
            cwd=ROOT,
            env=environment,
            input=stdin,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        output = result.stdout + result.stderr
        assert self.key not in output and migration_url not in output
        assert urlsplit_password(migration_url) not in output
        return result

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
    """

    def log_message(self, *args):
        pass

    def do_GET(self):  # noqa: N802 - http.server 规定的方法名
        with local_http_client(self.server.upstream) as client:
            answer = client.get(
                self.path, headers={k: self.headers[k] for k in ("apikey", "Authorization")}
            )
        self.send_response(answer.status_code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(answer.content)))
        self.end_headers()
        self.wfile.write(answer.content)

    def do_DELETE(self):  # noqa: N802
        self.server.deletes += 1
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.send_response(500)
        self.send_header("Content-Length", "0")
        self.end_headers()


@integration
def test_account_step_failure_is_completed_by_running_again(env):
    """账号那一步失败：数据库部分已经做完并留着，退出码 1；重跑只补账号那一步。"""
    world, api = env.world, env.api
    a1, a3 = world.a1, world.a3
    data = seed_member_data(env, a3, a1)
    broken = ThreadingHTTPServer(("127.0.0.1", 0), FailingAuth)
    broken.upstream, broken.deletes = env.settings.supabase_url, 0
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
    assert "重新运行同一条命令只会补这一步" in failed.stderr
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
