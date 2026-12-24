"""EA-19 性能抽查（仅限本机测试栈，不进 CI）：1 万位客户时客户列表四个筛选、搜索和导出前计数的耗时。

用法（仓库根目录；先用 ``--keep`` 留下独立测试栈）::

    uv run --project backend python scripts/test-integration.py --keep -k test_lead_list_filters
    uv run --project backend python scripts/perf-ea19.py              # 测量并清理
    uv run --project backend python scripts/perf-ea19.py --json out.json

判定规则（架构师对 EA-19 提案 Q13 的答复，测量前定下）：一个展会 1 万位客户时，``filter=mine``
第一页 5 次的中位数超过 300 ms，就带着数字回去商量办法，不自行修改（没有预先批准的迁移）；
不超过就只把数字写进开发记录。四个筛选、``q`` 和导出前计数的数字无论如何都报。

造数（全部虚构）：沿用 ``perf-ea02b.py`` 的 ``seed_team``——团队 A 一个展会、1 万位已确认客户，
每位 3 条记录。再加一名成员 C（迁移角色直接写 ``team_members``），把其中 9,990 位客户的创建人和
全部记录改成 C；另给 500 位客户加一份轮到 C 确认的待确认草稿、10 位加轮到 A 的。这样 A 的
“我录的”和成员 C 的情形都测到：A（管理员）只有 10 位“我录的”，第一页要扫过几乎全部客户，是
``mine`` 的最坏情况；C 的“我录的”几乎全是，第一页很快凑满。

测量经真实服务层（``LeadService`` + ``SqlLeadUnitOfWork``，app_runtime 在 RLS 下，每次一个短事务），
先热身一次，再取 5 次的中位数。安全规则同 ``perf-ea02b.py``（只接受 test-integration.py 建的独立
测试栈；连接经 ``local_stack``；结束时含失败删除本次创建的团队和账号）。
"""

from __future__ import annotations

import argparse
import asyncio
import importlib.util
import json
import os
import secrets
import statistics
import sys
import time
from pathlib import Path
from urllib.parse import urlparse
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location(
    "perf_ea02b", ROOT / "scripts" / "perf-ea02b.py"
)
perf = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(
    perf
)  # 同时把 backend/src、backend/tests、scripts 放进 sys.path

from local_stack import connect_local, local_http_client, stack_status
from team_support import delete_test_users

REPEAT = 5
THRESHOLD_MS = 300.0
OTHER_PENDING, OWN_PENDING, OWN_LEADS = 500, 10, 10


def add_member(admin: str, team_id: str, user_id: str) -> None:
    with connect_local(admin, autocommit=True) as conn:
        conn.execute(
            "INSERT INTO app.team_members(team_id,user_id,role,membership_epoch) "
            "VALUES (%s,%s,'member',gen_random_uuid())",
            [team_id, user_id],
        )


def reshape(admin: str, team_id: str, owner: str, member: str, leads: int) -> None:
    """把客户 OWN_LEADS+1..N 转给成员 C（创建人和记录作者），再加待确认草稿。"""
    p = {"t": team_id, "a": owner, "c": member, "own": OWN_LEADS, "n": leads}
    with connect_local(admin) as conn, conn.transaction():
        conn.execute(
            """UPDATE app.leads SET created_by=%(c)s::uuid WHERE team_id=%(t)s::uuid
               AND id IN (SELECT md5(%(t)s||'L'||i)::uuid
                          FROM generate_series(%(own)s::int+1,%(n)s::int) i)""",
            p,
        )
        # 已确认草稿的触发记录外键带着作者；先把这些客户草稿的触发记录置空（两列同为空是允许的）。
        conn.execute(
            """UPDATE app.lead_drafts SET trigger_message_id=NULL, trigger_message_kind=NULL
               WHERE team_id=%(t)s::uuid
               AND lead_id IN (SELECT md5(%(t)s||'L'||i)::uuid
                               FROM generate_series(%(own)s::int+1,%(n)s::int) i)""",
            p,
        )
        conn.execute(
            """UPDATE app.messages SET created_by=%(c)s::uuid WHERE team_id=%(t)s::uuid
               AND conversation_id IN (SELECT md5(%(t)s||'C'||i)::uuid
                                       FROM generate_series(%(own)s::int+1,%(n)s::int) i)""",
            p,
        )
        # 待确认草稿：客户 1000..1499 轮到 C，客户 5000..5009 轮到 A（没有触发记录，两列同为空）。
        for first, count, confirmer in (
            (1000, OTHER_PENDING, member),
            (5000, OWN_PENDING, owner),
        ):
            conn.execute(
                """INSERT INTO app.lead_drafts(id,team_id,created_by,lead_id,conversation_id,
                                               base_version,candidate_data,confirmer_id)
                   SELECT md5(%(t)s||'PD'||i)::uuid,%(t)s::uuid,%(by)s::uuid,
                          md5(%(t)s||'L'||i)::uuid,md5(%(t)s||'C'||i)::uuid,1,
                          l.confirmed_data,%(by)s::uuid
                   FROM generate_series(%(f)s::int,%(l)s::int) i
                   JOIN app.leads l ON l.team_id=%(t)s::uuid AND l.id=md5(%(t)s||'L'||i)::uuid""",
                {**p, "f": first, "l": first + count - 1, "by": confirmer},
            )
        conn.execute("ANALYZE app.leads, app.messages, app.lead_drafts")


async def measure(
    runtime_async: str, users: dict[str, str], exhibition_id: UUID
) -> dict:
    from app.modules.leads.application.service import LeadService
    from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    engine = create_async_engine(runtime_async, hide_parameters=True)
    try:
        factory = async_sessionmaker(engine, expire_on_commit=False)
        result: dict[str, dict] = {}
        for who, user_id in users.items():
            service = LeadService(
                SqlLeadUnitOfWork(factory, UUID(user_id)), extractor=None
            )
            cases = {
                "all": lambda s=service: s.list(exhibition_id, 0, 20, None, "all"),
                "pending": lambda s=service: s.list(
                    exhibition_id, 0, 20, None, "pending"
                ),
                "confirmed": lambda s=service: s.list(
                    exhibition_id, 0, 20, None, "confirmed"
                ),
                "mine": lambda s=service: s.list(exhibition_id, 0, 20, None, "mine"),
                "mine_offset_20": lambda s=service: s.list(
                    exhibition_id, 20, 20, None, "mine"
                ),
                "q_hit": lambda s=service: s.list(
                    exhibition_id, 0, 20, "虚构公司 99", "all"
                ),
                "q_miss": lambda s=service: s.list(
                    exhibition_id, 0, 20, "Nordwind", "all"
                ),
                "q_mine": lambda s=service: s.list(
                    exhibition_id, 0, 20, "虚构公司 99", "mine"
                ),
                "export_summary": lambda s=service: s.export_summary(exhibition_id),
            }
            timings: dict[str, float | int] = {}
            for name, call in cases.items():
                first = await call()
                samples = []
                for _ in range(REPEAT):
                    started = time.perf_counter()
                    await call()
                    samples.append((time.perf_counter() - started) * 1000)
                timings[name + "_ms"] = round(statistics.median(samples), 1)
                if isinstance(first, dict) and "items" in first:
                    timings[name + "_rows"] = len(first["items"])
            result[who] = timings
            print(who, json.dumps(timings, ensure_ascii=False), flush=True)
        return result
    finally:
        await engine.dispose()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--leads", type=int, default=10_000)
    parser.add_argument("--json", type=Path)
    parser.add_argument("--workdir", type=Path, default=perf.TEST_WORKDIR)
    args = parser.parse_args()

    perf.require_test_stack(args.workdir)
    os.environ["TEST_SUPABASE_WORKDIR"] = str(args.workdir.resolve())
    status = stack_status()
    admin = perf.stack_dsn()
    auth_url = status["API_URL"].rstrip("/") + "/auth/v1"
    password = secrets.token_urlsafe(24)
    perf.reset_runtime_password(admin, password)
    runtime = perf.stack_dsn("app_runtime", password)
    port = urlparse(status["DB_URL"]).port
    runtime_async = (
        f"postgresql+asyncpg://app_runtime:{password}@{perf.LOOPBACK}:{port}/postgres"
    )
    headers = {
        "apikey": status["SERVICE_ROLE_KEY"],
        "Authorization": "Bearer " + status["SERVICE_ROLE_KEY"],
    }
    users: list[str] = []
    try:
        with local_http_client(auth_url) as auth:
            users = [perf.create_user(auth, headers, label) for label in ("a19", "c19")]
        owner, member = users
        team = perf.ensure_team(runtime, owner)
        add_member(admin, team, member)
        started = time.perf_counter()
        exhibition = perf.seed_team(runtime, owner, team, 1, args.leads)
        reshape(admin, team, owner, member, args.leads)
        print(f"seeded in {time.perf_counter() - started:.0f}s", flush=True)
        report = {
            "leads": args.leads,
            "repeat": REPEAT,
            "threshold_ms": THRESHOLD_MS,
            "results": asyncio.run(
                measure(
                    runtime_async, {"admin_a": owner, "member_c": member}, exhibition
                )
            ),
        }
        worst = max(report["results"][who]["mine_ms"] for who in report["results"])
        report["mine_first_page_worst_ms"] = worst
        report["over_threshold"] = worst > THRESHOLD_MS
        print("decision", json.dumps(report, ensure_ascii=False), flush=True)
        if args.json:
            args.json.write_text(
                json.dumps(report, ensure_ascii=False, indent=2), "utf-8"
            )
    finally:
        delete_test_users(admin, auth_url, headers, users)
    return 0


if __name__ == "__main__":
    sys.exit(main())
