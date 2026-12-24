"""验证跨前后端的 HTTP 契约和错误边界，不调用外部模型。"""

from contextlib import asynccontextmanager
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.shared.infrastructure.config import Settings


def test_readiness_requires_database_and_keeps_failure_private() -> None:
    settings = Settings(app_env="test", database_url="")
    application = create_app(settings)
    with TestClient(application) as client:
        assert client.get("/api/v1/health").status_code == 200
        assert client.get("/api/v1/ready").status_code == 503

        @asynccontextmanager
        async def unavailable():
            raise OSError("private database credentials")
            yield  # pragma: no cover

        application.state.session_factory = unavailable
        response = client.get("/api/v1/ready")
        assert response.status_code == 503
        assert "private" not in response.text
        assert response.json()["request_id"] == response.headers["X-Request-ID"]


def test_health_is_live_and_request_ids_are_unique() -> None:
    with TestClient(create_app(Settings(app_env="test"))) as client:
        first = client.get("/api/v1/health")
        second = client.get("/api/v1/health")
    assert first.status_code == 200
    assert first.json()["status"] == "ok"
    assert first.json()["request_id"] == first.headers["X-Request-ID"]
    assert first.json()["request_id"] != second.json()["request_id"]
    assert first.headers["cache-control"] == "no-store"
    UUID(first.json()["request_id"])


def test_missing_route_returns_uniform_error() -> None:
    with TestClient(create_app(Settings(app_env="test"))) as client:
        response = client.get("/api/v1/not-found")
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "NOT_FOUND"
    assert response.json()["request_id"] == response.headers["X-Request-ID"]


def test_validation_error_does_not_echo_input() -> None:
    application = create_app(Settings(app_env="test"))

    @application.get("/test/number")
    async def number(value: int) -> int:
        return value

    with TestClient(application) as client:
        response = client.get("/test/number?value=private-input")
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "VALIDATION_ERROR"
    assert "private-input" not in response.text


def test_unhandled_failure_has_request_id_without_stack_leak(caplog) -> None:
    application = create_app(Settings(app_env="test"))

    @application.get("/test/failure")
    async def fail() -> None:
        raise RuntimeError("internal-sensitive-detail")

    with TestClient(application) as client:
        response = client.get("/test/failure")
    assert response.status_code == 500
    assert response.json()["error"]["retryable"] is True
    assert response.json()["request_id"] == response.headers["X-Request-ID"]
    assert "internal-sensitive-detail" not in response.text
    records = [record for record in caplog.records if record.name == "uvicorn.error"]
    assert any("exception_type=RuntimeError" in record.getMessage() for record in records)
    assert all("internal-sensitive-detail" not in record.getMessage() for record in records)
    assert all(record.exc_info is None for record in records)


@pytest.mark.parametrize("status,state", [("running", "processing"), ("failed", "failed")])
def test_processing_log_links_actual_run_without_private_payload(caplog, status, state):
    """手动重新整理（EA-05/06：POST /leads/{id}/process，202）的日志只有 ID 和状态。"""
    from app.modules.leads.presentation.router import lead_service

    application = create_app(Settings(app_env="test"))
    run_id, attempt_id, lead_id = uuid4(), uuid4(), uuid4()

    class Service:
        async def retry(self, lead, attempt):
            assert lead == lead_id and attempt == attempt_id
            return {
                "run": {
                    "id": str(run_id),
                    "status": status,
                    "context_snapshot": {"content": "private-customer-text"},
                },
                "processing": {"state": state},
            }

    application.dependency_overrides[lead_service] = lambda: Service()
    with caplog.at_level("INFO", logger="uvicorn.error"), TestClient(application) as client:
        response = client.post(
            f"/api/v1/leads/{lead_id}/process?secret=private-query",
            json={"attempt_id": str(attempt_id)},
            headers={"Authorization": "Bearer private-token", "X-Request-ID": "untrusted-id"},
        )
        removed = client.post(
            f"/api/v1/messages/{lead_id}/process", json={"attempt_id": str(attempt_id)}
        )
    assert response.status_code == 202
    assert removed.status_code == 404  # 旧的按记录整理接口已删除。
    logs = "\n".join(r.getMessage() for r in caplog.records if r.name == "uvicorn.error")
    assert f"request_id={response.headers['X-Request-ID']} run_id={run_id} status={status}" in logs
    assert f"state={state}" in logs
    assert "route=/api/v1/leads/{lead_id}/process" in logs
    for private in ("private-customer-text", "private-query", "private-token", "untrusted-id"):
        assert private not in logs


def test_submit_logs_server_duration_without_content(caplog):
    """提交记录单独记一行服务端耗时（QA 测“提交到能开始下一位” P90 时用来归因），不记原文。"""
    from app.modules.leads.presentation.router import lead_service

    application = create_app(Settings(app_env="test"))
    conversation_id, message_id = uuid4(), uuid4()

    class Service:
        async def submit(self, conversation, client_id, content, epoch, captured_at, **capture):
            return {
                "id": str(message_id),
                "content": content,
                "processing": {"state": "processing"},
            }

    application.dependency_overrides[lead_service] = lambda: Service()
    with caplog.at_level("INFO", logger="uvicorn.error"), TestClient(application) as client:
        response = client.post(
            f"/api/v1/conversations/{conversation_id}/messages",
            json={"client_message_id": str(uuid4()), "content": "private-customer-text"},
            headers={"X-Membership-Epoch": str(uuid4())},
        )
    assert response.status_code == 201
    logs = "\n".join(r.getMessage() for r in caplog.records if r.name == "uvicorn.error")
    assert f"submit_message request_id={response.headers['X-Request-ID']}" in logs
    assert f"message_id={message_id} processing=processing duration_ms=" in logs
    assert "private-customer-text" not in logs


def test_api_docs_are_available_only_outside_production() -> None:
    with TestClient(create_app(Settings(app_env="test"))) as client:
        assert client.get("/docs").status_code == 200
        assert "/api/v1/health" in client.get("/openapi.json").json()["paths"]
    with TestClient(create_app(Settings(app_env="production"))) as client:
        assert client.get("/docs").status_code == 404
        assert client.get("/openapi.json").status_code == 404
        assert client.get("/api/v1/health").status_code == 200
