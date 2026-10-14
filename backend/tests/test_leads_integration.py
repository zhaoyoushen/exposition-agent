"""真实 Auth/PostgreSQL 的文字闭环测试；AI 端口为明确的测试替身。"""

import asyncio
import os
from io import BytesIO
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1
from app.modules.leads.application.service import LeadService
from app.modules.leads.domain.entities import Conflict
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")


def test_lead_search_pagination_and_owner_scope(local_users):  # noqa: F811
    """真实数据库验证总数、跨页、通配符按字面匹配及用户隔离。"""
    settings, (alice, bob) = local_users
    app = create_app(settings)
    with TestClient(app) as client:
        headers = alice["headers"]
        exhibition = client.post(
            "/api/v1/exhibitions", json={"name": "Search test"}, headers=headers
        ).json()
        path = f"/api/v1/exhibitions/{exhibition['id']}/leads"
        ids = []
        for _ in range(21):
            response = client.post(path, json={"client_lead_id": str(uuid4())}, headers=headers)
            assert response.status_code == 201
            ids.append(response.json()["id"])

        async def confirm_one():
            unit = SqlLeadUnitOfWork(app.state.session_factory, UUID(alice["id"]))
            async with unit() as repo:
                await repo.rows(
                    """UPDATE app.leads SET confirmed_data=CAST(:data AS jsonb)
                       WHERE owner_id=:owner AND id=:id RETURNING id""",
                    id=UUID(ids[0]),
                    data=(
                        '{"company":"Acme%","country":"France","contact_name":"Jean",'
                        '"product":"bags","requirements":"recycled"}'
                    ),
                )

        client.portal.call(confirm_one)
        first_response = client.get(path, headers=headers)
        second_response = client.get(path + "?offset=20", headers=headers)
        assert first_response.status_code == 200, first_response.text
        assert second_response.status_code == 200, second_response.text
        first = first_response.json()
        second = second_response.json()
        assert first["total"] == second["total"] == 21
        assert len(first["items"]) == 20 and len(second["items"]) == 1
        assert first["next_offset"] == 20 and second["next_offset"] is None
        assert len({item["id"] for item in first["items"] + second["items"]}) == 21
        for search in ("Acme", "France", "Jean", "bags", "recycled", "%"):
            found = client.get(path, params={"q": search}, headers=headers).json()
            assert found["total"] == 1 and found["items"][0]["id"] == ids[0]
        assert client.get(path, params={"q": "_"}, headers=headers).json()["total"] == 0
        assert client.get(path, params={"q": "Acme"}, headers=bob["headers"]).status_code == 404
        assert client.get(path, params={"q": "x" * 101}, headers=headers).status_code == 422


def test_processing_lease_and_parallel_confirmation(local_users):  # noqa: F811
    settings, (alice, _) = local_users
    app = create_app(settings)
    with TestClient(app) as client:

        async def verify():
            unit = SqlLeadUnitOfWork(app.state.session_factory, UUID(alice["id"]))
            async with unit() as repo:
                exhibition = await repo.one(
                    """INSERT INTO app.exhibitions(id,owner_id,name,timezone,created_at,updated_at)
                       VALUES(:id,:owner,'Concurrent','Europe/Paris',now(),now()) RETURNING *""",
                    id=uuid4(),
                )
                lead = await repo.create(exhibition["id"], uuid4())
                message = await repo.submit(lead["conversation_id"], uuid4(), "John")
            started, release = asyncio.Event(), asyncio.Event()

            class GateExtractor:
                model_id, prompt_version, count = "test-only", "lead-extraction-v1", 0

                async def extract(self, source):
                    self.count += 1
                    if self.count == 1:
                        started.set()
                        await release.wait()
                    fields = {**sample_fields(), "notes": f"attempt-{self.count}"}
                    return ExtractionResult(
                        LeadFieldsV1.model_validate(fields), self.model_id, {}, 1
                    )

            extractor = GateExtractor()
            service = LeadService(unit, extractor)
            first = asyncio.create_task(service.process(message["id"], uuid4()))
            try:
                await asyncio.wait_for(started.wait(), 3)
                duplicate = await service.process(message["id"], uuid4())
                assert duplicate["status"] == "running" and extractor.count == 1
                # 推进数据库租约时间，避免测试真的等待两分钟。
                async with unit() as repo:
                    await repo.rows(
                        """UPDATE app.processing_runs SET started_at=now()-interval '121 seconds'
                           WHERE owner_id=:owner AND id=:id RETURNING id""",
                        id=duplicate["id"],
                    )
                replacement = await service.process(message["id"], uuid4())
                assert replacement["status"] == "succeeded"
                release.set()
                with pytest.raises(Conflict):
                    await first
                details = await service.details(lead["id"])
                draft = details["draft"]
                assert draft["candidate_data"]["notes"] == "attempt-2"
                results = await asyncio.gather(
                    service.confirm(draft["id"], 1, 0), service.confirm(draft["id"], 1, 0)
                )
                assert [row["version"] for row in results] == [1, 1]
                assert len(details["runs"]) == 2
                await service.delete(lead["id"])
            finally:
                release.set()
                if not first.done():
                    first.cancel()
                    await asyncio.gather(first, return_exceptions=True)

        client.portal.call(verify)


def test_text_failure_retry_confirm_export_and_isolation(local_users):  # noqa: F811
    settings, (alice, bob) = local_users
    # 即使使用者稍后配置真实密钥，本测试也不会消耗模型额度。
    settings = settings.model_copy(update={"extraction_model": ""})
    app = create_app(settings)
    with TestClient(app) as client:

        def post(path, data, user=alice):
            response = client.post("/api/v1" + path, json=data, headers=user["headers"])
            assert response.status_code in (200, 201), response.text
            return response.json()

        def get(path, user=alice):
            return client.get("/api/v1" + path, headers=user["headers"])

        exhibition = post("/exhibitions", {"name": "M2 test"})
        key = {"client_lead_id": str(uuid4())}
        lead = post(f"/exhibitions/{exhibition['id']}/leads", key)
        assert post(f"/exhibitions/{exhibition['id']}/leads", key) == lead
        path = f"/leads/{lead['id']}"
        message_path = f"/conversations/{lead['conversation_id']}/messages"
        message_data = {"client_message_id": str(uuid4()), "content": "John 需要约 500 个。"}
        message = post(message_path, message_data)
        assert post(message_path, message_data)["id"] == message["id"]
        assert (
            client.post(
                "/api/v1" + message_path,
                headers=alice["headers"],
                json={**message_data, "content": "不同内容"},
            ).status_code
            == 409
        )
        process = f"/messages/{message['id']}/process"
        attempt = {"attempt_id": str(uuid4())}
        failed = post(process, attempt)
        assert failed["status"] == "failed" and failed["error_code"] == "MODEL_NOT_CONFIGURED"
        assert post(process, attempt)["id"] == failed["id"]
        assert get(path).json()["messages"][0]["content"] == message_data["content"]
        export = f"/exhibitions/{exhibition['id']}/export.xlsx"
        assert load_workbook(BytesIO(get(export).content)).active.max_row == 1

        class TestExtractor:
            model_id, prompt_version, count = "test-only", "lead-extraction-v1", 0

            async def extract(self, source):
                self.count += 1
                assert source.content == message_data["content"]

                # 模型期间另开事务能读到已提交原文并取得客户锁，证明未持有长事务。
                async def check_committed():
                    unit = SqlLeadUnitOfWork(app.state.session_factory, UUID(alice["id"]))
                    async with unit() as repo:
                        await repo.lead(UUID(lead["id"]), lock=True)
                        assert (await repo.message(UUID(message["id"])))[
                            "content"
                        ] == source.content

                await asyncio.wait_for(check_committed(), timeout=2)
                return ExtractionResult(
                    LeadFieldsV1.model_validate(sample_fields()), self.model_id, {}, 1
                )

        extractor = TestExtractor()
        app.state.extractor = extractor
        run = post(process, {"attempt_id": str(uuid4())})
        assert run["status"] == "succeeded"
        assert post(process, {"attempt_id": str(uuid4())})["id"] == run["id"]
        assert extractor.count == 1
        draft = get(path).json()["draft"]
        draft_path = f"/lead-drafts/{draft['id']}"
        fields = {**draft["candidate_data"], "company": "=1+1", "notes": "人工核对"}
        edit = {"revision": 1, "fields": fields}
        saved = client.patch("/api/v1" + draft_path, headers=alice["headers"], json=edit)
        assert saved.status_code == 200, saved.text
        assert (
            client.patch("/api/v1" + draft_path, headers=alice["headers"], json=edit).status_code
            == 409
        )
        assert load_workbook(BytesIO(get(export).content)).active.max_row == 1
        assert (
            client.post(
                "/api/v1" + draft_path + "/confirm",
                headers=alice["headers"],
                json={"revision": 2, "base_version": 99},
            ).status_code
            == 409
        )
        confirmation = {"revision": 2, "base_version": 0}
        confirmed = post(draft_path + "/confirm", confirmation)
        assert confirmed["version"] == 1
        assert post(draft_path + "/confirm", confirmation)["version"] == 1
        sheet = load_workbook(BytesIO(get(export).content)).active
        assert sheet["A2"].value == "=1+1" and sheet["A2"].data_type == "s"
        assert sheet["B2"].value == "John"
        manual = post(path + "/drafts", {"base_version": 1})
        assert manual["candidate_data"] == fields
        assert get(path).json()["confirmed_data"] == fields

        async def verify_new_table_rls():
            unit = SqlLeadUnitOfWork(app.state.session_factory, UUID(bob["id"]))
            async with unit() as repo:
                # 故意不加 owner WHERE：直接验证数据库策略，而不是仓储过滤。
                for table in (
                    "leads",
                    "conversations",
                    "messages",
                    "lead_drafts",
                    "processing_runs",
                ):
                    row = await repo.one(f"SELECT count(*) AS count FROM app.{table}")
                    assert row["count"] == 0

        client.portal.call(verify_new_table_rls)
        for forbidden in (path, message_path, export, f"/processing-runs/{run['id']}"):
            assert get(forbidden, bob).status_code == 404
        assert (
            client.patch("/api/v1" + draft_path, headers=bob["headers"], json=edit).status_code
            == 404
        )
        assert (
            client.post("/api/v1" + process, headers=bob["headers"], json=attempt).status_code
            == 404
        )
        assert client.delete("/api/v1" + path, headers=bob["headers"]).status_code == 404
    with TestClient(create_app(settings)) as restarted:
        assert restarted.get("/api/v1" + path, headers=alice["headers"]).json()["version"] == 1
        assert restarted.delete("/api/v1" + path, headers=alice["headers"]).status_code == 204
        for deleted in (path, message_path, f"/processing-runs/{run['id']}"):
            assert restarted.get("/api/v1" + deleted, headers=alice["headers"]).status_code == 404
