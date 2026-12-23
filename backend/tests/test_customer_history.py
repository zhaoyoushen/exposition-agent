"""M3：增量语义、历史预算、真实数据库恢复和过期草稿。AI 使用明确替身。"""

import asyncio
import os
from datetime import UTC, datetime
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from processing_support import run_all, unfinished
from pydantic import ValidationError
from team_support import as_admin
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.context import ContextBuilder, merge_changes
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1, LeadPatchV1
from app.modules.leads.application.service import LeadService
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork


def test_explicit_patch_preserves_unmentioned_and_clears_requested():
    baseline = {**sample_fields(), "contact_details": "john@example.test", "notes": "样品两个"}
    candidate = LeadFieldsV1.model_validate(
        {**dict.fromkeys(LeadFieldsV1.model_fields), "quantity": "800 个"}
    )
    merged = merge_changes(baseline, candidate, ("quantity", "contact_details"))
    assert merged["quantity"] == "800 个" and merged["contact_details"] is None
    assert merged["contact_name"] == "John" and merged["notes"] == "样品两个"
    for names in (None, ("owner_id",), ("quantity", "quantity")):
        with pytest.raises(ValueError):
            merge_changes(baseline, candidate, names)
    with pytest.raises(ValidationError):
        LeadPatchV1.model_validate({**sample_fields(), "changed_fields": ["owner_id"]})


def test_context_budget_does_not_crop_baseline_or_new_message():
    date = datetime(2026, 9, 13, tzinfo=UTC)
    previous = [{"sequence": n, "content": "旧" * 3000, "recorded_at": date} for n in range(1, 11)]
    fields = {**sample_fields(), "quantity": "800 个"}
    source = ContextBuilder().build(
        [{"sequence": 21, "content": "明天联系", "recorded_at": date}],
        {"confirmed_data": fields},
        None,
        {"timezone": "Europe/Paris", "name": "A 展会"},
        {"company_background": "", "product_glossary": ""},
        previous,
        20,
    )
    assert source.content == "明天联系" and source.recorded_at == date
    assert source.baseline["quantity"] == "800 个"
    assert [item["sequence"] for item in source.history] == [7, 8, 9, 10]
    assert source.omitted_history_count == 16
    draft = {"candidate_data": {**fields, "quantity": "900 个"}}
    assert (
        ContextBuilder()
        .build(
            [{"sequence": 3, "content": "删除电话", "recorded_at": date}],
            {"confirmed_data": fields},
            draft,
            {"timezone": "Europe/Paris", "name": "A"},
            {"company_background": "", "product_glossary": ""},
            [],
            0,
        )
        .baseline["quantity"]
        == "900 个"
    )


@pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in")
def test_customer_continuation_restore_and_concurrent_edit(local_users):  # noqa: F811
    settings, (alice, bob) = local_users
    app = create_app(settings)
    lead_id = uuid4()
    with TestClient(app) as client:

        async def verify():
            unit = SqlLeadUnitOfWork(app.state.session_factory, UUID(alice["id"]))
            seen = []
            entered, release = asyncio.Event(), asyncio.Event()

            class Model:
                model_id, prompt_version = "history-test-only", "lead-extraction-v1"

                async def extract(self, source):
                    seen.append(source)
                    if source.content == "新客户 Alice":
                        assert source.baseline is None and source.history == ()
                        return ExtractionResult(
                            LeadFieldsV1.model_validate(
                                {
                                    **dict.fromkeys(LeadFieldsV1.model_fields),
                                    "contact_name": "Alice",
                                }
                            ),
                            self.model_id,
                            {},
                            1,
                        )
                    if source.baseline is None:
                        return ExtractionResult(
                            LeadFieldsV1.model_validate(
                                {
                                    **sample_fields(),
                                    "contact_details": "john@example.test",
                                    "notes": "样品两个",
                                }
                            ),
                            self.model_id,
                            {},
                            1,
                        )
                    if source.content == "慢速更正":
                        entered.set()
                        await release.wait()
                    # 故意让名单外字段是 null，验证服务端不会抹去 John/样品资料。
                    fields = {**dict.fromkeys(LeadFieldsV1.model_fields), "quantity": "800 个"}
                    changes = (
                        ("contact_details",) if source.content == "删除电话" else ("quantity",)
                    )
                    return ExtractionResult(
                        LeadFieldsV1.model_validate(fields), self.model_id, {}, 1, changes
                    )

            service = LeadService(unit, Model())
            async with unit() as repo:
                exhibition = await repo.one(
                    """INSERT INTO app.exhibitions
                    (id,team_id,created_by,name,timezone,created_at,updated_at)
                    VALUES(:id,:team,:me,'跨天展会','Europe/Paris',now(),now()) RETURNING *""",
                    id=uuid4(),
                )
            lead = await service.create(exhibition["id"], lead_id)
            conversation = lead["conversation_id"]

            async def message(content, day):
                saved = await service.submit(conversation, uuid4(), content)
                # app_runtime 没有 messages.recorded_at / captured_at 的 UPDATE 权限
                # （ADR 0014 授权矩阵），测试用迁移角色改写接收时间和采集时间来模拟跨天录入
                # （EA-08 起相对日期按采集时间解析）。
                with as_admin(settings) as conn:
                    when = datetime(2026, 9, day, 10, tzinfo=UTC)
                    conn.execute(
                        "UPDATE app.messages SET recorded_at=%s, captured_at=%s WHERE id=%s",
                        [when, when, saved["id"]],
                    )
                return saved

            await message("John 500 个", 12)
            run = await run_all(service, unit, lead_id)
            draft = (await service.details(lead_id))["draft"]
            await service.confirm(draft["id"], draft["revision"], 0, uuid4())
            await message("改成 800 个", 13)
            await run_all(service, unit, lead_id)
            details = await service.details(lead_id)
            assert details["confirmed_data"]["quantity"] == "约 500 个"
            updated = details["draft"]
            assert updated["candidate_data"]["contact_name"] == "John"
            assert updated["candidate_data"]["notes"] == "样品两个"
            assert updated["candidate_data"]["quantity"] == "800 个"
            assert updated["changed_fields"] == ["quantity"]
            assert seen[-1].recorded_at.day == 13 and seen[-1].history[0]["sequence"] == 1
            await message("删除电话", 13)
            await run_all(service, unit, lead_id)
            latest = (await service.details(lead_id))["draft"]
            assert latest["candidate_data"]["contact_details"] is None
            assert latest["candidate_data"]["quantity"] == "800 个"
            from app.modules.leads.domain.entities import Conflict

            with pytest.raises(Conflict):
                await service.confirm(updated["id"], updated["revision"], 1, uuid4())
            await service.confirm(latest["id"], latest["revision"], 1, uuid4())
            manual = await service.manual_draft(lead_id, 2)
            await message("慢速更正", 14)
            slow = await unfinished(unit, lead_id)
            task = asyncio.create_task(service.execute(slow["id"]))
            try:
                await asyncio.wait_for(entered.wait(), 3)
                await service.edit(
                    manual["id"],
                    manual["revision"],
                    LeadFieldsV1.model_validate(
                        {
                            **manual["candidate_data"],
                            "notes": "人工新备注",
                        }
                    ),
                    uuid4(),
                )
                release.set()
                await task
                async with unit() as repo:
                    conflict = await repo.run(slow["id"])
                assert conflict["error_code"] == "CONTEXT_CHANGED"
                # 验收第 7 项：基线变化自动重试（第 2 次尝试），新草稿建在编辑后的基线上。
                retry = await unfinished(unit, lead_id)
                assert retry["attempt_no"] == 2 and retry["context_snapshot"]["draft_revision"] == 2
                await run_all(service, unit, lead_id)
                assert (await service.details(lead_id))["draft"]["candidate_data"][
                    "notes"
                ] == "人工新备注"
            finally:
                release.set()
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
            other = await service.create(exhibition["id"], uuid4())
            await service.submit(other["conversation_id"], uuid4(), "新客户 Alice")
            await run_all(service, unit, other["id"])
            assert (await service.details(other["id"]))["draft"]["candidate_data"][
                "quantity"
            ] is None
            async with unit() as repo:
                assert (await repo.run(run["id"]))["context_snapshot"]["baseline"] is None
            history = await service.messages(conversation, before=3)
            assert [item["sequence"] for item in history] == [1, 2]

        client.portal.call(verify)
        denied = client.get(f"/api/v1/leads/{lead_id}", headers=bob["headers"])
        assert denied.status_code == 404
    with TestClient(create_app(settings)) as restarted:
        response = restarted.get(f"/api/v1/leads/{lead_id}", headers=alice["headers"])
        assert response.status_code == 200
        restored = response.json()
        assert len(restored["messages"]) == 4 and restored["version"] == 2
        assert restored["draft"]["candidate_data"]["notes"] == "人工新备注"
