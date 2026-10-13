"""首次有内容才建客户的真实数据库事务验收；只在本地测试基础设施显式启用。"""

import os
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from test_workspace_integration import local_users  # noqa: F401

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in"
)


def test_first_message_creates_one_lead_atomically_and_retries(local_users):  # noqa: F811
    settings, (alice, bob) = local_users
    with TestClient(create_app(settings)) as client:
        fair = client.post(
            "/api/v1/exhibitions", headers=alice["headers"], json={"name": "新建客户时机"}
        ).json()
        path = f"/api/v1/exhibitions/{fair['id']}/leads/with-message"
        list_path = f"/api/v1/exhibitions/{fair['id']}/leads"
        body = {
            "client_lead_id": str(uuid4()),
            "client_message_id": str(uuid4()),
            "content": "虚构公司 ACME，需要 500 个棉布袋。",
        }
        assert client.get(list_path, headers=alice["headers"]).json()["items"] == []
        assert client.post(path, headers=alice["headers"], json={**body, "content": " "}).status_code == 422
        assert client.get(list_path, headers=alice["headers"]).json()["items"] == []
        assert client.post(path, headers=bob["headers"], json=body).status_code == 404
        assert client.get(list_path, headers=alice["headers"]).json()["items"] == []

        first = client.post(path, headers=alice["headers"], json=body)
        assert first.status_code == 201, first.text
        result = first.json()
        assert result["lead_id"] == body["client_lead_id"]
        assert client.post(path, headers=alice["headers"], json=body).json() == result
        changed = client.post(path, headers=alice["headers"], json={**body, "content": "不同内容"})
        assert changed.status_code == 409
        rolled_back = client.post(
            path,
            headers=alice["headers"],
            json={**body, "client_lead_id": str(uuid4()), "content": "另一客户"},
        )
        assert rolled_back.status_code == 409
        assert len(client.get(list_path, headers=alice["headers"]).json()["items"]) == 1
        details = client.get(f"/api/v1/leads/{result['lead_id']}", headers=alice["headers"]).json()
        assert len(details["messages"]) == 1
        assert details["messages"][0]["content"] == body["content"]
