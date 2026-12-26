"""请求体上限（上云批次，第 92 项）：真实应用，不需要数据库。

大部分用例直接按 ASGI 协议调用应用，自己提供 ``receive``：这样能数清楚应用读了多少，
也能构造“没有声明长度”的请求。没带 Authorization 时 401 就表示通过了上限、走到了登录检查。
"""

import asyncio
import json
from uuid import uuid4

import pytest
from fastapi.routing import APIRoute, iter_route_contexts
from fastapi.testclient import TestClient

from app.main import create_app
from app.modules.capture.application.card_recognition import MAX_CARD_IMAGE_BYTES
from app.modules.capture.application.contracts import MAX_AUDIO_BYTES
from app.modules.identity.application.ports import Principal
from app.presentation.body_limit import MAX_BODY_BYTES, RAW_UPLOAD_ROUTES
from app.presentation.dependencies import current_user
from app.shared.infrastructure.config import Settings

LIMIT = 1_048_576
JSON_ROUTE = "/api/v1/invites/preview"
AUDIO_ROUTE = f"/api/v1/conversations/{uuid4()}/transient-transcription"
CARD_ROUTE = f"/api/v1/conversations/{uuid4()}/transient-card-recognition"


def make_app(**settings):
    return create_app(Settings(app_env="test", database_url="", **settings))


class Exchange:
    """发一个请求并记下应用读了几次、读了多少字节，以及完整的回应。"""

    def __init__(self, path=JSON_ROUTE, *, chunks, headers=(), disconnect=False):
        self.reads = self.read_bytes = 0
        self.status, self.headers, self.body = None, {}, b""
        self._chunks, self._disconnect = iter(chunks), disconnect
        self._next = next(self._chunks, None)
        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "root_path": "",
            "headers": list(headers),
            "client": ("127.0.0.1", 1),
            "server": ("test", 80),
        }
        asyncio.run(make_app()(scope, self._receive, self._send))

    async def _receive(self):
        if self._next is None and (self.reads or self._disconnect):
            if self._disconnect:
                return {"type": "http.disconnect"}
            await asyncio.Event().wait()  # 请求体已经交完，客户端还连着
        chunk, self._next = self._next or b"", next(self._chunks, None)
        self.reads += 1
        self.read_bytes += len(chunk)
        more = self._next is not None or self._disconnect
        return {"type": "http.request", "body": chunk, "more_body": more}

    async def _send(self, message):
        if message["type"] == "http.response.start":
            self.status = message["status"]
            self.headers = {k.decode().lower(): v.decode() for k, v in message["headers"]}
        else:
            self.body += message.get("body", b"")

    @property
    def error(self):
        return json.loads(self.body)["error"]


def length(value) -> tuple[bytes, bytes]:
    return (b"content-length", str(value).encode())


def content_type(value: str) -> tuple[bytes, bytes]:
    return (b"content-type", value.encode())


JSON = content_type("application/json")


def padded_json(size: int) -> bytes:
    body = b'{"token": "x"}'
    return body + b" " * (size - len(body))


def in_chunks(body: bytes, size: int = 65_536) -> list[bytes]:
    return [body[i : i + size] for i in range(0, len(body), size)]


@pytest.mark.parametrize("declared", [True, False])
def test_exact_limit_passes_and_one_more_byte_is_413(declared, caplog):
    assert MAX_BODY_BYTES == LIMIT
    headers = [JSON, length(LIMIT)] if declared else [JSON]
    exact = Exchange(chunks=in_chunks(padded_json(LIMIT)), headers=headers)
    assert exact.status == 401  # 通过了上限，走到登录检查

    headers = [JSON, length(LIMIT + 1)] if declared else [JSON]
    with caplog.at_level("INFO", logger="uvicorn.error"):
        over = Exchange(chunks=in_chunks(padded_json(LIMIT + 1)), headers=headers)
    # 没带 Authorization 也是 413，不是 401。
    assert over.status == 413
    assert over.error == {
        "code": "REQUEST_TOO_LARGE",
        "message": "提交的内容太大，无法处理。",
        "retryable": False,
    }
    assert json.loads(over.body)["request_id"] == over.headers["x-request-id"]
    assert over.headers["cache-control"] == "no-store"
    lines = [r.getMessage() for r in caplog.records if "status=413" in r.getMessage()]
    assert len(lines) == 1 and over.headers["x-request-id"] in lines[0]
    if declared:
        assert over.reads == 0


def test_undeclared_body_stops_being_read_at_the_limit():
    """还有很多没发的内容：刚超过上限就停，后面的一块都不读。"""
    response = Exchange(chunks=[b"x" * 65_536] * 1000, headers=[JSON])
    assert response.status == 413
    assert response.read_bytes == LIMIT + 65_536 and response.reads == 17


def test_declared_length_smaller_than_the_body_is_still_counted():
    response = Exchange(chunks=[b"x" * 65_536] * 1000, headers=[JSON, length(10)])
    assert response.status == 413 and response.reads == 17


@pytest.mark.parametrize("kind", ["text/plain", "audio/webm", "application/json", None])
def test_every_content_type_is_limited_on_a_json_route(kind):
    headers = [content_type(kind)] if kind else []
    body = b"x" * (LIMIT + 1)
    assert Exchange(chunks=[body], headers=headers).status == 413
    assert Exchange(chunks=[body], headers=[*headers, length(len(body))]).status == 413


@pytest.mark.parametrize("ensure_ascii", [False, True])
def test_largest_body_of_our_own_client_passes(ensure_ascii):
    """核对文字页一次最多 10 条、每条 12000 个字：直接写中文约 360 KB，全部转义约 720 KB。"""
    records = [{"message_id": str(uuid4()), "content": "展" * 12_000} for _ in range(10)]
    body = json.dumps(
        {"request_id": str(uuid4()), "records": records, "target": "note"},
        ensure_ascii=ensure_ascii,
    ).encode()
    response = Exchange(
        "/api/v1/me/pending/review", chunks=in_chunks(body), headers=[JSON, length(len(body))]
    )
    assert response.status == 401


@pytest.mark.parametrize("value", ["", "abc", "-1", "1.5", "²", "0" * 5000 + "14"])
def test_unreadable_length_is_never_a_500(value):
    headers = [JSON, (b"content-length", value.encode("latin-1"))]
    assert Exchange(chunks=[b'{"token": "x"}'], headers=headers).status == 401


def test_absurdly_long_length_is_413():
    response = Exchange(chunks=[b"{}"], headers=[JSON, length("9" * 5000)])
    assert response.status == 413 and response.reads == 0


def test_disconnect_while_reading_is_not_a_500():
    response = Exchange(chunks=[b'{"token"'], headers=[JSON], disconnect=True)
    assert response.status == 400


class Inspector:
    async def inspect(self, content: bytes, kind: str) -> int:
        return 1000


class Transcriber:
    model_id = "test-only"
    received = 0

    async def transcribe(self, content: bytes, kind: str) -> str:
        self.received = len(content)
        return "John 要 500 个袋子"


@pytest.mark.parametrize("kind", ["audio/webm", "application/json"])
def test_audio_route_keeps_its_own_limit(kind, monkeypatch):
    """录音路由仍收 10 MB，超过时仍是 AUDIO_TOO_LARGE；写成 JSON 类型也一样。"""

    async def owned(*_):
        return None

    monkeypatch.setattr("app.modules.capture.presentation.router.authorize_conversation", owned)
    app = make_app(stt_provider="local_whisper")
    app.dependency_overrides[current_user] = lambda: Principal(uuid4())
    audio = b"\x1a\x45\xdf\xa3".ljust(MAX_AUDIO_BYTES, b"\0")
    with TestClient(app) as client:
        app.state.audio_inspector, app.state.transcriber = Inspector(), Transcriber()
        exact = client.post(AUDIO_ROUTE, content=audio, headers={"content-type": kind})
        over = client.post(AUDIO_ROUTE, content=audio + b"\0", headers={"content-type": kind})
        if kind == "audio/webm":
            assert exact.status_code == 200
            assert app.state.transcriber.received == MAX_AUDIO_BYTES
        else:
            # 大小通过了，格式检查拒绝：JSON 不是录音格式。
            assert exact.status_code == 422
            assert exact.json()["error"]["code"] == "INVALID_INPUT"
    assert over.status_code == 413
    assert over.json()["error"]["code"] == "AUDIO_TOO_LARGE"


@pytest.mark.parametrize("kind", ["audio/webm", "application/json"])
def test_audio_route_reads_nothing_before_sign_in(kind):
    headers = [content_type(kind), length(MAX_AUDIO_BYTES)]
    response = Exchange(AUDIO_ROUTE, chunks=[b"x" * 65_536] * 160, headers=headers)
    assert response.status == 401 and response.reads == 0


@pytest.mark.parametrize("kind", ["image/jpeg", "application/json"])
@pytest.mark.parametrize("declared", [True, False])
def test_card_route_reads_nothing_before_sign_in(kind, declared):
    """写成 JSON 类型也一样：NUL 过滤器不能先把照片读进内存。"""
    headers = [content_type(kind)] + ([length(MAX_CARD_IMAGE_BYTES)] if declared else [])
    response = Exchange(CARD_ROUTE, chunks=[b"x" * 65_536] * 80, headers=headers)
    assert response.status == 401 and response.reads == 0


def test_every_raw_upload_pattern_is_one_route_without_a_body_model():
    contexts = [c for c in iter_route_contexts(make_app().routes) if isinstance(c.route, APIRoute)]
    for method, path in RAW_UPLOAD_ROUTES:
        sample = path.replace("{", "").replace("}", "")
        matches = [
            c for c in contexts if method in c.methods and c.path_regex.match(sample) is not None
        ]
        assert [c.path for c in matches] == [path]
        assert matches[0].body_field is None
