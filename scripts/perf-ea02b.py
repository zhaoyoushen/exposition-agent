"""EA-02b 性能抽查（仅限本机测试栈，不进 CI）：1 万条客户的列表/导出耗时和删除路径的外键索引评估。

用法（仓库根目录；先用 ``--keep`` 留下独立测试栈）::

    uv run --project backend python scripts/test-integration.py --keep -k test_team_structure
    uv run --project backend python scripts/perf-ea02b.py              # 测量并清理
    uv run --project backend python scripts/perf-ea02b.py --json out.json

做什么（ADR 0014 第 12 节第 21 项、实现复核“延后”一行，架构师 2026-12-23 的判定规则）：

1. 在测试栈上创建两个虚构账号（``perf-*@example.test``），各自得到一个团队；每个团队一个展会、
   N 个已确认客户。每个客户 3 条记录、1 份已确认草稿、1 次成功运行、1 份滚动摘要；团队 A 另有
   2,000 条随手记，其中 1,000 条已分配（``routed_message_id`` 有值）。数据全部虚构。
2. 两个数据量：小（A、B 各 10,000 客户）和大（B 再加 10,000，即 B 翻倍）。
3. 每个数据量下，以 ``app_runtime`` 在 RLS 下测量：
   - 删除一个客户、删除一条客户记录、删除一条随手记原文：``EXPLAIN (ANALYZE, FORMAT JSON)``，
     在事务里执行后回滚，取 5 次的中位数；按约束名列出每个外键触发器的耗时。
     ``SET CONSTRAINTS ALL IMMEDIATE`` 让可延迟的检查也在语句内执行、计入测量；
   - 经真实服务层（``LeadService`` + ``SqlLeadUnitOfWork``）的列表首页、深分页和导出（含生成 xlsx）。
4. 大数据量下再逐个建候选索引，重测删除，比较前后；测完删掉候选索引（不改迁移）。

判定规则（测量前定下）：大数据量下，某个候选对应的外键触发器占删除语句耗时 >= 20%，或者删除一个客户时
该触发器 >= 5 ms，就把这个索引放进 tb0007；否则不加，数字写进 ADR 0014 的“延后”一行。

安全（EA-SEC-05 的本机规则）：只接受 ``scripts/test-integration.py`` 建的独立测试栈
（``--workdir`` 默认 ``.tools/supabase-test``，其他目录拒绝），并把它写进 ``TEST_SUPABASE_WORKDIR``，
让 ``local_stack.stack_status()`` 核对的就是这个栈。所有 psycopg 连接经 ``local_stack.connect_local``
（host/hostaddr/port 显式给出、核对 ``supabase status`` 的 DB_URL 和连上后的对端），
带 service role key 的 Auth 请求经 ``local_stack.local_http_client``（不读代理环境、不跟随重定向）。
服务层测量用的 asyncpg 连接（``app_runtime``，只有本次随机生成的密码）按同一个 DB_URL 端口显式连 127.0.0.1。
迁移角色只用来重设测试栈里 ``app_runtime`` 的密码（与 test-integration.py 相同）、建/删候选索引和
最后清理；业务数据由 ``app_runtime`` 在 RLS 下写入。结束时（含失败）删除本次创建的团队和账号。
"""

# ruff: noqa: E501  -- 造数 SQL 按列对齐，折行反而难读；本脚本不进 CI。

from __future__ import annotations

import argparse
import asyncio
import json
import os
import secrets
import statistics
import sys
import time
import tracemalloc
from pathlib import Path
from urllib.parse import urlparse
from uuid import UUID

import httpx
from psycopg import sql
from psycopg.rows import dict_row

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend" / "tests"))
sys.path.insert(0, str(ROOT / "backend" / "src"))
# 本机连接工具在 scripts/local_stack.py（EA-SEC-05 第二个 PR 从 backend/tests 移过来）；
# 放在最前面，明确从这里导入。
sys.path.insert(0, str(ROOT / "scripts"))

from local_stack import connect_local, local_http_client, stack_status  # noqa: E402
from team_support import delete_test_users  # noqa: E402

TEST_WORKDIR = ROOT / ".tools" / "supabase-test"
LOOPBACK = "127.0.0.1"
REPEAT = 5
NOTES = 2000

# 候选索引：约束名 → (索引名, 建索引语句)。约束名按 PostgreSQL 默认命名规则，启动时核对存在。
CANDIDATES = {
    "messages_team_id_routed_message_id_fkey": (
        "perf_messages_routed",
        "CREATE INDEX perf_messages_routed ON app.messages(team_id, routed_message_id) "
        "WHERE routed_message_id IS NOT NULL",
    ),
    "lead_drafts_team_id_trigger_message_id_conversation_id_con_fkey": (
        "perf_drafts_trigger",
        "CREATE INDEX perf_drafts_trigger ON app.lead_drafts(team_id, trigger_message_id) "
        "WHERE trigger_message_id IS NOT NULL",
    ),
    "conversation_summaries_team_id_through_message_id_fkey": (
        "perf_summaries_through",
        "CREATE INDEX perf_summaries_through "
        "ON app.conversation_summaries(team_id, through_message_id)",
    ),
    "lead_drafts_team_id_lead_id_fkey": (
        "perf_drafts_lead",
        "CREATE INDEX perf_drafts_lead ON app.lead_drafts(team_id, lead_id)",
    ),
    "leads_confirmed_draft_fk": (
        "perf_leads_confirmed_draft",
        "CREATE INDEX perf_leads_confirmed_draft ON app.leads(team_id, confirmed_draft_id) "
        "WHERE confirmed_draft_id IS NOT NULL",
    ),
    "processing_runs_team_id_draft_id_fkey": (
        "perf_runs_draft",
        "CREATE INDEX perf_runs_draft ON app.processing_runs(team_id, draft_id) "
        "WHERE draft_id IS NOT NULL",
    ),
}


def stack_dsn(user: str | None = None, password: str | None = None) -> str:
    """本机测试栈的连接串：取 ``supabase status`` 的 DB_URL，可换成别的用户和密码。

    只写 host/port（不写 hostaddr）：``connect_local`` 和 ``delete_test_users`` 自己显式加
    hostaddr、核对 DB_URL，连接串里带 hostaddr 反而会被拒绝。
    """
    endpoint = urlparse(stack_status()["DB_URL"])
    return (
        f"postgresql://{user or endpoint.username}:{password or endpoint.password}"
        f"@{endpoint.hostname}:{endpoint.port}{endpoint.path or '/postgres'}"
    )


def reset_runtime_password(admin: str, password: str) -> None:
    """给测试栈的 app_runtime 设新密码（与 scripts/local_supabase.ensure_runtime_role 相同的规则）。

    已有角色带任何特权时拒绝使用；连接经 connect_local。只对 --workdir 核对过的测试栈调用。
    """
    with connect_local(admin, autocommit=True) as conn:
        role = conn.execute(
            "SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole "
            "FROM pg_roles WHERE rolname='app_runtime'"
        ).fetchone()
        if role and any(role):
            raise RuntimeError("Existing app_runtime has elevated permissions; refusing to use it")
        command = (
            "ALTER ROLE app_runtime PASSWORD {}"
            if role
            else "CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE "
            "NOINHERIT NOBYPASSRLS PASSWORD {}"
        )
        conn.execute(sql.SQL(command).format(sql.Literal(password)))
        conn.execute("GRANT CONNECT ON DATABASE postgres TO app_runtime")


def lead_template() -> dict:
    from app.modules.leads.application.contracts import LeadFieldsV1

    blank = {name: None for name in LeadFieldsV1.model_fields}
    return LeadFieldsV1.model_validate(blank).model_dump(mode="json")


def seed_team(runtime: str, user_id: str, team_id: str, start: int, count: int) -> str:
    """以 app_runtime 在 RLS 下为一个团队写入 count 个客户（编号从 start 开始）；返回展会 ID。"""
    template = json.dumps(lead_template())
    with connect_local(runtime, row_factory=dict_row) as conn, conn.transaction():
        conn.execute("SELECT set_config('app.user_id', %s, true)", [user_id])
        p = {"t": team_id, "u": user_id, "a": start, "b": start + count - 1, "tpl": template}
        conn.execute(
            """INSERT INTO app.exhibitions(id,team_id,created_by,name,timezone,created_at,updated_at)
               VALUES (md5(%(t)s||'E')::uuid,%(t)s::uuid,%(u)s::uuid,'性能抽查展会','Europe/Berlin',now(),now())
               ON CONFLICT (id) DO NOTHING""",
            p,
        )
        conn.execute(
            """INSERT INTO app.leads(id,team_id,created_by,exhibition_id)
               SELECT md5(%(t)s||'L'||i)::uuid,%(t)s::uuid,%(u)s::uuid,md5(%(t)s||'E')::uuid
               FROM generate_series(%(a)s::int,%(b)s::int) i""",
            p,
        )
        conn.execute(
            """INSERT INTO app.conversations(id,team_id,created_by,kind,exhibition_id,lead_id)
               SELECT md5(%(t)s||'C'||i)::uuid,%(t)s::uuid,%(u)s::uuid,'lead',md5(%(t)s||'E')::uuid,
                      md5(%(t)s||'L'||i)::uuid
               FROM generate_series(%(a)s::int,%(b)s::int) i""",
            p,
        )
        conn.execute(
            """INSERT INTO app.messages(id,team_id,created_by,conversation_id,conversation_kind,
                                        client_message_id,content,original_content,capture_kind,
                                        sequence,captured_at)
               SELECT md5(%(t)s||'M'||i||'-'||s)::uuid,%(t)s::uuid,%(u)s::uuid,md5(%(t)s||'C'||i)::uuid,'lead',
                      md5(%(t)s||'K'||i||'-'||s)::uuid,'虚构客户记录 '||i||'-'||s,
                      '虚构客户记录 '||i||'-'||s,'text',s,
                      now() - make_interval(mins => i) + make_interval(secs => s)
               FROM generate_series(%(a)s::int,%(b)s::int) i, generate_series(1,3) s""",
            p,
        )
        conn.execute(
            """INSERT INTO app.lead_drafts(id,team_id,created_by,lead_id,conversation_id,base_version,
                                           candidate_data,trigger_message_id,trigger_message_kind,
                                           confirmer_id)
               SELECT md5(%(t)s||'D'||i)::uuid,%(t)s::uuid,%(u)s::uuid,md5(%(t)s||'L'||i)::uuid,
                      md5(%(t)s||'C'||i)::uuid,0,
                      %(tpl)s::jsonb || jsonb_build_object('company','虚构公司 '||i,
                                                           'contact_name','联系人 '||i),
                      md5(%(t)s||'M'||i||'-3')::uuid,'lead',%(u)s::uuid
               FROM generate_series(%(a)s::int,%(b)s::int) i""",
            p,
        )
        conn.execute(
            """UPDATE app.lead_drafts SET status='confirmed'
               WHERE team_id=%(t)s::uuid AND status='pending'
                 AND id IN (SELECT md5(%(t)s||'D'||i)::uuid FROM generate_series(%(a)s::int,%(b)s::int) i)""",
            p,
        )
        conn.execute(
            """UPDATE app.leads l SET confirmed_data=d.candidate_data, version=l.version+1,
                      confirmed_draft_id=d.id, updated_at=now() - make_interval(secs => d.n)
               FROM (SELECT md5(%(t)s||'D'||i)::uuid AS id, md5(%(t)s||'L'||i)::uuid AS lead_id,
                            i AS n, dd.candidate_data
                     FROM generate_series(%(a)s::int,%(b)s::int) i
                     JOIN app.lead_drafts dd ON dd.team_id=%(t)s::uuid
                          AND dd.id=md5(%(t)s||'D'||i)::uuid) d
               WHERE l.team_id=%(t)s::uuid AND l.id=d.lead_id""",
            p,
        )
        conn.execute(
            """INSERT INTO app.processing_runs(id,team_id,created_by,message_id,attempt_id,status,
                                               model_id,prompt_version,draft_id,calls)
               SELECT md5(%(t)s||'R'||i)::uuid,%(t)s::uuid,%(u)s::uuid,md5(%(t)s||'M'||i||'-3')::uuid,
                      md5(%(t)s||'A'||i)::uuid,'succeeded','perf','perf',
                      md5(%(t)s||'D'||i)::uuid,1
               FROM generate_series(%(a)s::int,%(b)s::int) i""",
            p,
        )
        conn.execute(
            """INSERT INTO app.conversation_summaries(team_id,conversation_id,content,through_sequence,
                                                      through_message_id,version,model_id,
                                                      prompt_version,updated_by)
               SELECT %(t)s::uuid,md5(%(t)s||'C'||i)::uuid,'虚构摘要 '||i,2,
                      md5(%(t)s||'M'||i||'-2')::uuid,1,'perf','perf',%(u)s::uuid
               FROM generate_series(%(a)s::int,%(b)s::int) i""",
            p,
        )
        return conn.execute("SELECT md5(%s||'E')::uuid AS id", [team_id]).fetchone()["id"]


def seed_notes(runtime: str, user_id: str, team_id: str, leads: int) -> None:
    """团队 A 的随手记：NOTES 条，前一半已分配给客户 1..NOTES/2 的第 1 条记录。"""
    with connect_local(runtime) as conn, conn.transaction():
        conn.execute("SELECT set_config('app.user_id', %s, true)", [user_id])
        p = {
            "t": team_id,
            "u": user_id,
            "n": NOTES,
            "half": min(NOTES // 2, leads),
        }  # 小数据量试跑时客户少于 1,000
        conn.execute(
            """INSERT INTO app.conversations(id,team_id,created_by,kind,exhibition_id,notes_holder_id)
               VALUES (md5(%(t)s||'N')::uuid,%(t)s::uuid,%(u)s::uuid,'notes',md5(%(t)s||'E')::uuid,%(u)s::uuid)""",
            p,
        )
        conn.execute(
            """INSERT INTO app.messages(id,team_id,created_by,conversation_id,conversation_kind,
                                        notes_holder_id,client_message_id,content,original_content,
                                        capture_kind,sequence,captured_at,resolution,routed_message_id)
               SELECT md5(%(t)s||'P'||j)::uuid,%(t)s::uuid,%(u)s::uuid,md5(%(t)s||'N')::uuid,'notes',%(u)s::uuid,
                      md5(%(t)s||'Q'||j)::uuid,'虚构随手记 '||j,'虚构随手记 '||j,'text',j,now(),
                      CASE WHEN j <= %(half)s::int THEN 'customer' ELSE 'needs_selection' END,
                      CASE WHEN j <= %(half)s::int THEN md5(%(t)s||'M'||j||'-1')::uuid END
               FROM generate_series(1,%(n)s::int) j""",
            p,
        )


def explain_delete(runtime: str, user_id: str, statement: str, params: list) -> dict:
    """在会回滚的事务里 EXPLAIN ANALYZE 一条 DELETE；返回总耗时和每个约束触发器的耗时（ms）。"""
    with connect_local(runtime) as conn:
        with conn.transaction(force_rollback=True):
            conn.execute("SELECT set_config('app.user_id', %s, true)", [user_id])
            conn.execute("SET CONSTRAINTS ALL IMMEDIATE")
            plan = conn.execute("EXPLAIN (ANALYZE, FORMAT JSON) " + statement, params).fetchone()[
                0
            ][0]
    triggers: dict[str, float] = {}
    for trigger in plan.get("Triggers", []):
        name = trigger.get("Constraint Name") or trigger["Trigger Name"]
        triggers[name] = triggers.get(name, 0.0) + trigger["Time"]
    return {"total": plan["Execution Time"], "triggers": triggers}


def median_runs(runs: list[dict]) -> dict:
    names = sorted({name for run in runs for name in run["triggers"]})
    return {
        "total_ms": round(statistics.median(run["total"] for run in runs), 3),
        "triggers_ms": {
            name: round(statistics.median(run["triggers"].get(name, 0.0) for run in runs), 3)
            for name in names
        },
    }


def measure_deletes(runtime: str, user_id: str, team_id: str) -> dict:
    """三种删除各测 REPEAT 次（不同的行，先热身一次），取中位数。"""
    leads = [f"{team_id}L{i}" for i in (17, 433, 1777, 5003, 8111, 9001)]
    cases = {
        "delete_lead": (
            "DELETE FROM app.leads WHERE team_id=%s AND id=md5(%s)::uuid",
            [[team_id, key] for key in leads],
        ),
        # 客户 1..1000 的第 1 条记录被随手记的 routed_message_id 引用，SET NULL 真的会改行。
        "delete_lead_message": (
            "DELETE FROM app.messages WHERE team_id=%s AND id=md5(%s)::uuid",
            [[team_id, f"{team_id}M{i}-1"] for i in (11, 222, 333, 444, 555, 666)],
        ),
        "delete_note": (
            "DELETE FROM app.messages WHERE team_id=%s AND id=md5(%s)::uuid",
            [[team_id, f"{team_id}P{j}"] for j in (1201, 1302, 1403, 1504, 1605, 1706)],
        ),
    }
    result = {}
    for name, (statement, params) in cases.items():
        runs = [explain_delete(runtime, user_id, statement, args) for args in params]
        result[name] = median_runs(runs[1:])  # 第一次是热身（RI 查询计划缓存、冷缓冲区）
    return result


async def measure_reads(runtime_async: str, user_id: str, exhibition_id: UUID) -> dict:
    """经真实服务层测列表和导出；与生产相同的 SqlLeadUnitOfWork（每次一个短事务，load_actor）。"""
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from app.modules.leads.application.service import LeadService
    from app.modules.leads.infrastructure.export import export_workbook
    from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork

    engine = create_async_engine(runtime_async, hide_parameters=True)
    try:
        factory = async_sessionmaker(engine, expire_on_commit=False)
        service = LeadService(SqlLeadUnitOfWork(factory, UUID(user_id)), extractor=None)

        async def timed(call) -> float:
            started = time.perf_counter()
            await call()
            return (time.perf_counter() - started) * 1000

        result = {}
        for label, offset in (("list_first_page", 0), ("list_offset_9900", 9900)):
            await service.list(exhibition_id, offset, 20)
            samples = [
                await timed(lambda o=offset: service.list(exhibition_id, o, 20))
                for _ in range(REPEAT)
            ]
            result[label + "_ms"] = round(statistics.median(samples), 1)
        # 计时和内存分开测：tracemalloc 会拖慢每次分配，开着它计时会把导出时间放大好几倍。
        rows_ms, book_ms = [], []
        for attempt in range(REPEAT + 1):
            started = time.perf_counter()
            rows = await service.export_rows(exhibition_id)
            middle = time.perf_counter()
            content = export_workbook(rows[0])
            ended = time.perf_counter()
            if attempt:  # 第一次是热身
                rows_ms.append((middle - started) * 1000)
                book_ms.append((ended - middle) * 1000)
        result["export_rows_ms"] = round(statistics.median(rows_ms), 1)
        result["export_workbook_ms"] = round(statistics.median(book_ms), 1)
        result["export_ms"] = round(
            statistics.median(a + b for a, b in zip(rows_ms, book_ms, strict=True)), 1
        )
        tracemalloc.start()
        rows = await service.export_rows(exhibition_id)
        content = export_workbook(rows[0])
        result["export_peak_mb"] = round(tracemalloc.get_traced_memory()[1] / 2**20, 1)
        tracemalloc.stop()
        result["export_rows"] = len(rows[0])
        result["export_bytes"] = len(content)
        return result
    finally:
        await engine.dispose()


def explain_list(runtime: str, user_id: str, team_id: str, exhibition_id: UUID) -> list[str]:
    """导出用的列表查询（10,001 行）的执行计划；main 上没有 FIRST_RECORD_JOIN 时返回空。"""
    try:
        from app.modules.leads.infrastructure.repository import (
            FIRST_RECORD_COLUMNS,
            FIRST_RECORD_JOIN,
        )
    except ImportError:
        return []
    statement = (
        "EXPLAIN (ANALYZE, BUFFERS) SELECT l.*, EXISTS(SELECT 1 FROM app.lead_drafts d "
        "WHERE d.team_id=l.team_id AND d.lead_id=l.id AND d.status='pending') AS has_draft, "
        f"{FIRST_RECORD_COLUMNS} FROM (SELECT * FROM app.leads WHERE team_id=%s "
        "AND exhibition_id=%s ORDER BY updated_at DESC,id LIMIT 10001) l "
        f"{FIRST_RECORD_JOIN} ORDER BY l.updated_at DESC,l.id"
    )
    with connect_local(runtime) as conn, conn.transaction(force_rollback=True):
        conn.execute("SELECT set_config('app.user_id', %s, true)", [user_id])
        return [row[0] for row in conn.execute(statement, [team_id, exhibition_id])]


def set_candidates(admin: str, names: list[str], *, present: bool) -> None:
    with connect_local(admin, autocommit=True) as conn:
        for constraint in names:
            index, ddl = CANDIDATES[constraint]
            conn.execute(f"DROP INDEX IF EXISTS app.{index}")
            if present:
                conn.execute(ddl)
        conn.execute(
            "ANALYZE app.messages, app.lead_drafts, app.leads, "
            "app.processing_runs, app.conversation_summaries"
        )


def check_constraints(admin: str) -> None:
    with connect_local(admin) as conn:
        found = {
            row[0]
            for row in conn.execute(
                "SELECT conname FROM pg_constraint WHERE connamespace='app'::regnamespace"
            )
        }
    missing = sorted(set(CANDIDATES) - found)
    if missing:
        raise RuntimeError(f"constraint names changed, update CANDIDATES: {missing}")


def create_user(auth: httpx.Client, headers: dict, label: str) -> str:
    response = auth.post(
        "/admin/users",
        headers=headers,
        json={
            "email": f"perf-{label}-{secrets.token_hex(4)}@example.test",
            "password": secrets.token_hex(16) + "Aa1!",
            "email_confirm": True,
        },
    )
    response.raise_for_status()
    return response.json()["id"]


def ensure_team(runtime: str, user_id: str) -> str:
    with connect_local(runtime) as conn, conn.transaction():
        conn.execute("SELECT set_config('app.user_id', %s, true)", [user_id])
        return str(conn.execute("SELECT app.ensure_team()").fetchone()[0])


def require_test_stack(workdir: Path) -> None:
    """只接受 test-integration.py 建的独立测试栈，拒绝开发栈或其他目录。

    原因：main() 会用 reset_runtime_password 重设这个栈里 app_runtime 的密码；如果指向开发栈
    （仓库根目录），backend/.env 里的密码随即失效，开发后端连不上数据库。
    判断两件事：目录是 ``.tools/supabase-test``，且其 config.toml 的 project_id 以
    ``exhibition-leads-test-`` 开头（test-integration.py 生成的名字）。
    """
    resolved = workdir.resolve()
    config = resolved / "supabase" / "config.toml"
    project_id = ""
    if config.is_file():
        for line in config.read_text(encoding="utf-8").splitlines():
            if line.strip().startswith("project_id"):
                project_id = line.split("=", 1)[1].strip().strip('"')
                break
    if resolved.parts[-2:] != (".tools", "supabase-test") or not project_id.startswith(
        "exhibition-leads-test-"
    ):
        raise SystemExit(
            f"refusing --workdir {workdir}: only the isolated test stack created by "
            "scripts/test-integration.py (.tools/supabase-test) is allowed, because this script "
            "resets its app_runtime password"
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--leads", type=int, default=10_000, help="每个团队的客户数（小数据量）")
    parser.add_argument("--json", type=Path, help="把结果写到这个文件")
    parser.add_argument("--skip-reads", action="store_true", help="只测删除路径")
    parser.add_argument(
        "--reads-only", action="store_true", help="只造小数据量并测列表/导出（对比 main 的基线用）"
    )
    parser.add_argument(
        "--workdir",
        type=Path,
        default=TEST_WORKDIR,
        help=(
            "测试栈目录（默认本仓库的 .tools/supabase-test）。只接受 scripts/test-integration.py "
            "生成的独立测试栈（目录名 .tools/supabase-test、project_id 以 exhibition-leads-test- "
            "开头）：本脚本会重设该栈 app_runtime 的密码，指向开发栈会让开发后端连不上数据库"
        ),
    )
    args = parser.parse_args()

    require_test_stack(args.workdir)
    # 第一次调用 stack_status() 之前设置：local_stack 读这个变量决定核对哪个栈（结果按进程缓存）。
    os.environ["TEST_SUPABASE_WORKDIR"] = str(args.workdir.resolve())
    status = stack_status()
    admin = stack_dsn()
    auth_url = status["API_URL"].rstrip("/") + "/auth/v1"
    password = secrets.token_urlsafe(24)
    reset_runtime_password(admin, password)
    runtime = stack_dsn("app_runtime", password)
    port = urlparse(status["DB_URL"]).port
    runtime_async = f"postgresql+asyncpg://app_runtime:{password}@{LOOPBACK}:{port}/postgres"
    check_constraints(admin)

    headers = {
        "apikey": status["SERVICE_ROLE_KEY"],
        "Authorization": "Bearer " + status["SERVICE_ROLE_KEY"],
    }
    users: list[str] = []
    report: dict = {"leads_per_team": args.leads, "repeat": REPEAT, "volumes": {}}
    try:
        # 请求带 service role key：local_http_client 不读代理等环境变量、不跟随重定向，
        # 地址必须与 supabase status 的 API_URL 一致。
        with local_http_client(auth_url) as auth:
            users = [create_user(auth, headers, "a"), create_user(auth, headers, "b")]
        team_a, team_b = (ensure_team(runtime, user) for user in users)
        started = time.perf_counter()
        exhibition_a = seed_team(runtime, users[0], team_a, 1, args.leads)
        seed_notes(runtime, users[0], team_a, args.leads)
        seed_team(runtime, users[1], team_b, 1, args.leads)
        print(f"seeded small volume in {time.perf_counter() - started:.0f}s", flush=True)
        set_candidates(admin, list(CANDIDATES), present=False)

        def save() -> None:
            if args.json:
                text = json.dumps(report, ensure_ascii=False, indent=2, default=str)
                args.json.write_text(text, encoding="utf-8")

        if args.reads_only:
            report["volumes"]["small"] = {
                "reads": asyncio.run(measure_reads(runtime_async, users[0], exhibition_a))
            }
            print("small", json.dumps(report["volumes"]["small"], ensure_ascii=False), flush=True)
            plan = explain_list(runtime, users[0], team_a, exhibition_a)
            report["volumes"]["small"]["list_plan"] = plan
            print("\n".join(plan), flush=True)
            save()
            return 0

        def volume(label: str) -> dict:
            data = {"deletes_without_candidates": measure_deletes(runtime, users[0], team_a)}
            if not args.skip_reads:
                data["reads"] = asyncio.run(measure_reads(runtime_async, users[0], exhibition_a))
            print(label, json.dumps(data, ensure_ascii=False), flush=True)
            return data

        report["volumes"]["small"] = volume("small")
        save()
        seed_team(runtime, users[1], team_b, args.leads + 1, args.leads)
        report["volumes"]["large"] = large = volume("large")
        save()
        per_candidate = {}
        for constraint in CANDIDATES:
            set_candidates(admin, [constraint], present=True)
            per_candidate[constraint] = measure_deletes(runtime, users[0], team_a)
            print(constraint, json.dumps(per_candidate[constraint]), flush=True)
            set_candidates(admin, [constraint], present=False)
        large["deletes_with_single_candidate"] = per_candidate
        set_candidates(admin, list(CANDIDATES), present=True)
        large["deletes_with_all_candidates"] = measure_deletes(runtime, users[0], team_a)
        set_candidates(admin, list(CANDIDATES), present=False)
        report["decision"] = decide(large["deletes_without_candidates"])
        print("decision", json.dumps(report["decision"], ensure_ascii=False), flush=True)
        save()
    finally:
        # 清理时临时建上候选索引：没有它们时级联删除几万行要扫很多次全表（本身就是测量要回答的问题）。
        set_candidates(admin, list(CANDIDATES), present=True)
        try:
            delete_test_users(admin, auth_url, headers, users)
        finally:
            set_candidates(admin, list(CANDIDATES), present=False)
    return 0


def decide(deletes: dict) -> dict:
    """按预先定下的规则逐个判定候选：>= 20% 语句耗时，或删除一个客户时 >= 5 ms。"""
    decision = {}
    for constraint in CANDIDATES:
        worst_share, lead_ms = 0.0, deletes["delete_lead"]["triggers_ms"].get(constraint, 0.0)
        for case in deletes.values():
            spent = case["triggers_ms"].get(constraint, 0.0)
            if case["total_ms"]:
                worst_share = max(worst_share, spent / case["total_ms"])
        decision[constraint] = {
            "max_share_pct": round(worst_share * 100, 1),
            "delete_lead_ms": lead_ms,
            "add_index": worst_share >= 0.20 or lead_ms >= 5.0,
        }
    return decision


if __name__ == "__main__":
    raise SystemExit(main())
