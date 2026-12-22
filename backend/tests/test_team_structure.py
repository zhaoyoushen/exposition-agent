"""结构元测试与基线不变量（ADR 0014 第 12 节第 1、17、20、21 项）。

- 第 1 项：从 pg_catalog 读出 RLS/FORCE 开关、策略和 app_runtime 的表级/列级授权，
  断言与 tb0001/tb0003 迁移里的矩阵完全一致；多一项、少一项都失败，新表没写进矩阵也失败。
  策略表达式的比较方式：在一个会回滚的事务里建同名的空表副本，用矩阵里的原文建策略，
  再比较两边 ``pg_policies`` 的规范化文本，避免手写 PostgreSQL 的括号和类型转换格式。
- 第 17 项：SECURITY DEFINER 函数集合等于白名单，search_path 固定，owner 等于身份表 owner，
  EXECUTE 只授予 app_runtime。
- 第 20 项：删除有数据的团队时所有业务表级联清空；运行账号能绕过 RLS 时 API 拒绝启动、/ready 失败。
- 第 21 项（非门槛）：EXPLAIN 确认 current_team_id() 被规划为 InitPlan。
"""

import asyncio
import importlib.util
import os
import socket
import subprocess
import sys
import threading
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine
from team_support import Api, World, as_admin, as_user, local_supabase_status
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1
from app.shared.infrastructure.role_check import (
    EXPECTED_SCHEMA_REVISION,
    StaleSchema,
    UnsafeDatabaseRole,
    assert_runtime_role,
)

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")

VERSIONS = Path(__file__).resolve().parents[1] / "alembic/versions"


def load_migration(name: str):
    spec = importlib.util.spec_from_file_location(name, VERSIONS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


IDENTITY = load_migration("tb0001_identity")
RLS = load_migration("tb0003_rls_grants_triggers")

IDENTITY_POLICIES = {
    "teams": "id = (SELECT app.current_team_id())",
    "team_members": "team_id = (SELECT app.current_team_id())",
    "team_invites": "team_id = (SELECT app.current_team_id()) AND (SELECT app.current_is_admin())",
    "profiles": "user_id = (SELECT app.current_user_id())",
}


def expected_policies() -> dict[str, dict[str, tuple[str | None, str | None]]]:
    expected = {table: {"SELECT": (using, None)} for table, using in IDENTITY_POLICIES.items()}
    expected.update(RLS.POLICY_MATRIX)
    return expected


def test_rls_policies_and_grants_match_matrix(local_users):  # noqa: F811
    settings, _ = local_users
    expected = expected_policies()
    with as_admin(settings) as conn:
        tables = conn.execute(
            """SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'app' AND c.relkind = 'r'"""
        ).fetchall()
        # 新增的表没有写进矩阵时这里失败。
        assert {row["relname"] for row in tables} == set(expected)
        for row in tables:
            assert row["relrowsecurity"], row["relname"]
            assert row["relforcerowsecurity"] == (row["relname"] in RLS.BUSINESS_TABLES)

        # 在会回滚的副本 schema 里按矩阵原文建策略，取 PostgreSQL 规范化后的文本作为期望值。
        conn.execute("CREATE SCHEMA _expect")
        for table, commands in expected.items():
            conn.execute(f"CREATE TABLE _expect.{table} (LIKE app.{table})")
            for command, (using, check) in commands.items():
                clauses = (f" USING ({using})" if using else "") + (
                    f" WITH CHECK ({check})" if check else ""
                )
                conn.execute(
                    f"CREATE POLICY p_{command.lower()} ON _expect.{table} "
                    f"FOR {command} TO app_runtime{clauses}"
                )
        rows = conn.execute(
            """SELECT schemaname, tablename, cmd, roles::text[] AS roles, qual, with_check
               FROM pg_policies WHERE schemaname IN ('app', '_expect')"""
        ).fetchall()
        actual = {
            (r["tablename"], r["cmd"]): (r["roles"], r["qual"], r["with_check"])
            for r in rows
            if r["schemaname"] == "app"
        }
        wanted = {
            (r["tablename"], r["cmd"]): (r["roles"], r["qual"], r["with_check"])
            for r in rows
            if r["schemaname"] == "_expect"
        }
        assert actual == wanted
        conn.execute("ROLLBACK")
        conn.execute("BEGIN")

        table_grants = conn.execute(
            """SELECT c.relname, a.privilege_type, a.grantee::regrole::text AS grantee
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
                    aclexplode(c.relacl) a
               WHERE n.nspname = 'app' AND c.relkind = 'r' AND a.grantee <> c.relowner"""
        ).fetchall()
        column_grants = conn.execute(
            """SELECT c.relname, att.attname, a.privilege_type, a.grantee::regrole::text AS grantee
               FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(att.attacl) a
               WHERE n.nspname = 'app' AND c.relkind = 'r' AND att.attacl IS NOT NULL"""
        ).fetchall()
    # 除表 owner 外，只有 app_runtime 有任何权限（anon/authenticated/PUBLIC 都没有）。
    assert {row["grantee"] for row in table_grants + column_grants} == {"app_runtime"}
    actual_tables = {(r["relname"], r["privilege_type"]) for r in table_grants}
    want_tables = {(table, "SELECT") for table in IDENTITY_POLICIES} | {
        (table, command)
        for table, (commands, _) in RLS.GRANT_MATRIX.items()
        for command in commands
    }
    assert actual_tables == want_tables
    actual_columns = {(r["relname"], r["attname"], r["privilege_type"]) for r in column_grants}
    want_columns = {
        (table, column, "UPDATE")
        for table, (_, columns) in RLS.GRANT_MATRIX.items()
        for column in columns
    }
    assert actual_columns == want_columns


def test_security_definer_whitelist(local_users):  # noqa: F811
    settings, _ = local_users
    with as_admin(settings) as conn:
        owner = conn.execute(
            "SELECT pg_get_userbyid(relowner) AS owner FROM pg_class "
            "WHERE oid = 'app.teams'::regclass"
        ).fetchone()["owner"]
        functions = conn.execute(
            """SELECT p.oid::regprocedure::text AS signature, p.proconfig,
                      pg_get_userbyid(p.proowner) AS owner,
                      ARRAY(SELECT a.grantee::regrole::text FROM aclexplode(p.proacl) a
                            WHERE a.grantee <> p.proowner) AS grantees
               FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'app' AND p.prosecdef"""
        ).fetchall()
    expected = {"app." + sig.replace(" ", "") for sig in IDENTITY.DEFINER_FUNCTIONS}
    assert {row["signature"] for row in functions} == expected
    for row in functions:
        assert row["proconfig"] == ["search_path=app, pg_temp"], row["signature"]
        assert row["owner"] == owner, row["signature"]
        assert row["grantees"] == ["app_runtime"], row["signature"]


def test_fk_cascades_bypass_force_rls(local_users):  # noqa: F811
    """测量：业务表 FORCE RLS 下，外键级联/置空不受 RLS 与列授权限制。

    第一段用 app_runtime（NOBYPASSRLS、非 owner）删除客户：会话、记录、草稿、运行
    都没有给 app_runtime 授 DELETE，仍被级联删除。第二段用迁移角色删除整个团队，
    所有业务表都从 teams 级联清空（Supabase 的 postgres 角色带 BYPASSRLS，这一段主要验证
    NO ACTION 的 (team_id, created_by) 外键在同一语句内与成员行一起删除时能通过）。
    """
    settings, _ = local_users
    world = World(settings)
    try:
        app = create_app(settings)

        class Model:
            model_id, prompt_version = "cascade-test", "lead-extraction-v1"

            async def extract(self, source):
                return ExtractionResult(
                    LeadFieldsV1.model_validate(sample_fields()), self.model_id, {}, 1
                )

        app.state.extractor = Model()
        with TestClient(app) as client:
            api = Api(client)
            fair = api.exhibition(world.a2)
            lead = api.lead(world.a2, fair["id"])
            message = api.message(world.a2, lead["conversation_id"])
            assert api.process(world.a2, message["id"])["status"] == "succeeded"
            api("DELETE", f"/leads/{lead['id']}", world.a2, status=204)
            notes = api("GET", f"/exhibitions/{fair['id']}/conversation", world.a2)
            api.message(world.a2, notes["id"], "随手记")
            kept = api.lead(world.a1, fair["id"])
            api.message(world.a1, kept["conversation_id"])
            api("PATCH", "/profile", world.a2, {"last_exhibition_id": fair["id"]})
        with as_admin(settings) as conn:
            leftovers = {
                "conversations": ("lead_id", lead["id"]),
                "messages": ("id", message["id"]),
                "lead_drafts": ("lead_id", lead["id"]),
                "processing_runs": ("message_id", message["id"]),
            }
            for table, (column, value) in leftovers.items():
                count = conn.execute(
                    f"SELECT count(*) AS n FROM app.{table} WHERE {column} = %s", [value]
                ).fetchone()["n"]
                assert count == 0, table
            team = world.a1["team_id"]
            conn.execute("DELETE FROM app.teams WHERE id = %s", [team])
            for table in RLS.BUSINESS_TABLES:
                if table == "sync_receipts":
                    continue  # 个人回执不按团队隔离，账号删除时才级联
                count = conn.execute(
                    f"SELECT count(*) AS n FROM app.{table} WHERE team_id = %s", [team]
                ).fetchone()["n"]
                assert count == 0, table
            assert (
                conn.execute(
                    "SELECT count(*) AS n FROM app.team_members WHERE team_id = %s", [team]
                ).fetchone()["n"]
                == 0
            )
    finally:
        world.auth.cleanup()


def test_unsafe_runtime_role_is_refused(local_users):  # noqa: F811
    settings, _ = local_users
    owner_url = settings.migration_database_url.get_secret_value().replace(
        "postgresql+psycopg://", "postgresql+asyncpg://", 1
    )

    async def check(url):
        engine = create_async_engine(url)
        try:
            async with engine.connect() as connection:
                await assert_runtime_role(connection)
        finally:
            await engine.dispose()

    asyncio.run(check(settings.database_url.get_secret_value()))  # app_runtime 通过
    with pytest.raises(UnsafeDatabaseRole):
        asyncio.run(check(owner_url))
    unsafe = settings.model_copy(update={"database_url": type(settings.database_url)(owner_url)})
    with pytest.raises(UnsafeDatabaseRole):
        with TestClient(create_app(unsafe)):
            pass


def test_current_team_id_is_an_initplan(local_users):  # noqa: F811
    settings, (alice, _) = local_users
    with as_user(settings, alice["id"]) as conn:
        plan = "\n".join(
            row["QUERY PLAN"]
            for row in conn.execute(
                "EXPLAIN (VERBOSE) SELECT * FROM app.leads WHERE team_id = %s", [alice["team_id"]]
            ).fetchall()
        )
    assert "InitPlan" in plan and "current_team_id" in plan, plan


def test_no_app_function_is_executable_by_public(local_users):  # noqa: F811
    """复核建议 (b)：app 中没有函数对 PUBLIC 可执行（proacl 为 NULL 也算开放）。"""
    settings, _ = local_users
    with as_admin(settings) as conn:
        rows = conn.execute(
            """SELECT p.oid::regprocedure::text AS signature
               FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'app'
                 AND (p.proacl IS NULL
                      OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))"""
        ).fetchall()
    assert rows == []


class TcpProxy:
    """最小 TCP 转发：先只占一个端口号不监听（模拟数据库连不上），start() 后再转发到真实数据库。"""

    def __init__(self, target_host: str, target_port: int):
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        self.port = probe.getsockname()[1]
        probe.close()
        self.target = (target_host, target_port)
        self.server: socket.socket | None = None

    def start(self) -> None:
        self.server = socket.create_server(("127.0.0.1", self.port))
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self) -> None:
        while self.server is not None:
            try:
                client, _ = self.server.accept()
            except OSError:
                return
            upstream = socket.create_connection(self.target)
            for src, dst in ((client, upstream), (upstream, client)):
                threading.Thread(target=self._pipe, args=(src, dst), daemon=True).start()

    @staticmethod
    def _pipe(src: socket.socket, dst: socket.socket) -> None:
        try:
            while data := src.recv(65536):
                dst.sendall(data)
        except OSError:
            pass
        finally:
            for sock in (src, dst):
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def stop(self) -> None:
        if self.server is not None:
            server, self.server = self.server, None
            server.close()


@pytest.mark.parametrize("unsafe", [True, False])
def test_role_guard_after_database_recovers(local_users, unsafe):  # noqa: F811
    """QA EA-QA-06 D2：启动时数据库连不上（自检被跳过），恢复后每个新连接仍检查运行角色。

    不安全角色：业务接口 503，一条业务语句都没执行，/ready 也是 503；
    受限角色：同样的顺序，恢复后业务接口正常。
    """
    settings, (alice, _) = local_users
    raw = (
        settings.migration_database_url.get_secret_value().replace(
            "postgresql+psycopg://", "postgresql+asyncpg://", 1
        )
        if unsafe
        else settings.database_url.get_secret_value()
    )
    url = make_url(raw)
    proxy = TcpProxy(url.host, url.port)
    proxied = url.set(host="127.0.0.1", port=proxy.port).render_as_string(hide_password=False)
    patched = settings.model_copy(update={"database_url": type(settings.database_url)(proxied)})
    marker = f"role-guard-{uuid4().hex[:8]}"
    try:
        with TestClient(create_app(patched)) as client:  # 启动时连不上：自检被跳过，仍然启动
            assert client.get("/api/v1/ready").status_code == 503
            proxy.start()
            ready = client.get("/api/v1/ready")
            created = client.post(
                "/api/v1/exhibitions", headers=alice["headers"], json={"name": marker}
            )
            listed = client.get("/api/v1/exhibitions", headers=alice["headers"])
            if unsafe:
                assert ready.status_code == 503
                assert created.status_code == 503 and listed.status_code == 503
                assert created.json()["error"]["code"] == "SERVICE_UNAVAILABLE"
            else:
                assert ready.status_code == 200
                assert created.status_code == 201 and listed.status_code == 200
    finally:
        proxy.stop()
    with as_admin(settings) as conn:
        count = conn.execute(
            "SELECT count(*) AS n FROM app.exhibitions WHERE name = %s", [marker]
        ).fetchone()["n"]
    assert count == (0 if unsafe else 1)


BACKEND = Path(__file__).resolve().parents[1]


def alembic_upgrade() -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=BACKEND,
        capture_output=True,
        text=True,
        check=False,
    )


def stamp(settings, revision: str) -> None:
    with as_admin(settings) as conn:
        conn.execute("UPDATE public.alembic_version SET version_num = %s", [revision])


@pytest.mark.parametrize("stale", ["t0003", "0009"])
def test_stale_baseline_cannot_upgrade_or_look_ready(local_users, stale):  # noqa: F811
    """QA 复核：旧基线（PR #9 第一版 t0003，或团队化前的 0009）建的库，升级明确失败并提示重置；

    /ready 返回 503，新启动的 API 拒绝启动。测试结束恢复为当前 head。
    """
    settings, (alice, _) = local_users
    with TestClient(create_app(settings)) as client:
        assert client.get("/api/v1/ready").status_code == 200
        try:
            stamp(settings, stale)
            result = alembic_upgrade()
            assert result.returncode != 0
            output = result.stdout + result.stderr
            assert "StaleSchemaError" in output and stale in output
            assert "scripts/reset-app-schema.py --yes" in output
            assert client.get("/api/v1/ready").status_code == 503
            with pytest.raises(StaleSchema):
                with TestClient(create_app(settings)):
                    pass
        finally:
            stamp(settings, EXPECTED_SCHEMA_REVISION)
        assert client.get("/api/v1/ready").status_code == 200


def test_current_baseline_is_head_and_upgrade_is_clean(local_users):  # noqa: F811
    """当前链：库的 revision 等于代码期望的 head；再次 upgrade head 成功且不改变 revision。"""
    settings, _ = local_users
    result = alembic_upgrade()
    assert result.returncode == 0, result.stderr[-2000:]
    with as_admin(settings) as conn:
        revision = conn.execute("SELECT version_num FROM public.alembic_version").fetchone()
    assert revision["version_num"] == EXPECTED_SCHEMA_REVISION


def test_runtime_and_api_role_grants_outside_app_schema(local_users):  # noqa: F811
    """架构师补充：app_runtime 在 app 之外只有 public.alembic_version 的 SELECT；
    PUBLIC 和 Supabase API 角色（anon、authenticated、service_role）对这张表没有任何权限，
    否则可经 /rest/v1 改写 revision，让所有新连接失败。"""
    settings, _ = local_users
    with as_admin(settings) as conn:
        outside = conn.execute(
            """SELECT n.nspname || '.' || c.relname AS name, a.privilege_type
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
                    aclexplode(c.relacl) a
               WHERE n.nspname <> 'app' AND a.grantee = 'app_runtime'::regrole"""
        ).fetchall()
        version_acl = conn.execute(
            """SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                      AS grantee, a.privilege_type
               FROM pg_class c, aclexplode(c.relacl) a
               WHERE c.oid = 'public.alembic_version'::regclass AND a.grantee <> c.relowner"""
        ).fetchall()
    assert {(r["name"], r["privilege_type"]) for r in outside} == {
        ("public.alembic_version", "SELECT")
    }
    assert {(r["grantee"], r["privilege_type"]) for r in version_acl} == {("app_runtime", "SELECT")}


API_ROLES = ("anon", "authenticated", "service_role")


def test_no_public_schema_object_is_granted_to_api_roles(local_users):  # noqa: F811
    """public schema 中没有任何对象授予 PUBLIC、anon、authenticated、service_role；
    迁移角色在 public 的默认权限也不再把新对象授予它们（防止以后自动暴露到 Data API）。"""
    settings, _ = local_users
    with as_admin(settings) as conn:
        granted = conn.execute(
            """SELECT 'rel ' || c.relname AS object,
                      CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS who
               FROM pg_class c, aclexplode(c.relacl) a
               WHERE c.relnamespace = 'public'::regnamespace
               UNION ALL
               SELECT 'fn ' || p.oid::regprocedure::text,
                      CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
               FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
               WHERE p.pronamespace = 'public'::regnamespace"""
        ).fetchall()
        defaults = conn.execute(
            """SELECT d.defaclobjtype AS kind,
                      CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS who
               FROM pg_default_acl d, aclexplode(d.defaclacl) a
               WHERE d.defaclnamespace = 'public'::regnamespace
                 AND d.defaclrole = current_user::regrole"""
        ).fetchall()
    exposed = {(r["object"], r["who"]) for r in granted if r["who"] in (*API_ROLES, "PUBLIC")}
    assert exposed == set()
    assert {(r["kind"], r["who"]) for r in defaults if r["who"] in (*API_ROLES, "PUBLIC")} == set()


def test_alembic_version_is_not_reachable_through_the_data_api(local_users):  # noqa: F811
    """真实 Data API（PostgREST /rest/v1）请求：publishable key、登录用户 JWT、service key
    对 public.alembic_version 的读、插入、修改、删除全部被拒绝，表内容不变。"""
    settings, (alice, _) = local_users
    status = local_supabase_status()
    rest = settings.supabase_url.rstrip("/") + "/rest/v1/alembic_version"
    anon = status.get("PUBLISHABLE_KEY") or status["ANON_KEY"]
    service = status["SERVICE_ROLE_KEY"]
    identities = {
        "anon": {"apikey": anon},
        "authenticated": {"apikey": anon, "Authorization": alice["headers"]["Authorization"]},
        "service_role": {"apikey": service, "Authorization": "Bearer " + service},
    }

    def versions():
        with as_admin(settings) as conn:
            return [r["version_num"] for r in conn.execute("SELECT * FROM public.alembic_version")]

    original = versions()

    def restore():
        with as_admin(settings) as conn:
            conn.execute("DELETE FROM public.alembic_version")
            conn.execute("INSERT INTO public.alembic_version VALUES (%s)", [original[0]])

    calls = [
        ("GET", "", None),
        ("POST", "", {"version_num": "rest_injected"}),
        ("PATCH", f"?version_num=eq.{original[0]}", {"version_num": "rest_patched"}),
        ("DELETE", f"?version_num=eq.{original[0]}", None),
    ]
    failures = []
    try:
        for name, headers in identities.items():
            for method, query, body in calls:
                response = httpx.request(
                    method,
                    rest + query,
                    headers={**headers, "Prefer": "return=representation"},
                    json=body,
                    timeout=10,
                )
                after = versions()
                if response.status_code < 400 or after != original:
                    failures.append((name, method, response.status_code, after))
                if after != original:
                    restore()
    finally:
        if versions() != original:
            restore()
    assert failures == []
