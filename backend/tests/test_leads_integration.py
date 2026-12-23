"""真实 Auth/PostgreSQL 的文字闭环测试；AI 端口为明确的测试替身。"""

import asyncio
import os
from io import BytesIO
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from processing_support import unfinished
from submission_ids import with_ids
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1
from app.modules.leads.application.service import LeadService
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")


def test_two_executors_never_write_two_drafts_and_parallel_confirmation(local_users):  # noqa: F811
    """EA-05 验收第 13 项：两个执行器同时执行同一个运行，只有一个写草稿；晚到的什么都不写。"""
    settings, (alice, _) = local_users
    app = create_app(settings)
    with TestClient(app) as client:

        async def verify():
            unit = SqlLeadUnitOfWork(app.state.session_factory, UUID(alice["id"]))
            async with unit() as repo:
                exhibition = await repo.one(
                    """INSERT INTO app.exhibitions
                       (id,team_id,created_by,name,timezone,created_at,updated_at)
                       VALUES(:id,:team,:me,'Concurrent','Europe/Paris',now(),now())
                       RETURNING *""",
                    id=uuid4(),
                )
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
            # 两个“进程”：各自的服务实例，没有共享内存，只共享数据库。
            first_executor, second_executor = (LeadService(unit, extractor) for _ in range(2))
            lead = await first_executor.create(exhibition["id"], uuid4())
            await first_executor.submit(lead["conversation_id"], uuid4(), "John")
            run = await unfinished(unit, lead["id"])
            first = asyncio.create_task(first_executor.execute(run["id"]))
            try:
                await asyncio.wait_for(started.wait(), 3)
                await second_executor.execute(run["id"])
                release.set()
                assert await first is None  # 晚到的结果安静结束，不写草稿。
                async with unit() as repo:
                    drafts = await repo.rows(
                        "SELECT * FROM app.lead_drafts WHERE team_id=:team AND lead_id=:id",
                        id=lead["id"],
                    )
                    finished = await repo.run(run["id"])
                assert len(drafts) == 1 and drafts[0]["candidate_data"]["notes"] == "attempt-2"
                assert finished["status"] == "succeeded" and finished["draft_id"] == drafts[0]["id"]
                details = await first_executor.details(lead["id"])
                draft = details["draft"]
                assert details["processing"]["state"] == "idle"
                # 同一次确认的两次并发重试（同一个 request_id）：只生效一次，两次都成功（EA-22）。
                same = uuid4()
                results = await asyncio.gather(
                    first_executor.confirm(draft["id"], 1, 0, same),
                    first_executor.confirm(draft["id"], 1, 0, same),
                )
                assert [row["version"] for row in results] == [1, 1]
                await first_executor.delete(lead["id"])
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
            data = with_ids("POST", path, data)
            response = client.post("/api/v1" + path, json=data, headers=user["headers"])
            assert response.status_code in (200, 201, 202), response.text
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
        # 提交时登记后台整理（EA-05）；没配置模型时整理失败，原文保留，客户显示“整理失败”。
        app.state.processing.time_scale = 0

        def drain():
            client.portal.call(app.state.processing.drain)

        drain()
        failed = get(path).json()
        assert failed["messages"][0]["content"] == message_data["content"]
        assert failed["messages"][0]["processing_state"] == "failed"
        assert failed["processing"]["state"] == "failed"
        assert failed["processing"]["error_code"] == "MODEL_NOT_CONFIGURED"
        assert failed["processing"]["failure_kind"] == "not_configured"
        process = f"/leads/{lead['id']}/process"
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
        attempt = {"attempt_id": str(uuid4())}
        run = post(process, attempt)["run"]
        drain()
        assert get(f"/processing-runs/{run['id']}").json()["status"] == "succeeded"
        assert post(process, attempt)["run"]["id"] == run["id"]
        assert post(process, {"attempt_id": str(uuid4())})["processing"]["state"] == "idle"
        drain()
        assert extractor.count == 1
        draft = get(path).json()["draft"]
        draft_path = f"/lead-drafts/{draft['id']}"
        fields = {**draft["candidate_data"], "company": "=1+1", "notes": "人工核对"}
        edit = {"revision": 1, "fields": fields}
        # 不带 request_id 的请求体每次补一个新 ID：两次是两次不同的保存，第二次 revision 已过时。
        patch_body = lambda: with_ids("PATCH", draft_path, edit)  # noqa: E731
        saved = client.patch("/api/v1" + draft_path, headers=alice["headers"], json=patch_body())
        assert saved.status_code == 200, saved.text
        assert (
            client.patch(
                "/api/v1" + draft_path, headers=alice["headers"], json=patch_body()
            ).status_code
            == 409
        )
        assert load_workbook(BytesIO(get(export).content)).active.max_row == 1
        assert (
            client.post(
                "/api/v1" + draft_path + "/confirm",
                headers=alice["headers"],
                json={"revision": 2, "base_version": 99, "request_id": str(uuid4())},
            ).status_code
            == 409
        )
        # 同一个 request_id 重发：重放返回成功，版本不再递增（EA-22）。
        confirmation = {"revision": 2, "base_version": 0, "request_id": str(uuid4())}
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
            client.patch(
                "/api/v1" + draft_path, headers=bob["headers"], json=patch_body()
            ).status_code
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
