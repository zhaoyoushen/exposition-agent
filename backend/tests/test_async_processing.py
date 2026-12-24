"""EA-05 + EA-06 + EA-06b 验收（架构师 ea0506 第 11 节和增补 C）：真实 PostgreSQL，模型是替身。

大部分用例在服务层直接调用 ``LeadService.execute``：服务没有 ``scheduler``，提交只登记运行，
什么时候执行由测试决定，没有计时竞争（``tests/processing_support.py``）。第 1、2 项走 HTTP 和
真实的进程内执行器。其余验收项所在的文件：

- 第 7 项（编辑草稿）也在 test_customer_history.py；第 8 项在 test_team_membership.py；
- 第 9、16 项在 test_submission_receipts.py；第 13 项在 test_leads_integration.py；
- 第 21 项在 test_team_permissions.py（删除最后一条后复用序号）。
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import time
from uuid import UUID, uuid4

import httpx
import psycopg
import pytest
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from fastapi.testclient import TestClient
from local_stack import connect_local
from processing_support import run_all, unfinished
from pydantic import SecretStr
from sqlalchemy import create_engine
from team_support import admin_url, as_admin, as_user
from test_lead_contracts import sample_fields
from test_team_structure import BACKEND, alembic_upgrade, stamp
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import (
    ExtractionFailed,
    ExtractionResult,
    LeadFieldsV1,
)
from app.modules.leads.application.processing import (
    BATCH_MAX_CHARS,
    BATCH_MAX_RECORDS,
    take_batch,
)
from app.modules.leads.application.service import LeadService
from app.modules.leads.infrastructure.deepseek import DeepSeekAdapter
from app.modules.leads.infrastructure.json_model import ProviderHTTPError
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork
from app.shared.infrastructure.role_check import EXPECTED_SCHEMA_REVISION

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")


class Model:
    """确定性的提取替身：notes = 这次的 content（多条输入时是拼接后的文字），便于核对覆盖范围。

    ``failures``：依次抛出的错误码（用完后正常返回）；``gate``：设置后第一次调用在这里等。
    """

    model_id, prompt_version = "async-test-only", "lead-extraction-v1"

    def __init__(self) -> None:
        self.calls: list = []
        self.failures: list[str] = []
        self.gate: asyncio.Event | None = None
        self.entered = asyncio.Event()

    async def extract(self, source):
        self.calls.append(source)
        if self.gate is not None:
            gate, self.gate = self.gate, None
            self.entered.set()
            await gate.wait()
        if self.failures:
            raise ExtractionFailed(self.failures.pop(0), calls=1)
        fields = {**sample_fields(), "notes": source.content}
        changed = tuple(LeadFieldsV1.model_fields) if source.baseline is not None else None
        return ExtractionResult(LeadFieldsV1.model_validate(fields), self.model_id, {}, 1, changed)


@pytest.fixture
def env(local_users):  # noqa: F811
    """alice 的服务（没有执行器）、模型替身、一个展会；测试函数是在应用事件循环里跑的协程。"""
    settings, (alice, bob) = local_users
    app = create_app(settings)
    with TestClient(app) as client:
        unit = SqlLeadUnitOfWork(app.state.session_factory, UUID(alice["id"]))
        model = Model()
        service = LeadService(unit, model)

        async def exhibition():
            async with unit() as repo:
                return await repo.one(
                    """INSERT INTO app.exhibitions
                       (id,team_id,created_by,name,timezone,created_at,updated_at)
                       VALUES(:id,:team,:me,'后台整理','Europe/Paris',now(),now()) RETURNING *""",
                    id=uuid4(),
                )

        fair = client.portal.call(exhibition)
        yield {
            "settings": settings,
            "app": app,
            "client": client,
            "unit": unit,
            "model": model,
            "service": service,
            "fair": fair,
            "alice": alice,
        }


def call(env, coroutine_function):
    return env["client"].portal.call(coroutine_function)


async def new_lead(env) -> dict:
    return await env["service"].create(env["fair"]["id"], uuid4())


async def submit(env, lead: dict, content: str) -> dict:
    return await env["service"].submit(lead["conversation_id"], uuid4(), content)


async def runs_of(env, lead: dict) -> list[dict]:
    async with env["unit"]() as repo:
        return await repo.rows(
            """SELECT r.* FROM app.processing_runs r JOIN app.messages m
               ON m.team_id=r.team_id AND m.id=r.message_id
               WHERE r.team_id=:team AND m.conversation_id=:c ORDER BY r.started_at,r.id""",
            c=lead["conversation_id"],
        )


async def list_state(env, lead: dict) -> str:
    page = await env["service"].list(env["fair"]["id"], 0, 100)
    return next(row["processing_state"] for row in page["items"] if row["id"] == lead["id"])


def ids(*messages) -> list[str]:
    return [str(m["id"]) for m in messages]


# ------------------------------------------------------------------ 1、2：HTTP + 真实执行器


def test_submit_returns_while_the_model_blocks_and_status_reads_finish_it(env):
    """1. 模型一直卡住，提交照样立刻返回：记录和 running 运行都在，请求里没有模型调用。
    2. 不再有别的客户端请求，只读状态，运行变成 succeeded，待确认草稿出现。"""
    app, client, alice = env["app"], env["client"], env["alice"]
    blocker = asyncio.Event()
    model = env["model"]
    model.gate = blocker
    app.state.extractor = model
    app.state.processing.time_scale = 0
    headers = alice["headers"]
    lead = client.post(
        f"/api/v1/exhibitions/{env['fair']['id']}/leads",
        headers=headers,
        json={"client_lead_id": str(uuid4())},
    ).json()
    started = time.perf_counter()
    response = client.post(
        f"/api/v1/conversations/{lead['conversation_id']}/messages",
        headers=headers,
        json={"client_message_id": str(uuid4()), "content": "John 要 500 个"},
    )
    elapsed = time.perf_counter() - started
    assert response.status_code == 201 and elapsed < 2, elapsed
    message = response.json()
    assert message["processing_state"] == "processing"
    assert message["processing"]["state"] == "processing" and message["processing"]["count"] == 1
    run = client.get(f"/api/v1/processing-runs/{message['processing']['run_id']}", headers=headers)
    assert run.json()["status"] == "running"
    # 执行器真的在调用模型（卡在替身里）；放行后只靠状态读取等结果。
    client.portal.call(asyncio.wait_for, model.entered.wait(), 5)
    client.portal.call(blocker.set)
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        details = client.get(f"/api/v1/leads/{lead['id']}", headers=headers).json()
        if details["processing"]["state"] != "processing":
            break
        time.sleep(0.1)
    assert details["processing"]["state"] == "idle"
    assert details["draft"]["candidate_data"]["notes"] == "John 要 500 个"
    assert [m["processing_state"] for m in details["messages"]] == ["processed"]


def test_app_shutdown_cancels_waiting_work_and_writes_nothing(env):
    """关闭时执行器取消任务、不写数据库；运行保持 running，由租约接手。"""
    app, client, alice = env["app"], env["client"], env["alice"]
    app.state.extractor = env["model"]
    lead = client.post(
        f"/api/v1/exhibitions/{env['fair']['id']}/leads",
        headers=alice["headers"],
        json={"client_lead_id": str(uuid4())},
    ).json()
    message = client.post(
        f"/api/v1/conversations/{lead['conversation_id']}/messages",
        headers=alice["headers"],
        json={"client_message_id": str(uuid4()), "content": "关机前的记录"},
    ).json()
    run_id = message["processing"]["run_id"]
    assert app.state.processing.holds(UUID(run_id))  # 3 秒等待中
    client.portal.call(app.state.processing.close)
    assert not app.state.processing.holds(UUID(run_id))
    with as_admin(env["settings"]) as conn:
        row = conn.execute(
            "SELECT status, finished_at FROM app.processing_runs WHERE id = %s", [run_id]
        ).fetchone()
    assert row == {"status": "running", "finished_at": None}
    assert env["model"].calls == []


# ------------------------------------------------------------------ 3、4：追加记录


def test_new_record_supersedes_the_unfinished_run(env):
    """3. 第一条的运行还在调用模型时补第二条：第一个运行 SUPERSEDED，一个运行覆盖两条，
    第一个运行晚到的结果什么都不写，草稿包含两条的信息。"""
    model, service, unit = env["model"], env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        first = await submit(env, lead, "John 来自法国")
        run_one = await unfinished(unit, lead["id"])
        gate = asyncio.Event()
        model.gate = gate
        task = asyncio.create_task(service.execute(run_one["id"]))
        await asyncio.wait_for(model.entered.wait(), 5)
        second = await submit(env, lead, "数量改成 800 个")
        assert second["processing"]["state"] == "processing"
        run_two = await unfinished(unit, lead["id"])
        assert run_two["context_snapshot"]["input_message_ids"] == ids(first, second)
        assert run_two["message_id"] == second["id"]  # 触发记录是这批的最后一条
        gate.set()
        assert await task is None  # 晚到：结束事务看到已不是 running，安静结束。
        async with unit() as repo:
            superseded = await repo.run(run_one["id"])
            assert await repo.pending(lead["id"]) is None
        assert superseded["status"] == "failed" and superseded["error_code"] == "SUPERSEDED"
        final = await run_all(service, unit, lead["id"])
        assert final["id"] == run_two["id"] and final["status"] == "succeeded"
        details = await service.details(lead["id"])
        notes = details["draft"]["candidate_data"]["notes"]
        assert "John 来自法国" in notes and "数量改成 800 个" in notes
        assert [m["processing_state"] for m in details["messages"]] == ["processed"] * 2
        assert set(map(str, details["draft"]["included_message_ids"])) == set(ids(first, second))
        assert [len(source.inputs) for source in model.calls] == [1, 2]
        async with unit() as repo:
            drafts = await repo.rows(
                "SELECT * FROM app.lead_drafts WHERE team_id=:team AND lead_id=:id", id=lead["id"]
            )
        assert len(drafts) == 1

    call(env, scenario)


def test_append_after_a_final_failure_covers_both_records(env):
    """4. 第一条整理彻底失败；还能补第二条；一个运行覆盖两条；成功后两条都是已整理。"""
    model, service, unit = env["model"], env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        first = await submit(env, lead, "第一条记录")
        model.failures = ["INVALID_MODEL_OUTPUT"]  # 不自动重试
        failed = await run_all(service, unit, lead["id"])
        assert failed["status"] == "failed" and await unfinished(unit, lead["id"]) is None
        details = await service.details(lead["id"])
        assert details["messages"][0]["processing_state"] == "failed"
        assert details["processing"]["state"] == "failed"
        assert details["processing"]["failure_kind"] == "temporary"
        assert details["processing"]["error_code"] == "INVALID_MODEL_OUTPUT"
        # 客户列表用同一套词（idle / processing / failed，架构师 PR #41 复核）。
        assert await list_state(env, lead) == "failed"
        second = await submit(env, lead, "第二条记录")
        assert await list_state(env, lead) == "processing"
        assert second["processing_state"] == "processing"
        run = await unfinished(unit, lead["id"])
        assert run["context_snapshot"]["input_message_ids"] == ids(first, second)
        assert run["attempt_no"] == 1
        await run_all(service, unit, lead["id"])
        assert await list_state(env, lead) == "idle"
        details = await service.details(lead["id"])
        assert [m["processing_state"] for m in details["messages"]] == ["processed"] * 2
        assert details["processing"] == {
            "state": "idle",
            "count": 0,
            "run_id": None,
            "error_code": None,
            "failure_kind": None,
            "has_pending_draft": True,
        }
        # 确认人是触发记录（这批最后一条）的录入人。
        assert details["draft"]["trigger_message_id"] == second["id"]

    call(env, scenario)


# ------------------------------------------------------------------ 5、6、7：中断、重试、基线变化


def test_interrupted_run_is_resumed_only_after_the_lease(env):
    """5. 中断的运行：开始不到 120 秒读状态不接手；超过后读状态标 RUN_EXPIRED，
    登记第 2 次尝试并完成。"""
    service, unit = env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        await submit(env, lead, "重启前的记录")
        run = await unfinished(unit, lead["id"])
        async with unit() as repo:
            await repo.mark_started(run["id"])  # 进程在调用模型时退出
        assert (await service.details(lead["id"]))["processing"]["run_id"] == run["id"]
        assert (await unfinished(unit, lead["id"]))["id"] == run["id"]
        async with unit() as repo:
            await repo.rows(
                "UPDATE app.processing_runs SET started_at=now()-interval '121 seconds' "
                "WHERE team_id=:team AND id=:id RETURNING id",
                id=run["id"],
            )
        # 接手在读取事务之前、每位客户一个独立的短事务（架构师 PR #41 复核）：读取本身失败
        # （这里读一个不存在的客户，404）也不影响已经提交的接手。
        from app.shared.domain.errors import NotFound

        with pytest.raises(NotFound):
            await service.details(uuid4())
        async with unit() as repo:
            assert (await repo.run(run["id"]))["error_code"] == "RUN_EXPIRED"
        assert (await service.details(lead["id"]))["processing"]["state"] == "processing"
        resumed = await unfinished(unit, lead["id"])
        assert resumed["attempt_no"] == 2 and resumed["id"] != run["id"]
        assert (await run_all(service, unit, lead["id"]))["status"] == "succeeded"

    call(env, scenario)


def test_three_attempts_then_failed_and_manual_retry_starts_at_one(env):
    """6. 供应商临时失败自动重试，三次都失败：状态 failed，没有第 4 次；手动重试从第 1 次开始。"""
    model, service, unit = env["model"], env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        await submit(env, lead, "供应商一直不可用")
        model.failures = ["PROVIDER_UNAVAILABLE"] * 3
        await run_all(service, unit, lead["id"])
        runs = await runs_of(env, lead)
        assert [(r["attempt_no"], r["error_code"]) for r in runs] == [
            (1, "PROVIDER_UNAVAILABLE"),
            (2, "PROVIDER_UNAVAILABLE"),
            (3, "PROVIDER_UNAVAILABLE"),
        ]
        assert len(model.calls) == 3 and await unfinished(unit, lead["id"]) is None
        processing = (await service.details(lead["id"]))["processing"]
        assert processing["state"] == "failed" and processing["failure_kind"] == "temporary"
        retried = await service.retry(lead["id"], uuid4())
        assert retried["run"]["attempt_no"] == 1 and retried["processing"]["state"] == "processing"
        assert (await run_all(service, unit, lead["id"]))["status"] == "succeeded"

    call(env, scenario)


@pytest.mark.parametrize("change", ["edit", "confirm"])
def test_context_changed_is_retried_on_the_new_baseline(env, change):
    """7. 模型调用期间草稿被编辑或确认：这次标 CONTEXT_CHANGED，立即自动重试，
    新草稿建在新基线上。"""
    model, service, unit = env["model"], env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        await submit(env, lead, "John 500 个")
        await run_all(service, unit, lead["id"])
        draft = (await service.details(lead["id"]))["draft"]
        await submit(env, lead, "补充：样品两个")
        run = await unfinished(unit, lead["id"])
        gate = asyncio.Event()
        model.gate = gate
        task = asyncio.create_task(service.execute(run["id"]))
        await asyncio.wait_for(model.entered.wait(), 5)
        if change == "edit":
            fields = {**draft["candidate_data"], "owner_name": "人工改的负责人"}
            await service.edit(draft["id"], 1, LeadFieldsV1.model_validate(fields), uuid4())
        else:
            await service.confirm(draft["id"], 1, 0, uuid4())
        gate.set()
        await task
        async with unit() as repo:
            changed = await repo.run(run["id"])
        assert changed["error_code"] == "CONTEXT_CHANGED"
        retry = await unfinished(unit, lead["id"])
        assert retry["attempt_no"] == 2
        await run_all(service, unit, lead["id"])
        details = await service.details(lead["id"])
        new_draft = details["draft"]
        assert new_draft["id"] != draft["id"]
        if change == "edit":
            # 模型替身改了全部字段；人工改的 owner_name 不在替身输出里（sample_fields 原值），
            # 所以核对基线：这次运行的快照基线带着人工改的值。
            async with unit() as repo:
                snapshot = (await repo.run(retry["id"]))["context_snapshot"]
            assert snapshot["baseline"]["owner_name"] == "人工改的负责人"
            assert snapshot["draft_revision"] == 2
        else:
            assert details["version"] == 1 and new_draft["base_version"] == 1
            assert new_draft["status"] == "pending"

    call(env, scenario)


def test_baseline_change_before_start_replaces_the_run_without_a_model_call(env):
    """第 5 节：运行等待期间基线变了，开始执行时换成同一 attempt_no 的新运行，不调用模型。"""
    model, service, unit = env["model"], env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        await submit(env, lead, "第一条")
        await run_all(service, unit, lead["id"])
        draft = (await service.details(lead["id"]))["draft"]
        await submit(env, lead, "第二条")
        waiting = await unfinished(unit, lead["id"])
        await service.confirm(draft["id"], 1, 0, uuid4())
        calls = len(model.calls)
        await service.execute(waiting["id"])
        assert len(model.calls) == calls
        async with unit() as repo:
            assert (await repo.run(waiting["id"]))["error_code"] == "SUPERSEDED"
        replacement = await unfinished(unit, lead["id"])
        assert replacement["attempt_no"] == waiting["attempt_no"]
        assert replacement["context_snapshot"]["base_version"] == 1
        assert (await run_all(service, unit, lead["id"]))["status"] == "succeeded"

    call(env, scenario)


# ------------------------------------------------------------------ 10、11、12


def test_assignment_registers_one_run_triggered_by_the_last_record(env):
    """10. 分配随手记到客户在同一事务登记运行；连续分配两条只剩一个运行，触发记录是最后一条。

    （同组一起分配是 EA-07；这里用两次分配验证同一条规则。）"""
    service, unit = env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        notes = await service.public_conversation(env["fair"]["id"])
        first = await service.submit(notes["id"], uuid4(), "名片：John")
        second = await service.submit(notes["id"], uuid4(), "录音：要 500 个")
        one = await service.review(
            uuid4(), [(first["id"], first["content"])], "existing", lead["id"]
        )
        two = await service.review(
            uuid4(), [(second["id"], second["content"])], "existing", lead["id"]
        )
        one, two = one["records"][0], two["records"][0]
        runs = [r for r in await runs_of(env, lead) if r["status"] == "running"]
        assert len(runs) == 1
        assert runs[0]["message_id"] == two["routed_message_id"]
        assert runs[0]["context_snapshot"]["input_message_ids"] == [
            str(one["routed_message_id"]),
            str(two["routed_message_id"]),
        ]
        await run_all(service, unit, lead["id"])
        assert (await service.details(lead["id"]))["processing"]["state"] == "idle"

    call(env, scenario)


@pytest.mark.parametrize("which", ["trigger", "input"])
def test_deleting_a_record_of_an_unfinished_run(env, which):
    """11. 删除未完成运行的触发记录或输入记录：剩下未整理的记录恰好有一个运行，或者没有。"""
    service, unit = env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        first = await submit(env, lead, "第一条")
        second = await submit(env, lead, "第二条")
        before = await unfinished(unit, lead["id"])
        deleted, kept = (second, first) if which == "trigger" else (first, second)
        await service.delete_lead_message(deleted["id"])
        after = await unfinished(unit, lead["id"])
        assert after["id"] != before["id"]
        assert after["context_snapshot"]["input_message_ids"] == ids(kept)
        assert len([r for r in await runs_of(env, lead) if r["status"] == "running"]) == 1
        await service.delete_lead_message(kept["id"])
        assert await unfinished(unit, lead["id"]) is None
        assert (await service.details(lead["id"]))["processing"]["state"] == "idle"

    call(env, scenario)


def test_batch_limit_processes_oldest_first_in_consecutive_runs(env):
    """12. 未整理的记录多于上限：连续几个运行从最早的开始整理，直到全部整理。"""
    service, unit = env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        records = [await submit(env, lead, f"记录{n}") for n in range(1, 26)]
        await run_all(service, unit, lead["id"])
        succeeded = [r for r in await runs_of(env, lead) if r["status"] == "succeeded"]
        assert [r["context_snapshot"]["input_message_ids"] for r in succeeded] == [
            ids(*records[0:10]),
            ids(*records[10:20]),
            ids(*records[20:25]),
        ]
        details = await service.details(lead["id"])
        assert details["processing"]["state"] == "idle"
        assert set(map(str, details["draft"]["included_message_ids"])) == set(ids(*records))

    call(env, scenario)


def test_batch_selection_limits():
    """批次上限：最多 BATCH_MAX_RECORDS 条、BATCH_MAX_CHARS 个字符，单条超长也至少取一条。"""
    rows = [{"content": "x" * 100} for _ in range(15)]
    assert len(take_batch(rows)) == BATCH_MAX_RECORDS
    big = [{"content": "x" * (BATCH_MAX_CHARS - 10)}, {"content": "x" * 20}]
    assert len(take_batch(big)) == 1
    assert len(take_batch([{"content": "x" * (BATCH_MAX_CHARS * 2)}])) == 1


# ------------------------------------------------------------------ 14、15：迁移


def test_new_columns_are_not_updatable_by_the_runtime_role(env):
    """14. included_message_ids 和 attempt_no 只随 INSERT 写入：app_runtime 改它们报权限错误。"""
    service, unit = env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        await submit(env, lead, "记录")
        await run_all(service, unit, lead["id"])
        return (await service.details(lead["id"]))["draft"]

    draft = call(env, scenario)
    for statement in (
        "UPDATE app.lead_drafts SET included_message_ids = '{}' WHERE id = %s",
        "UPDATE app.processing_runs SET attempt_no = 3 WHERE draft_id = %s",
    ):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            with as_user(env["settings"], env["alice"]["id"]) as conn:
                conn.execute(statement, [draft["id"]])


def load_tb0007():
    path = BACKEND / "alembic/versions/tb0007_draft_records_attempt_no.py"
    spec = importlib.util.spec_from_file_location("tb0007_draft_records_attempt_no", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_tb0007_backfills_existing_drafts_and_runs(env):
    """15. 已有草稿和运行的库（停在 tb0006）升级到 tb0007：两列都真的回填了（FORCE RLS 下）。

    待确认和已确认的草稿 = 当时已整理的记录；被替代的草稿为空；已有运行 attempt_no = 1。
    """
    service, unit, settings = env["service"], env["unit"], env["settings"]

    async def scenario():
        lead = await new_lead(env)
        first = await submit(env, lead, "第一条")
        await run_all(service, unit, lead["id"])
        confirmed = (await service.details(lead["id"]))["draft"]
        await service.confirm(confirmed["id"], 1, 0, uuid4())
        second = await submit(env, lead, "第二条")
        await run_all(service, unit, lead["id"])
        third = await submit(env, lead, "第三条")
        await run_all(service, unit, lead["id"])
        pending = (await service.details(lead["id"]))["draft"]
        # 手工草稿：创建时最后一条（第四条）整理失败，不算在内。
        fourth = await submit(env, lead, "第四条")
        env["model"].failures = ["INVALID_MODEL_OUTPUT"]
        await run_all(service, unit, lead["id"])
        return lead, confirmed, pending, (first, second, third, fourth)

    lead, confirmed, pending, (first, second, third, fourth) = call(env, scenario)
    with as_admin(settings) as conn:
        superseded = conn.execute(
            "SELECT id FROM app.lead_drafts WHERE lead_id = %s AND status = 'superseded'",
            [lead["id"]],
        ).fetchall()
        assert superseded
    # 迁移角色的引擎只经 connect_local 拿连接（EA-SEC-05，同 test_submission_receipts.py）。
    engine = create_engine(
        "postgresql+psycopg://", creator=lambda: connect_local(admin_url(settings))
    )
    try:
        # 模拟停在 tb0006、已有数据的库：执行 tb0007 自己的降级（删两列），再升级回来。
        with engine.begin() as conn, Operations.context(MigrationContext.configure(conn)):
            load_tb0007().downgrade()
        stamp(settings, "tb0006")
        result = alembic_upgrade("tb0007")
        assert result.returncode == 0, result.stdout + result.stderr
    finally:
        engine.dispose()
        stamp(settings, EXPECTED_SCHEMA_REVISION)
    # tb0007 的两列删掉又加回来，排到了后来迁移（tb0009）的列后面：应用连接池里缓存的
    # “SELECT *”语句结构变了。只在这个模拟降级的测试里出现，换新连接即可。
    call(env, env["app"].state.session_factory.kw["bind"].dispose)
    with as_admin(settings) as conn:
        rows = {
            str(row["id"]): sorted(str(i) for i in row["included_message_ids"])
            for row in conn.execute(
                "SELECT id, included_message_ids FROM app.lead_drafts WHERE lead_id = %s",
                [lead["id"]],
            ).fetchall()
        }
        attempts = conn.execute(
            "SELECT DISTINCT attempt_no FROM app.processing_runs WHERE team_id = %s",
            [env["alice"]["team_id"]],
        ).fetchall()
    assert rows[str(confirmed["id"])] == sorted(ids(first))
    assert rows[str(pending["id"])] == sorted(ids(first, second, third))
    assert all(rows[str(row["id"])] == [] for row in superseded)
    assert [row["attempt_no"] for row in attempts] == [1]
    # 第四条没有成功运行：仍是“整理失败”。
    details = call(env, lambda: env["service"].details(lead["id"]))
    assert [m["processing_state"] for m in details["messages"]] == ["processed"] * 3 + ["failed"]


# ------------------------------------------------------------------ 17–20、22：删除记录（EA-06b）


async def confirmed_and_pending(env) -> tuple[dict, list[dict]]:
    """已确认资料来自第 1、2 条；待确认草稿又加了第 3、4 条（一次运行覆盖两条）。"""
    service, unit = env["service"], env["unit"]
    lead = await new_lead(env)
    records = [await submit(env, lead, "John 来自法国"), await submit(env, lead, "要 500 个")]
    await run_all(service, unit, lead["id"])
    draft = (await service.details(lead["id"]))["draft"]
    await service.confirm(draft["id"], 1, 0, uuid4())
    records.append(await submit(env, lead, "第三条：改成 800 个"))
    records.append(await submit(env, lead, "第四条：要样品"))
    await run_all(service, unit, lead["id"])
    details = await service.details(lead["id"])
    assert set(map(str, details["draft"]["included_message_ids"])) == set(ids(*records))
    return lead, records


@pytest.mark.parametrize("deleted,kept", [(2, 3), (3, 2)])
def test_deleting_an_unconfirmed_record_rebuilds_the_draft(env, deleted, kept):
    """17（删第 3 条）、18（删第 4 条，触发记录）：待确认草稿作废，登记一个运行，输入是剩下的那条，
    基线是已确认资料；新草稿有剩下那条的信息，没有被删那条的。"""
    service, unit = env["service"], env["unit"]

    async def scenario():
        lead, records = await confirmed_and_pending(env)
        old = (await service.details(lead["id"]))["draft"]
        await service.delete_lead_message(records[deleted]["id"])
        async with unit() as repo:
            assert (await repo.draft(old["id"]))["status"] == "superseded"
        run = await unfinished(unit, lead["id"])
        assert run["context_snapshot"]["input_message_ids"] == ids(records[kept])
        assert run["context_snapshot"]["draft_id"] is None  # 基线是已确认资料
        details = await service.details(lead["id"])
        assert details["draft"] is None and details["processing"]["state"] == "processing"
        assert details["processing"]["count"] == 1
        await run_all(service, unit, lead["id"])
        draft = (await service.details(lead["id"]))["draft"]
        notes = draft["candidate_data"]["notes"]
        assert notes == records[kept]["content"]
        assert records[deleted]["content"] not in notes
        assert set(map(str, draft["included_message_ids"])) == set(
            ids(records[0], records[1], records[kept])
        )

    call(env, scenario)


def test_deleting_a_confirmed_record_changes_nothing(env):
    """19. 删除第 1 条（在已确认资料里）：待确认草稿和已确认资料都不变，不登记运行。"""
    service, unit = env["service"], env["unit"]

    async def scenario():
        lead, records = await confirmed_and_pending(env)
        before = await service.details(lead["id"])
        await service.delete_lead_message(records[0]["id"])
        after = await service.details(lead["id"])
        assert after["draft"]["id"] == before["draft"]["id"]
        assert after["draft"]["revision"] == before["draft"]["revision"]
        assert after["confirmed_data"] == before["confirmed_data"]
        assert after["version"] == before["version"]
        assert await unfinished(unit, lead["id"]) is None
        assert after["processing"]["state"] == "idle"

    call(env, scenario)


def test_deleting_records_without_confirmed_data(env):
    """20. 没有已确认资料，待确认草稿来自第 1、2 条：删第 1 条，草稿按第 2 条重建；
    再删第 2 条，没有草稿也没有运行。"""
    service, unit = env["service"], env["unit"]

    async def scenario():
        lead = await new_lead(env)
        first = await submit(env, lead, "第一条：John")
        second = await submit(env, lead, "第二条：500 个")
        await run_all(service, unit, lead["id"])
        details = await service.details(lead["id"])
        assert [m["delete_effect"] for m in details["messages"]] == ["rebuild", "rebuild"]
        await service.delete_lead_message(first["id"])
        run = await unfinished(unit, lead["id"])
        assert run["context_snapshot"]["input_message_ids"] == ids(second)
        assert run["context_snapshot"]["baseline"] is None
        await run_all(service, unit, lead["id"])
        draft = (await service.details(lead["id"]))["draft"]
        assert draft["candidate_data"]["notes"] == "第二条：500 个"
        assert list(map(str, draft["included_message_ids"])) == ids(second)
        details = await service.details(lead["id"])
        assert [m["delete_effect"] for m in details["messages"]] == ["discard"]
        await service.delete_lead_message(second["id"])
        details = await service.details(lead["id"])
        assert details["draft"] is None and details["messages"] == []
        assert await unfinished(unit, lead["id"]) is None

    call(env, scenario)


def test_delete_effect_flag(env):
    """22. 删除后果标志：none（在已确认资料里或不在任何草稿里）/ rebuild / discard。"""
    service, unit, model = env["service"], env["unit"], env["model"]

    async def scenario():
        lead, records = await confirmed_and_pending(env)
        details = await service.details(lead["id"])
        assert [m["delete_effect"] for m in details["messages"]] == [
            "none",
            "none",
            "rebuild",
            "rebuild",
        ]
        # 删掉第 4 条、等重建完：待确认草稿只比已确认资料多第 3 条 → 删它就没得整理了。
        await service.delete_lead_message(records[3]["id"])
        await run_all(service, unit, lead["id"])
        details = await service.details(lead["id"])
        assert [m["delete_effect"] for m in details["messages"]] == ["none", "none", "discard"]
        # 一条整理失败的新记录不在任何草稿里 → none；有了它，删第 3 条就会重建。
        model.failures = ["INVALID_MODEL_OUTPUT"]
        await submit(env, lead, "第五条")
        await run_all(service, unit, lead["id"])
        details = await service.details(lead["id"])
        assert [m["delete_effect"] for m in details["messages"]] == [
            "none",
            "none",
            "rebuild",
            "none",
        ]

    call(env, scenario)


def test_saving_a_superseded_draft_returns_the_reason(env):
    """架构师 2026-12-23：保存/确认已作废的草稿 → 409，details.reason 区分有没有更新的草稿。"""
    service, unit = env["service"], env["unit"]
    from app.shared.domain.errors import Conflict

    async def scenario():
        lead, records = await confirmed_and_pending(env)
        old = (await service.details(lead["id"]))["draft"]
        fields = LeadFieldsV1.model_validate(old["candidate_data"])
        await service.delete_lead_message(records[3]["id"])
        with pytest.raises(Conflict) as rebuilding:
            await service.edit(old["id"], old["revision"], fields, uuid4())
        # EA-18（ADR 0014 增补 C）：details 另带“谁、何时”；RECORD_DELETED 不带。
        assert rebuilding.value.details == {
            "reason": "RECORD_DELETED",
            "by_name": None,
            "at": None,
            "by_me": False,
        }
        await run_all(service, unit, lead["id"])
        with pytest.raises(Conflict) as newer:
            await service.confirm(old["id"], old["revision"], 1, uuid4())
        assert newer.value.details["reason"] == "DRAFT_SUPERSEDED"
        # 新草稿由本人的记录触发：by_me 为真，界面不写括号里的名字。
        assert newer.value.details["by_me"] is True and newer.value.details["at"]
        assert newer.value.code == "DRAFT_STATE_CHANGED"

    call(env, scenario)


# ------------------------------------------------------- QA EA-QA-17 D1、D2：模型调用次数


USAGE = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}


class CountingProvider(DeepSeekAdapter):
    """真实的 JSON 适配器（链、解析、错误分类都是真的），只替换发 HTTP 的那一步。

    ``mode``：ok（返回合法 JSON）、5xx/4xx 状态码（字符串，例如 "503"）、hang（一直不回应）。
    ``calls`` 记下每次请求是摘要还是提取。请求超时缩短到 0.2 秒，测试不用真等 30 秒。
    """

    extract_request_timeout = 0.2
    summary_request_timeout = 0.2

    def __init__(self, mode: str, calls: list[str]):
        super().__init__(SecretStr("test-only-key"), "counting-stub")
        self.mode, self.calls = mode, calls

    async def complete(self, client, messages, schema, max_tokens):
        self.calls.append(
            "summary"
            if "content" in schema.get("properties", {}) and len(schema["properties"]) == 1
            else "extract"
        )
        if self.mode == "hang":
            await asyncio.Event().wait()
        if self.mode != "ok":
            raise ProviderHTTPError(httpx.Response(int(self.mode)))
        if self.calls[-1] == "summary":
            return json.dumps({"content": "早期摘要"}), self.model_id, USAGE, True
        return json.dumps({**sample_fields(), "notes": "ok"}), self.model_id, USAGE, True


def settle_with(env, provider: CountingProvider, lead_id) -> dict:
    """用这个供应商把客户的运行做完（含自动重试），返回最后一次运行。"""
    service = LeadService(env["unit"], provider, provider)
    return call(env, lambda: run_all(service, env["unit"], lead_id))


@pytest.mark.parametrize("mode", ["503", "hang"])
def test_persistent_provider_failure_makes_at_most_three_calls(env, mode):
    """D1：短历史时，一直 503 或一直不回应，一条记录最多 3 次模型调用，最后是“整理失败”。

    生产环境里到“整理失败”的时间：503 约 3 + 5 + 30 = 38 秒（开始延迟加两次重试等待）；
    一直不回应约 3 + 30 + 5 + 30 + 30 + 30 = 128 秒（每次请求 30 秒上限）。原来是 9 次调用、265 秒。
    """
    calls: list[str] = []

    async def setup():
        lead = await new_lead(env)
        await submit(env, lead, "供应商出问题时的记录")
        return lead

    lead = call(env, setup)
    last = settle_with(env, CountingProvider(mode, calls), lead["id"])
    assert calls == ["extract"] * 3
    assert last["attempt_no"] == 3 and last["error_code"] == "PROVIDER_UNAVAILABLE"
    runs = call(env, lambda: runs_of(env, lead))
    assert [(r["attempt_no"], r["calls"]) for r in runs] == [(1, 1), (2, 1), (3, 1)]
    processing = call(env, lambda: env["service"].details(lead["id"]))["processing"]
    assert processing["state"] == "failed" and processing["failure_kind"] == "temporary"
    from app.modules.leads.application.processing import (
        RETRY_DELAY_SECONDS,
        START_DELAY_SECONDS,
    )

    waits = START_DELAY_SECONDS + sum(RETRY_DELAY_SECONDS.values())
    per_call = 30 if mode == "hang" else 0
    assert waits + 3 * per_call == (128 if mode == "hang" else 38)


def test_long_history_attempts_make_at_most_two_requests_each(env):
    """D1：长历史时最多 3 次尝试，每次最多“摘要 + 提取”两次请求。"""
    calls: list[str] = []

    async def setup():
        lead = await new_lead(env)
        async with env["unit"]() as repo:
            rows = []
            for n in range(1, 13):
                rows.append(
                    await repo.one(
                        "INSERT INTO app.messages(id,team_id,created_by,conversation_id,"
                        "conversation_kind,client_message_id,content,original_content,capture_kind,"
                        "sequence,captured_at) VALUES(:id,:team,:me,:c,'lead',:key,:content,"
                        ":content,'text',:seq,now()) RETURNING *",
                        id=uuid4(),
                        c=lead["conversation_id"],
                        key=uuid4(),
                        content=f"历史{n}",
                        seq=n,
                    )
                )
            draft = await repo.new_draft(
                await repo.lead(lead["id"]),
                sample_fields(),
                included=[str(r["id"]) for r in rows[:11]],
            )
            await repo.confirm(lead["id"], draft["id"])
        await env["service"].retry(lead["id"], uuid4())
        return lead

    lead = call(env, setup)
    settle_with(env, CountingProvider("503", calls), lead["id"])
    assert calls == ["summary", "extract"] * 3


def test_successful_record_costs_one_call(env):
    """成功的记录和以前一样：一次提取请求。"""
    calls: list[str] = []

    async def setup():
        lead = await new_lead(env)
        await submit(env, lead, "正常的记录")
        return lead

    lead = call(env, setup)
    last = settle_with(env, CountingProvider("ok", calls), lead["id"])
    assert last["status"] == "succeeded", (last["error_code"], calls)
    assert calls == ["extract"]


@pytest.mark.parametrize(
    "status,code,kind",
    [
        ("401", "MODEL_NOT_CONFIGURED", "not_configured"),
        ("403", "MODEL_NOT_CONFIGURED", "not_configured"),
        ("400", "PROVIDER_REJECTED", "temporary"),
    ],
)
def test_provider_rejection_is_not_retried(env, status, code, kind):
    """D2（PO 2026-12-23）：401/403 → MODEL_NOT_CONFIGURED，其他 4xx → PROVIDER_REJECTED；
    都只调用一次模型、不自动重试。"""
    calls: list[str] = []

    async def setup():
        lead = await new_lead(env)
        await submit(env, lead, "被拒绝的记录")
        return lead

    lead = call(env, setup)
    last = settle_with(env, CountingProvider(status, calls), lead["id"])
    assert calls == ["extract"]
    assert last["attempt_no"] == 1 and last["error_code"] == code
    processing = call(env, lambda: env["service"].details(lead["id"]))["processing"]
    assert processing["state"] == "failed" and processing["failure_kind"] == kind
