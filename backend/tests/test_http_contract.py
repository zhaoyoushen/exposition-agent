"""验证跨前后端的 HTTP 契约和错误边界，不调用外部模型。"""

from contextlib import asynccontextmanager
from uuid import UUID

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


def test_unhandled_failure_has_request_id_without_stack_leak() -> None:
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


def test_api_docs_are_available_only_outside_production() -> None:
    with TestClient(create_app(Settings(app_env="test"))) as client:
        assert client.get("/docs").status_code == 200
        assert "/api/v1/health" in client.get("/openapi.json").json()["paths"]
    with TestClient(create_app(Settings(app_env="production"))) as client:
        assert client.get("/docs").status_code == 404
        assert client.get("/openapi.json").status_code == 404
        assert client.get("/api/v1/health").status_code == 200
