"""公共原文分配使用真实 Auth/PostgreSQL，AI 是显式替身，不验证真实模型质量。"""

import os
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from submission_ids import REVIEW, review_body, with_ids
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in"
)


def test_public_selection_replay_isolation_and_deleted_target(local_users):  # noqa: F811
    settings, (alice, bob) = local_users
    app = create_app(settings)
    seen = []

    class Model:
        model_id, prompt_version = "public-test-only", "lead-extraction-v1"

        async def extract(self, source):
            seen.append(source)
            changed = tuple(LeadFieldsV1.model_fields) if source.baseline is not None else None
            return ExtractionResult(
                LeadFieldsV1.model_validate(sample_fields()), self.model_id, {}, 1, changed
            )

    app.state.extractor = Model()
    with TestClient(app) as client:
        app.state.processing.time_scale = 0

        def drain():
            client.portal.call(app.state.processing.drain)

        def post(path, data, status=200, user=alice):
            data = with_ids("POST", path, data)
            response = client.post("/api/v1" + path, headers=user["headers"], json=data)
            assert response.status_code == status, response.text
            return response.json()

        def get(path, status=200, user=alice):
            response = client.get("/api/v1" + path, headers=user["headers"])
            assert response.status_code == status, response.text
            return response.json()

        fair = post("/exhibitions", {"name": "公共记录展"}, 201)["id"]
        other = post("/exhibitions", {"name": "另一展会"}, 201)["id"]
        path = f"/exhibitions/{fair}/conversation"
        conversation = get(path)
        assert get(path)["id"] == conversation["id"]
        get(path, 404, bob)
        messages = f"/conversations/{conversation['id']}/messages"
        payload = {"client_message_id": str(uuid4()), "content": "他改成 800 个"}
        first = post(messages, payload, 201)
        assert first["resolution"] == "needs_selection"
        assert post(messages, payload, 201)["id"] == first["id"]
        post(messages, {**payload, "content": "不同原文"}, 409)
        get(messages, 404, bob)
        post(messages, {"client_message_id": str(uuid4()), "content": "越权"}, 404, bob)
        assert "processing_state" not in first  # 随手记不整理，分配给客户后才整理。
        assert seen == []
        assert get(f"/exhibitions/{fair}/leads")["items"] == []

        note = post(messages, {"client_message_id": str(uuid4()), "content": "展会笔记：午休"}, 201)

        def routed(response):
            return response["records"][0]

        assert routed(post(REVIEW, review_body(note, "note"), 202))["resolution"] == "note"
        # 展会笔记可以再“标为笔记”（增补 A.1），只是没有变化。
        assert routed(post(REVIEW, review_body(note, "note"), 202))["resolution"] == "note"
        post(REVIEW, review_body(first, "existing"), 422)
        lead_id = str(uuid4())
        selection = review_body(first, "new", lead_id, request_id=uuid4())
        post(REVIEW, {**selection, "request_id": str(uuid4())}, 404, bob)
        # 同一次提交（同一个 request_id）在两个请求里同时到达，只生效一次（EA-22 先占回执）。
        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(lambda _: post(REVIEW, selection, 202), range(2)))
        copies = {routed(response)["routed_message_id"] for response in responses}
        assert len(copies) == 1
        details = get(f"/leads/{lead_id}")
        assert len(details["messages"]) == 1
        assert details["messages"][0]["recorded_at"] == first["recorded_at"]
        assert details["messages"][0]["content"] == payload["content"]
        post(REVIEW, review_body(first, "new", uuid4()), 409)

        # 分配到客户时同一事务登记了整理；后台做完后这条记录已整理。
        drain()
        assert [m["processing_state"] for m in get(f"/leads/{lead_id}")["messages"]] == [
            "processed"
        ]
        assert seen[0].content == payload["content"] and seen[0].history == ()
        assert seen[0].baseline is None  # 未把公共笔记或其他客户送入模型。
        third = post(messages, {"client_message_id": str(uuid4()), "content": "再补充"}, 201)
        foreign = post(f"/exhibitions/{other}/leads", {"client_lead_id": str(uuid4())}, 201)
        post(REVIEW, review_body(third, "existing", foreign["id"]), 409)
        assert get(path)["messages"][-1]["resolution"] == "needs_selection"
        # EA-06：客户的上一条记录整理失败或还在整理，也能继续分配；运行覆盖所有未整理的记录。
        third_selection = review_body(third, "existing", lead_id, request_id=uuid4())
        post(REVIEW, third_selection, 202)
        drain()
        details = get(f"/leads/{lead_id}")
        assert [m["processing_state"] for m in details["messages"]] == ["processed"] * 2
        assert details["processing"]["state"] == "idle"
        assert [item["content"] for item in seen[1].inputs] == ["再补充"]
        assert seen[1].baseline is not None
        post(REVIEW, third_selection, 202)  # 网络重放：同一个编号只读当前状态，不再复制。
        post(REVIEW, review_body(third, "existing", lead_id), 409)  # 新的提交：已经分配过了。
        assert len(get(f"/leads/{lead_id}")["messages"]) == 2
        older = get(messages + "?before=3")
        assert [item["sequence"] for item in older["items"]] == [1, 2]
        assert (
            client.delete(f"/api/v1/leads/{lead_id}", headers=alice["headers"]).status_code == 204
        )
        history = get(path)["messages"]
        assert len(history) == 3 and history[0]["resolution"] == "customer"
        assert history[0]["routed_message_id"] is None
        # 删除目标后网络重放：只读当前状态，不会重新创建客户。
        assert routed(post(REVIEW, selection, 202))["routed_message_id"] is None
        get(f"/leads/{lead_id}", 404)

    with TestClient(create_app(settings)) as restored:
        history = restored.get("/api/v1" + path, headers=alice["headers"]).json()["messages"]
        assert [row["resolution"] for row in history] == ["customer", "note", "customer"]


def test_public_record_delete_keeps_routed_customer_copy(local_users):  # noqa: F811
    """仅公共原文可删除；用户隔离和已分配客户副本都不能被误伤。"""
    settings, (alice, bob) = local_users
    with TestClient(create_app(settings)) as client:
        fair = client.post(
            "/api/v1/exhibitions",
            headers=alice["headers"],
            json={"name": "删除公共笔记", "id": str(uuid4())},
        ).json()
        conversation = client.get(
            f"/api/v1/exhibitions/{fair['id']}/conversation", headers=alice["headers"]
        ).json()
        base = f"/api/v1/conversations/{conversation['id']}/messages"
        source = client.post(
            base,
            headers=alice["headers"],
            json={"client_message_id": str(uuid4()), "content": "John 要 500 个袋子"},
        ).json()
        lead_id = str(uuid4())
        client.post(
            "/api/v1" + REVIEW,
            headers=alice["headers"],
            json={**review_body(source, "new", lead_id), "request_id": str(uuid4())},
        ).raise_for_status()
        path = f"/api/v1/public-messages/{source['id']}"
        assert client.delete(path, headers=bob["headers"]).status_code == 404
        assert client.delete(path, headers=alice["headers"]).status_code == 204
        assert client.delete(path, headers=alice["headers"]).status_code == 404
        assert client.get(base, headers=alice["headers"]).json()["items"] == []
        customer = client.get(f"/api/v1/leads/{lead_id}", headers=alice["headers"]).json()
        assert customer["messages"][0]["content"] == "John 要 500 个袋子"
        assert (
            client.delete(
                f"/api/v1/public-messages/{customer['messages'][0]['id']}",
                headers=alice["headers"],
            ).status_code
            == 409
        )
