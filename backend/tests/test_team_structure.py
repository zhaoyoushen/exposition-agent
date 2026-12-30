"""结构元测试与基线不变量（ADR 0014 第 12 节第 1、17、20、21 项）。

- 第 1 项：从 pg_catalog 读出 RLS/FORCE 开关、策略和 app_runtime 的表级/列级授权，
  断言与 tb0001/tb0003 迁移里的矩阵（及 tb0004 对 public 的收紧）完全一致；
  多一项、少一项都失败，新表没写进矩阵也失败。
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
import time
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from local_stack import alembic_child_env, connect_local, local_http_client
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine
from team_support import Api, World, admin_url, as_admin, as_user, local_supabase_status
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1
from app.shared.infrastructure.config import Settings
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
# tb0008（EA-07，ADR 0014 增补 A.2）改了 messages 的 UPDATE 策略并给 content 加了列级 UPDATE。
# tb0009（EA-18、EA-12，增补 C）新建 split_prompts，带自己的矩阵。
# 期望值是“迁移到 head 之后”的矩阵（增补 A.7）：tb0003 的矩阵加上之后各迁移的增量。
# tb0010（EA-12 v2，PO 2026-12-24）只替换 leads 的 DELETE 策略：拆空、从没确认过的客户本团队都能删。
EA07 = load_migration("tb0008_messages_original_capture")
LATER = (load_migration("tb0009_draft_editor_split_prompts"),)
EMPTY_DELETE = load_migration("tb0010_split_deletes_empty_customer")
# tb0011（EA-10）只加 profiles.sender_name 和一个 definer 函数，策略和授权矩阵不变。
SENDER_NAME = load_migration("tb0011_sender_name")
FORCED_TABLES = {*RLS.BUSINESS_TABLES, *(t for mod in LATER for t in mod.POLICY_MATRIX)}


def head_policy_matrix() -> dict[str, dict[str, tuple[str | None, str | None]]]:
    matrix = {table: dict(commands) for table, commands in RLS.POLICY_MATRIX.items()}
    matrix["messages"]["UPDATE"] = (EA07.NEW_UPDATE_USING, EA07.UPDATE_CHECK)
    for mod in LATER:
        matrix.update({table: dict(commands) for table, commands in mod.POLICY_MATRIX.items()})
    assert matrix["leads"]["DELETE"] == (EMPTY_DELETE.OLD_DELETE_USING, None)
    matrix["leads"]["DELETE"] = (EMPTY_DELETE.NEW_DELETE_USING, None)
    return matrix


def head_grant_matrix() -> dict[str, tuple[tuple[str, ...], tuple[str, ...]]]:
    matrix = dict(RLS.GRANT_MATRIX)
    commands, columns = matrix["messages"]
    matrix["messages"] = (commands, (*columns, "content"))
    for mod in LATER:
        matrix.update(mod.GRANT_MATRIX)
    return matrix


IDENTITY_POLICIES = {
    "teams": "id = (SELECT app.current_team_id())",
    "team_members": "team_id = (SELECT app.current_team_id())",
    "team_invites": "team_id = (SELECT app.current_team_id()) AND (SELECT app.current_is_admin())",
    "profiles": "user_id = (SELECT app.current_user_id())",
}


def expected_policies() -> dict[str, dict[str, tuple[str | None, str | None]]]:
    expected = {table: {"SELECT": (using, None)} for table, using in IDENTITY_POLICIES.items()}
    expected.update(head_policy_matrix())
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
            assert row["relforcerowsecurity"] == (row["relname"] in FORCED_TABLES)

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
        for table, (commands, _) in head_grant_matrix().items()
        for command in commands
    }
    assert actual_tables == want_tables
    actual_columns = {(r["relname"], r["attname"], r["privilege_type"]) for r in column_grants}
    want_columns = {
        (table, column, "UPDATE")
        for table, (_, columns) in head_grant_matrix().items()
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
    signatures = (*IDENTITY.DEFINER_FUNCTIONS, SENDER_NAME.SENDER_NAME_FUNCTION)
    expected = {"app." + sig.replace(" ", "") for sig in signatures}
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
            for table in sorted(FORCED_TABLES):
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
                "/api/v1/exhibitions",
                headers=alice["headers"],
                json={"name": marker, "id": str(uuid4())},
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


def alembic_upgrade(target: str = "head") -> subprocess.CompletedProcess:
    """在 backend/ 运行 ``alembic upgrade <target>``，返回结果（不检查退出码）。

    子进程环境由 ``local_stack.alembic_child_env`` 生成（EA-SEC-05）：迁移连接串（与 alembic 的
    env.py 一样取自 Settings）必须是字面回环地址，否则抛 CleanupRefused、不启动子进程；
    去掉全部 PG* 变量，连接串显式传入，PGHOSTADDR 等改不了迁移连到哪里。
    """
    url = Settings().migration_database_url.get_secret_value()
    return subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", target],
        cwd=BACKEND,
        # 输出里有中文（StaleSchemaError 的提示）。子进程固定写 UTF-8、这边按 UTF-8 读，
        # 结果不取决于系统代码页：中文 Windows（GBK）上两边编码不一致时读输出会抛
        # UnicodeDecodeError，开发机不设任何环境变量也要能通过。
        env=alembic_child_env(url, {"PYTHONIOENCODING": "utf-8"}),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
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


def test_new_public_objects_are_not_granted_to_api_roles(local_users):  # noqa: F811
    """行为元测试（架构师决定 2.3）：在会回滚的事务里，以迁移角色在 public 新建表、序列、函数，
    断言 anon、authenticated、service_role 和 PUBLIC 对它们都没有任何权限。不留下对象；
    上线前可以对云端库原样运行。"""
    settings, _ = local_users
    suffix = uuid4().hex[:8]
    with connect_local(admin_url(settings)) as conn:
        try:
            conn.execute(f"CREATE TABLE public.probe_t_{suffix} (id int)")
            conn.execute(f"CREATE SEQUENCE public.probe_s_{suffix}")
            conn.execute(
                f"CREATE FUNCTION public.probe_f_{suffix}() RETURNS int LANGUAGE sql AS 'SELECT 1'"
            )
            for role in API_ROLES:
                for privilege in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES"):
                    assert not conn.execute(
                        "SELECT has_table_privilege(%s, %s, %s)",
                        [role, f"public.probe_t_{suffix}", privilege],
                    ).fetchone()[0], (role, "table", privilege)
                for privilege in ("USAGE", "SELECT", "UPDATE"):
                    assert not conn.execute(
                        "SELECT has_sequence_privilege(%s, %s, %s)",
                        [role, f"public.probe_s_{suffix}", privilege],
                    ).fetchone()[0], (role, "sequence", privilege)
                assert not conn.execute(
                    "SELECT has_function_privilege(%s, %s, 'EXECUTE')",
                    [role, f"public.probe_f_{suffix}()"],
                ).fetchone()[0], (role, "function")
            # PUBLIC：表和序列的 ACL 里没有 PUBLIC；函数的 proacl 不能为 NULL（NULL = 内置默认，
            # 对 PUBLIC 可执行），且不含 PUBLIC。
            for relation in (f"probe_t_{suffix}", f"probe_s_{suffix}"):
                public = conn.execute(
                    "SELECT EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a "
                    "WHERE c.oid = %s::regclass AND a.grantee = 0)",
                    [f"public.{relation}"],
                ).fetchone()[0]
                assert not public, relation
            acl = conn.execute(
                "SELECT proacl IS NOT NULL, EXISTS (SELECT 1 FROM aclexplode(proacl) a "
                "WHERE a.grantee = 0) FROM pg_proc WHERE oid = %s::regprocedure",
                [f"public.probe_f_{suffix}()"],
            ).fetchone()
            assert acl == (True, False)
        finally:
            conn.rollback()


def test_api_exposed_schema_inventory(local_users):  # noqa: F811
    """清单断言：public 中没有函数，唯一的关系是 alembic_version；在 Data API 暴露的 schema
    （public、graphql_public）中，对三个 API 角色或 PUBLIC 可执行的函数只有
    graphql_public.graphql。"""
    settings, _ = local_users
    with as_admin(settings) as conn:
        relations = conn.execute(
            """SELECT relname FROM pg_class
               WHERE relnamespace = 'public'::regnamespace
                 AND relkind IN ('r','v','m','S','f','p')"""
        ).fetchall()
        functions = conn.execute(
            "SELECT count(*) AS n FROM pg_proc WHERE pronamespace = 'public'::regnamespace"
        ).fetchone()["n"]
        executable = conn.execute(
            """SELECT DISTINCT p.oid::regprocedure::text AS fn FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname IN ('public', 'graphql_public')
                 AND (has_function_privilege('anon', p.oid, 'EXECUTE')
                      OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
                      OR has_function_privilege('service_role', p.oid, 'EXECUTE')
                      OR EXISTS (SELECT 1 FROM aclexplode(
                              coalesce(p.proacl, acldefault('f', p.proowner))) a
                          WHERE a.grantee = 0))"""
        ).fetchall()
    assert [r["relname"] for r in relations] == ["alembic_version"]
    assert functions == 0
    assert {r["fn"].split("(")[0] for r in executable} == {"graphql_public.graphql"}


def api_identities(settings, alice) -> dict[str, dict[str, str]]:
    """三种 Data API 身份：前端公开 key、登录用户 JWT、service key。"""
    status = local_supabase_status()
    anon = status.get("PUBLISHABLE_KEY") or status["ANON_KEY"]
    service = status["SERVICE_ROLE_KEY"]
    return {
        "anon": {"apikey": anon},
        "authenticated": {"apikey": anon, "Authorization": alice["headers"]["Authorization"]},
        "service_role": {"apikey": service, "Authorization": "Bearer " + service},
    }


def rest_alembic_version_failures(settings, alice) -> list:
    """对 /rest/v1/alembic_version 做读、插、改、删；返回未被拒绝或改动了表的调用。"""
    rest = "/rest/v1/alembic_version"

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
    # service role key 只经只连本机的客户端发送（EA-SEC-05：不读代理环境变量，不跟随重定向）。
    client = local_http_client(settings.supabase_url)
    try:
        for name, headers in api_identities(settings, alice).items():
            for method, query, body in calls:
                response = client.request(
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
        client.close()
        if versions() != original:
            restore()
    return failures


def rpc_probe_failures(settings, alice) -> list:
    """受控的真实 /rest/v1/rpc 探针（架构师决定 2.4），排除“找不到函数”造成的假通过。

    以迁移角色在 public 新建随机名探针函数；先给 anon 授予 EXECUTE，确认 anon 调用返回 200
    （证明 PostgREST 已看到这个函数），再撤销，确认三种身份都得到权限错误 42501。
    返回不符合预期的调用；探针在 finally 中删除。
    """
    name = f"ea_probe_{uuid4().hex[:10]}"
    url = f"/rest/v1/rpc/{name}"
    identities = api_identities(settings, alice)
    failures = []
    client = local_http_client(settings.supabase_url)

    def admin(sql: str) -> None:
        with connect_local(admin_url(settings), autocommit=True) as conn:
            conn.execute(sql)

    try:
        admin(f"CREATE FUNCTION public.{name}() RETURNS integer LANGUAGE sql AS 'SELECT 1'")
        admin(f"GRANT EXECUTE ON FUNCTION public.{name}() TO anon")
        admin("NOTIFY pgrst, 'reload schema'")
        deadline = time.monotonic() + 20
        while True:
            control = client.post(url, headers=identities["anon"], json={}, timeout=10)
            if control.status_code == 200 or time.monotonic() > deadline:
                break
            time.sleep(0.3)
        if control.status_code != 200:
            return [("control: anon with EXECUTE", control.status_code, control.text[:120])]
        admin(f"REVOKE EXECUTE ON FUNCTION public.{name}() FROM anon")
        for who, headers in identities.items():
            response = client.post(url, headers=headers, json={}, timeout=10)
            if response.status_code < 400 or '"42501"' not in response.text:
                failures.append((who, response.status_code, response.text[:120]))
    finally:
        client.close()
        admin(f"DROP FUNCTION IF EXISTS public.{name}()")
        admin("NOTIFY pgrst, 'reload schema'")
    return failures


def test_alembic_version_is_not_reachable_through_the_data_api(local_users):  # noqa: F811
    """真实 Data API（PostgREST /rest/v1）请求：publishable key、登录用户 JWT、service key
    对 public.alembic_version 的读、插入、修改、删除全部被拒绝，表内容不变。"""
    settings, (alice, _) = local_users
    assert rest_alembic_version_failures(settings, alice) == []


def test_new_public_function_is_not_callable_through_the_data_api(local_users):  # noqa: F811
    """QA r4：函数 EXECUTE 默认对 PUBLIC 开放；迁移角色以后在 public 新建的函数经 /rest/v1/rpc
    对三种身份都不可调用（tb0004 的全局默认权限撤销）。"""
    settings, (alice, _) = local_users
    assert rpc_probe_failures(settings, alice) == []


def reopen_like_before_tb0004(settings, reopen_alembic_version: bool) -> None:
    """把库恢复成 tb0004 之前的权限状态并标记为 tb0003（模拟 de6c8f7/aa21f42 建的库）。

    恢复的就是 Supabase 预置的状态：public 中迁移角色的默认权限授予三个 API 角色，
    全局默认的函数 EXECUTE 授予 PUBLIC；不添加真实库里从未有过的授权。

    de6c8f7：tb0003 不撤销任何 public 权限，Supabase 预置默认权限全部生效；
    aa21f42：tb0003 已撤销 alembic_version 和 public 中按 schema 的默认权限，但没有撤销全局的
    “函数对 PUBLIC 可执行”。两者都把全局默认的函数 PUBLIC EXECUTE 恢复。
    """
    with connect_local(admin_url(settings), autocommit=True) as conn:
        conn.execute("ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC")
        if reopen_alembic_version:
            roles = "anon, authenticated, service_role"
            conn.execute(f"GRANT ALL ON public.alembic_version TO {roles}")
            for kind in ("TABLES", "SEQUENCES", "FUNCTIONS"):
                conn.execute(
                    f"ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON {kind} TO {roles}"
                )
        conn.execute("UPDATE public.alembic_version SET version_num = 'tb0003'")


@pytest.mark.parametrize("built_from", ["de6c8f7", "aa21f42"])
def test_databases_built_at_earlier_tb0003_get_locked_by_upgrade(local_users, built_from):  # noqa: F811
    """QA r4 第 1、2 项：停在旧 tb0003 的库升级到 tb0004 后，Data API 读写和 rpc 调用对三种身份
    都被拒绝。

    只升级到 tb0004（架构复核）：本测试验证的是 tb0004 本身；升级到 head 会连带重跑之后的
    revision（例如 tb0005），把“后续迁移能否重跑”混进这个测试。结束时把 revision 恢复为 head。"""
    settings, (alice, _) = local_users
    try:
        reopen_like_before_tb0004(settings, reopen_alembic_version=built_from == "de6c8f7")
        if built_from == "de6c8f7":
            assert rest_alembic_version_failures(settings, alice) != []  # 前提：确实暴露
        result = alembic_upgrade("tb0004")
        assert result.returncode == 0, result.stderr[-2000:]
        with as_admin(settings) as conn:
            revision = conn.execute("SELECT version_num FROM public.alembic_version").fetchone()
        assert revision["version_num"] == "tb0004"
        assert rest_alembic_version_failures(settings, alice) == []
        assert rpc_probe_failures(settings, alice) == []
    finally:
        # 失败路径（例如 upgrade 失败或断言中途失败）也要重新撤销上面打开的授权：只把版本号改回
        # head 会留下一个“标记为最新、权限却是打开的”库，后续测试和开发都看不出来。
        # 所以退回 tb0003，只重跑 tb0004（其中的 REVOKE 对已撤销的权限是空操作，成功路径重跑也无害；
        # 不升级到 head，避免连带重跑 tb0005 等之后的 revision）。重跑成功才把版本号恢复为 head；
        # 失败时库停在 tb0003，/ready 会拒绝它，而不是假装是最新版本。
        stamp(settings, "tb0003")
        if alembic_upgrade("tb0004").returncode == 0:
            stamp(settings, EXPECTED_SCHEMA_REVISION)


def test_multiple_revision_rows_are_not_ready(local_users):  # noqa: F811
    """QA r4 低风险项：版本表多一行时，/ready 和启动自检都拒绝（与每个新连接的检查一致），
    503 的提示写明是“有 2 行”。"""
    settings, _ = local_users
    with TestClient(create_app(settings)) as client:
        try:
            with as_admin(settings) as conn:
                conn.execute("INSERT INTO public.alembic_version VALUES ('extra_row')")
            assert client.get("/api/v1/ready").status_code == 503
            with pytest.raises(StaleSchema) as error:
                with TestClient(create_app(settings)):
                    pass
            assert "有 2 行" in error.value.reason_zh
        finally:
            with as_admin(settings) as conn:
                conn.execute("DELETE FROM public.alembic_version WHERE version_num = 'extra_row'")
        assert client.get("/api/v1/ready").status_code == 200


# ---- EA-SEC-05 后续：alembic 子进程和 ensure_runtime_role 不受 PG* 环境变量影响
#
# 迁移在 alembic 子进程里连库，子进程的 libpq 照样读 PG* 变量（QA EA-QA-15 S1）。这组测试用
# 回环地址上的假数据库（只接受连接就关闭）证明连接去了哪里：连接串指向 127.0.0.1:P（“本机栈”），
# 诱饵是 127.0.0.2:P（PGHOSTADDR/PGHOST/服务文件指向它）和 127.0.0.1:Q（PGPORT 指向它）。
# 不需要真实数据库，也不连任何非本机地址。修复前 PGHOSTADDR 让三个入口都连到诱饵。

PG_ENV_CASES = ["PGHOSTADDR", "PGHOST", "PGPORT", "PGSERVICE"]


def _scripts_module(name: str):
    scripts = str(BACKEND.parent / "scripts")
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    return importlib.import_module(name)


def _set_pg_env(monkeypatch, tmp_path, case: str, other_port: int) -> None:
    for name in [key for key in os.environ if key.upper().startswith("PG")]:
        monkeypatch.delenv(name)
    if case == "PGHOSTADDR":
        monkeypatch.setenv("PGHOSTADDR", "127.0.0.2")
    elif case == "PGHOST":
        monkeypatch.setenv("PGHOST", "127.0.0.2")
    elif case == "PGPORT":
        monkeypatch.setenv("PGPORT", str(other_port))
    else:
        service_file = tmp_path / "pg_service.conf"
        service_file.write_text("[elsewhere]\nhostaddr=127.0.0.2\n", encoding="utf-8")
        monkeypatch.setenv("PGSERVICEFILE", str(service_file))
        monkeypatch.setenv("PGSERVICE", "elsewhere")


@pytest.mark.parametrize("case", PG_ENV_CASES)
@pytest.mark.parametrize("entry", ["alembic_upgrade", "apply_migrations", "ensure_runtime_role"])
def test_pg_env_cannot_redirect_migrations_or_role_setup(monkeypatch, tmp_path, entry, case):
    from team_support import CleanupRefused
    from test_cleanup_local_only import listening

    local_supabase = _scripts_module("local_supabase")
    with (
        listening("127.0.0.1", mode="close") as real,
        listening("127.0.0.2", port=real.port, mode="close") as decoy,
        listening("127.0.0.1", mode="close") as decoy_port,
    ):
        dsn = f"postgresql://postgres:x@127.0.0.1:{real.port}/postgres"
        url = dsn.replace("postgresql://", "postgresql+psycopg://", 1)
        monkeypatch.setenv("MIGRATION_DATABASE_URL", url)
        _set_pg_env(monkeypatch, tmp_path, case, decoy_port.port)
        error = None
        try:
            if entry == "alembic_upgrade":
                alembic_upgrade()
            elif entry == "apply_migrations":
                local_supabase.apply_migrations({"MIGRATION_DATABASE_URL": url})
            else:
                local_supabase.ensure_runtime_role(dsn, "pw")
        except Exception as raised:  # noqa: BLE001 - 假数据库会关闭连接，只关心连到了哪里
            error = raised
    assert decoy.requests == [] and decoy_port.requests == [], f"{case} 把 {entry} 的连接改到了诱饵"
    if entry == "ensure_runtime_role" and case == "PGSERVICE":
        # 进程内连接设置了 PGSERVICE/PGSERVICEFILE 就拒绝（与 connect_local 相同）。
        assert isinstance(error, CleanupRefused) and real.requests == []
    else:
        assert real.requests, f"{entry} 没有连到连接串里的本机数据库"


@pytest.mark.parametrize("case", PG_ENV_CASES)
def test_migrations_and_role_setup_reach_local_stack_despite_pg_env(
    local_users,  # noqa: F811
    monkeypatch,
    tmp_path,
    case,
):
    """真实本地栈：设了 PG* 变量时，alembic_upgrade、apply_migrations、ensure_runtime_role 都成功。

    库已是 head，升级是空操作；ensure_runtime_role 用当前运行角色密码，不改变任何东西。
    诱饵能绑定时（Windows 可以；Linux 上 127.0.0.2 与 Docker 的 0.0.0.0 同端口冲突，绑不上）
    同时断言诱饵 0 个连接；绑不上时，指向 127.0.0.2 的连接也会落到同一个本机栈，这里只断言成功。
    PGSERVICE：两个 alembic 入口去掉了 PG* 变量照常成功，进程内的 ensure_runtime_role 拒绝运行。
    """
    from team_support import CleanupRefused

    settings, _ = local_users
    local_supabase = _scripts_module("local_supabase")
    db_url = local_supabase_status()["DB_URL"]
    port = make_url(db_url).port
    password = make_url(settings.database_url.get_secret_value()).password
    migration_url = settings.migration_database_url.get_secret_value()
    try:
        decoy = socket.socket()
        decoy.bind(("127.0.0.2", port))
        decoy.listen()
        decoy.settimeout(0)
    except OSError:
        decoy.close()
        decoy = None
    try:
        _set_pg_env(monkeypatch, tmp_path, case, port + 1)
        result = alembic_upgrade()
        assert result.returncode == 0, result.stderr[-2000:]
        local_supabase.apply_migrations({"MIGRATION_DATABASE_URL": migration_url})
        if case == "PGSERVICE":
            with pytest.raises(CleanupRefused, match="PGSERVICE"):
                local_supabase.ensure_runtime_role(db_url, password)
        else:
            local_supabase.ensure_runtime_role(db_url, password)
        if decoy is not None:
            with pytest.raises(BlockingIOError):
                decoy.accept()
    finally:
        if decoy is not None:
            decoy.close()
