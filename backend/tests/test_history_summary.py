"""有损摘要的边界与隔离测试；真实 SDK/数据库加模型替身，不代表真实语义质量。"""

import asyncio
import json
import os
from contextlib import asynccontextmanager
from dataclasses import replace
from datetime import UTC, datetime
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from openrouter import OpenRouter
from processing_support import run_all, unfinished
from pydantic import SecretStr
from test_lead_contracts import sample_fields, source
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionFailed, ExtractionResult, LeadFieldsV1
from app.modules.leads.application.service import LeadService
from app.modules.leads.application.summaries import (
    SummaryFailed,
    SummaryInput,
    SummaryPlan,
    SummaryResult,
    attach_summary,
    prepare_summary,
    update_summary,
)
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork
from app.modules.leads.infrastructure.summarizer import OpenRouterHistorySummarizer
from app.shared.domain.errors import Conflict, NotFound


def test_summary_budget_is_ordered_and_excludes_recent_corrections():
    previous = {"content": "旧数量500", "through_sequence": 2, "version": 1, "covered_count": 2}
    rows = [
        {
            "id": uuid4(),
            "sequence": n,
            "content": "旧" * 7000,
            "recorded_at": datetime(2026, 9, 12, tzinfo=UTC),
        }
        for n in range(3, 6)
    ]

    class Repo:
        async def summary(self, conversation):
            return previous

        async def summary_messages(self, conversation, after, through):
            assert after == 2 and through == 5
            return rows

    snapshot = replace(
        source(),
        content="数量改为800",
        omitted_history_count=5,
        unsummarized_history_count=5,
        history=({"content": "最近更正"},),
    )
    attached, plan = asyncio.run(prepare_summary(Repo(), uuid4(), snapshot))
    assert [row["sequence"] for row in plan.messages] == [3]
    assert attached.content == "数量改为800" and attached.history == snapshot.history
    assert attached.unsummarized_history_count == 3
    assert attach_summary(snapshot, {**previous, "through_sequence": 6, "covered_count": 6}) == (
        snapshot
    )
    # 删除记录留下空号（ADR 0014）：序号 4 跳过 3 仍然可以摘要，不再报“历史序号不连续”。
    del rows[0]
    _, gap_plan = asyncio.run(prepare_summary(Repo(), uuid4(), snapshot))
    assert [row["sequence"] for row in gap_plan.messages] == [4]
    # 覆盖条数按实际行计：through_sequence=5 但中间删过一条时只覆盖了 4 条。
    gapped = attach_summary(snapshot, {**previous, "through_sequence": 5, "covered_count": 4})
    assert gapped.unsummarized_history_count == 1 and gapped.summary_through_sequence == 5
    # 序号不递增（不应出现）仍然拒绝，不能跳过原文生成摘要。
    rows[0]["sequence"] = 2
    with pytest.raises(Conflict):
        asyncio.run(prepare_summary(Repo(), uuid4(), snapshot))


@pytest.mark.parametrize(
    "output,valid",
    [
        ({"content": "每款500，之后取消样品"}, True),
        ({"content": "x", "through_sequence": 999}, False),
        ({"content": " "}, False),
        ({"content": "x" * 3001}, False),
    ],
)
def test_real_summary_sdk_schema_single_call(output, valid):
    captured = []

    def respond(request):
        payload = json.loads(request.content)
        captured.append(payload)
        assert payload["response_format"]["json_schema"]["strict"] is True
        assert payload["response_format"]["json_schema"]["schema"]["required"] == ["content"]
        assert "John" not in payload["messages"][0]["content"]
        return httpx.Response(
            200,
            json={
                "id": "summary-test",
                "object": "chat.completion",
                "created": 1,
                "model": "offline/summary",
                "system_fingerprint": None,
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {
                            "role": "assistant",
                            "content": json.dumps(output),
                        },
                    }
                ],
                "usage": {"prompt_tokens": 5, "completion_tokens": 8, "total_tokens": 13},
            },
        )

    async def run():
        adapter = OpenRouterHistorySummarizer(SecretStr("offline-key"), "offline/summary")
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with OpenRouter(api_key="offline-key", async_client=client, retry_config=None) as sdk:
                data = SummaryInput(None, ({"content": "John 每款500"},))
                if valid:
                    result = await adapter.invoke_chain(adapter.build_chain(sdk), data)
                    assert result.content == output["content"]
                    assert result.token_usage["total_tokens"] == 13
                else:
                    with pytest.raises(SummaryFailed):
                        await adapter.invoke_chain(adapter.build_chain(sdk), data)

    asyncio.run(run())
    assert len(captured) == 1


def test_summary_missing_configuration_is_explicit():
    with pytest.raises(SummaryFailed, match="SUMMARY_NOT_CONFIGURED"):
        asyncio.run(
            OpenRouterHistorySummarizer(SecretStr(""), "").summarize(SummaryInput(None, ()))
        )


@pytest.mark.parametrize("failure", [TimeoutError(), SummaryFailed(), "invalid"])
def test_summary_failure_keeps_source_and_records_uncovered_history(failure):
    recorded = {}
    active_transaction = False

    class Repo:
        async def lead(self, *args, **kwargs):
            return {}

        async def run(self, *args):
            return {"status": "running"}

        async def update_run_context(self, run, data):
            recorded.update(data)

    @asynccontextmanager
    async def unit():
        nonlocal active_transaction
        active_transaction = True
        try:
            yield Repo()
        finally:
            active_transaction = False

    class Model:
        model_id = "offline"

        async def summarize(self, data):
            assert not active_transaction
            if failure == "invalid":
                return SummaryResult("x" * 3001, self.model_id, {})
            raise failure

    data = replace(source(), omitted_history_count=2, unsummarized_history_count=2)
    plan = SummaryPlan(
        None,
        ({"id": uuid4(), "sequence": 1, "recorded_at": datetime.now(UTC), "content": "旧记录"},),
    )
    result = asyncio.run(update_summary(unit, Model(), uuid4(), uuid4(), uuid4(), data, plan))
    assert result == data
    assert recorded["summary_processing"]["status"] == "failed"
    assert recorded["unsummarized_history_count"] == 2


@pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in")
def test_rolling_summary_reuse_failure_and_stale_result(local_users):  # noqa: F811
    settings, (alice, bob) = local_users
    app = create_app(settings)
    with TestClient(app) as client:

        async def verify():
            unit = SqlLeadUnitOfWork(app.state.session_factory, UUID(alice["id"]))
            seen, batches = [], []

            class Extractor:
                model_id, prompt_version = "offline/extract", "lead-extraction-v1"
                fail = True

                async def extract(self, data):
                    seen.append(data)
                    if self.fail:
                        raise ExtractionFailed()
                    if data.baseline is None:
                        return ExtractionResult(
                            LeadFieldsV1.model_validate(sample_fields()), self.model_id, {}, 1
                        )
                    # 故意返回摘要的旧数量，名单只允许本条产品更正，数量必须保持基线800。
                    candidate = {**sample_fields(), "quantity": "500 个", "product": "有机棉袋"}
                    return ExtractionResult(
                        LeadFieldsV1.model_validate(candidate), self.model_id, {}, 1, ("product",)
                    )

            class Summarizer:
                model_id = "offline/summary"
                fail = False

                async def summarize(self, data):
                    batches.append(data)
                    if self.fail:
                        raise SummaryFailed()
                    return SummaryResult("历史曾经每款500个", self.model_id, {"total_tokens": 13})

            extractor, summarizer = Extractor(), Summarizer()
            service = LeadService(unit, extractor, summarizer)
            async with unit() as repo:
                exhibition = await repo.one(
                    "INSERT INTO app.exhibitions"
                    "(id,team_id,created_by,name,timezone,created_at,updated_at) "
                    "VALUES(:id,:team,:me,'摘要隔离','Europe/Paris',now(),now()) RETURNING *",
                    id=uuid4(),
                )
                lead = await repo.create(exhibition["id"], uuid4())
                history = []
                for n in range(1, 14):
                    latest = await repo.one(
                        "INSERT INTO app.messages"
                        "(id,team_id,created_by,conversation_id,conversation_kind,"
                        "client_message_id,content,original_content,capture_kind,"
                        "sequence,captured_at) "
                        "VALUES(:id,:team,:me,:conversation,'lead',:key,:content,:content,'text',"
                        ":sequence,now())"
                        " RETURNING *",
                        id=uuid4(),
                        conversation=lead["conversation_id"],
                        key=uuid4(),
                        content="产品改成有机棉袋" if n == 13 else f"历史记录{n}",
                        sequence=n,
                    )
                    history.append(str(latest["id"]))
                # 已确认资料只能经“确认草稿”写入（客户确认触发器），不能直接 UPDATE leads。
                # 已确认草稿包含前 12 条（EA-06b：按记录集合判断已整理），只剩第 13 条要整理。
                baseline = await repo.new_draft(
                    lead, {**sample_fields(), "quantity": "800 个"}, included=history[:12]
                )
                await repo.confirm(lead["id"], baseline["id"])
            # 记录是直接写入的，没有经过提交；手动“重新整理”登记运行，再由测试执行。
            await service.retry(lead["id"], uuid4())
            first = await run_all(service, unit, lead["id"])
            assert first["status"] == "failed"
            assert [m["sequence"] for m in batches[0].messages] == [1, 2]
            assert seen[-1].summary_through_sequence == 2
            assert [m["sequence"] for m in seen[-1].history] == list(range(3, 13))
            extractor.fail = False
            await service.retry(lead["id"], uuid4())
            repeated = await run_all(service, unit, lead["id"])
            assert repeated["status"] == "succeeded" and len(batches) == 1
            assert repeated["prompt_version"] == "lead-update-summary-v2"
            assert repeated["context_snapshot"]["summary_processing"]["status"] == "cached"
            assert (await service.details(lead["id"]))["draft"]["candidate_data"][
                "quantity"
            ] == "800 个"
            summarizer.fail = True
            await service.submit(lead["conversation_id"], uuid4(), "再次说明产品")
            failed_summary = await run_all(service, unit, lead["id"])
            assert failed_summary["status"] == "succeeded"
            assert failed_summary["context_snapshot"]["summary_processing"]["status"] == "failed"
            assert seen[-1].unsummarized_history_count == 1
            summarizer.fail = False
            await service.submit(lead["conversation_id"], uuid4(), "产品确认")
            assert (await run_all(service, unit, lead["id"]))["status"] == "succeeded"
            assert [m["sequence"] for m in batches[-1].messages] == [3, 4]
            assert seen[-1].summary_version == 2

            entered, release = asyncio.Event(), asyncio.Event()

            class Delayed:
                model_id = "offline/old"

                async def summarize(self, data):
                    entered.set()
                    await release.wait()
                    return SummaryResult("过期结果不得保存", self.model_id, {})

            await service.submit(lead["conversation_id"], uuid4(), "新的产品补充")
            stale_run = await unfinished(unit, lead["id"])
            stale_service = LeadService(unit, extractor, Delayed())
            task = asyncio.create_task(stale_service.execute(stale_run["id"]))
            try:
                await asyncio.wait_for(entered.wait(), 5)
                # 租约内：读取状态不接手。
                current = (await service.details(lead["id"]))["processing"]
                assert current["run_id"] == stale_run["id"]
                async with unit() as repo:
                    await repo.rows(
                        "UPDATE app.processing_runs SET started_at=now()-interval '121 seconds' "
                        "WHERE team_id=:team AND id=:id RETURNING id",
                        id=stale_run["id"],
                    )
                # 租约过期：读取状态接手（RUN_EXPIRED + 第 2 次尝试），执行后成功。
                await service.details(lead["id"])
                resumed = await unfinished(unit, lead["id"])
                assert resumed["attempt_no"] == 2
                assert (await run_all(service, unit, lead["id"]))["status"] == "succeeded"
                release.set()
                assert await task is None  # 晚到的旧摘要什么都不写，安静结束。
            finally:
                release.set()
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
            async with unit() as repo:
                row = await repo.summary(lead["conversation_id"])
                assert row["version"] == 3 and row["through_sequence"] == 5
                assert "过期结果" not in row["content"]
                with pytest.raises(Conflict):
                    await repo.save_summary(
                        lead["conversation_id"],
                        0,
                        row["through_message_id"],
                        5,
                        "错误旧版本",
                        "offline",
                        "v1",
                        {},
                    )
            other = SqlLeadUnitOfWork(app.state.session_factory, UUID(bob["id"]))
            async with other() as repo:
                with pytest.raises(NotFound):
                    await repo.summary(lead["conversation_id"])
                assert await repo.rows("SELECT * FROM app.conversation_summaries") == []
            new = await service.create(exhibition["id"], uuid4())
            await service.submit(new["conversation_id"], uuid4(), "另一个客户")
            await run_all(service, unit, new["id"])
            assert seen[-1].history_summary is None and seen[-1].history == ()
            return lead["id"], lead["conversation_id"]

        lead_id, conversation_id = client.portal.call(verify)
    restored = create_app(settings)
    with TestClient(restored) as client:

        async def verify_restored():
            unit = SqlLeadUnitOfWork(restored.state.session_factory, UUID(alice["id"]))
            async with unit() as repo:
                assert (await repo.summary(conversation_id))["version"] == 3
                await repo.lead(lead_id, lock=True)
                await repo.delete(lead_id)
            async with unit() as repo:
                assert (
                    await repo.rows(
                        "SELECT * FROM app.conversation_summaries WHERE conversation_id=:id",
                        id=conversation_id,
                    )
                    == []
                )

        client.portal.call(verify_restored)
