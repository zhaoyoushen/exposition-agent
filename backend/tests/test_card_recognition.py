"""名片识别用例、接口和本地替身（EA-09）：校验、失败语义、不落盘、不进日志。

不联网、不用数据库。"""

import asyncio
import base64
import hashlib
import json
import logging
import tempfile
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.modules.capture.application.card_recognition import (
    MAX_CARD_IMAGE_BYTES,
    MAX_CARD_TEXT_CHARS,
    MAX_CONCURRENT_RECOGNITIONS,
    CardImageTooLarge,
    TransientCardRecognitionService,
    read_card_image,
)
from app.modules.capture.infrastructure.card_recognizer import (
    STUB_CARD_TEXT,
    StubCardRecognizer,
    create_card_recognizer,
    load_stub_texts,
)
from app.modules.capture.presentation import router as capture_router
from app.modules.identity.application.ports import Principal
from app.presentation.dependencies import current_user
from app.shared.domain.errors import InvalidInput, NotFound
from app.shared.infrastructure.config import Settings

#: 只有文件头的假照片；用例不解码。
IMAGE = b"\xff\xd8\xff\xe0fictional-card-photo"


async def stream(content, size=64 * 1024):
    for start in range(0, len(content), size):
        yield content[start : start + size]


def recognize(recognizer, content=IMAGE, kind="image/jpeg", **options):
    service = TransientCardRecognitionService(recognizer, asyncio.Semaphore(1), **options)
    return asyncio.run(service.recognize(stream(content), kind))


class Unreachable:
    model_id = "unreachable"

    async def recognize(self, content, content_type):
        pytest.fail("provider called")


@pytest.mark.parametrize(
    "content,kind",
    [
        (b"", "image/jpeg"),
        (b"not an image", "image/jpeg"),
        (b"\x89PNG\r\n\x1a\nxxxx", "image/jpeg"),
        (IMAGE, "image/heic"),
        (IMAGE, "text/html"),
        (IMAGE, ""),
    ],
    ids=["empty", "bad-header", "mismatch", "heic", "html", "no-type"],
)
def test_invalid_photo_never_reaches_the_provider(content, kind):
    with pytest.raises(InvalidInput):
        recognize(Unreachable(), content, kind)


def test_size_limit_is_inclusive_and_type_is_normalized():
    exact = IMAGE + b"x" * (MAX_CARD_IMAGE_BYTES - len(IMAGE))
    read = read_card_image(stream(exact), "IMAGE/JPEG; q=1", MAX_CARD_IMAGE_BYTES)
    assert asyncio.run(read) == exact


def test_oversize_photo_is_refused_before_or_while_reading():
    async def endless():
        while True:
            yield b"\xff\xd8\xff" + b"x" * 1024 * 1024

    async def untouched():
        pytest.fail("body read")
        yield b""

    too_big = MAX_CARD_IMAGE_BYTES + 1
    with pytest.raises(CardImageTooLarge):  # 声明的长度超限：一个字节都不读
        asyncio.run(read_card_image(untouched(), "image/jpeg", too_big))
    for declared in (None, 10):  # 没有声明，或声明不实：读到上限就停
        with pytest.raises(CardImageTooLarge):
            asyncio.run(read_card_image(endless(), "image/jpeg", declared))


def test_success_returns_trimmed_text_in_the_transcription_shape():
    assert recognize(StubCardRecognizer("\n Lena Vogt \n")) == {
        "status": "succeeded",
        "original_text": "Lena Vogt",
    }


@pytest.mark.parametrize(
    "recognizer,code",
    [
        (StubCardRecognizer(" \n "), "CARD_NO_TEXT"),
        (StubCardRecognizer("x" * (MAX_CARD_TEXT_CHARS + 1)), "CARD_RECOGNITION_UNAVAILABLE"),
        (StubCardRecognizer(error_code="CARD_NO_TEXT"), "CARD_NO_TEXT"),
        (create_card_recognizer("disabled", "production"), "CARD_RECOGNITION_NOT_CONFIGURED"),
    ],
    ids=["blank", "too-long", "provider-error", "disabled"],
)
def test_failures_are_results_with_a_safe_code(recognizer, code):
    assert recognize(recognizer) == {
        "status": "failed",
        "original_text": None,
        "error_code": code,
    }


def test_slow_provider_times_out():
    class Slow:
        model_id = "slow"

        async def recognize(self, content, content_type):
            await asyncio.sleep(5)

    result = recognize(Slow(), budget_seconds=0.01)
    assert result["error_code"] == "CARD_RECOGNITION_TIMEOUT"


def test_concurrency_is_bounded_and_waiting_counts_against_the_budget():
    running, peak = 0, 0

    class Busy:
        model_id = "busy"

        async def recognize(self, content, content_type):
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            try:
                await asyncio.sleep(0.05)
            finally:
                running -= 1
            return "Lena Vogt"

    async def run():
        slots = asyncio.Semaphore(MAX_CONCURRENT_RECOGNITIONS)
        service = TransientCardRecognitionService(Busy(), slots)
        results = await asyncio.gather(
            *(service.recognize(stream(IMAGE), "image/jpeg") for _ in range(10))
        )
        assert {item["status"] for item in results} == {"succeeded"}
        full = asyncio.Semaphore(0)
        waiting = TransientCardRecognitionService(Unreachable(), full, budget_seconds=0.01)
        return await waiting.recognize(stream(IMAGE), "image/jpeg")

    assert asyncio.run(run())["error_code"] == "CARD_RECOGNITION_TIMEOUT"
    assert peak == MAX_CONCURRENT_RECOGNITIONS == 4


def test_stub_can_answer_from_a_file_keyed_by_photo_digest(tmp_path, caplog):
    path = tmp_path / "cards.json"
    digest = hashlib.sha256(IMAGE).hexdigest()
    path.write_text(json.dumps({digest.upper(): "Amir Demo"}), encoding="utf-8")
    recognizer = create_card_recognizer("stub", "test", str(path))
    assert recognize(recognizer)["original_text"] == "Amir Demo"
    other = IMAGE + b"2"
    assert recognize(recognizer, other)["error_code"] == "CARD_NO_TEXT"
    assert hashlib.sha256(other).hexdigest() in caplog.text
    path.write_text("[]", encoding="utf-8")
    with pytest.raises(ValueError):
        load_stub_texts(str(path))


def test_factory_allows_the_stub_only_in_development_and_test():
    for env in ("development", "test"):
        assert create_card_recognizer("stub", env).model_id == "stub-card"
    with pytest.raises(ValueError):
        create_card_recognizer("stub", "production")
    with pytest.raises(ValueError):
        create_card_recognizer("something-else", "development")


# ---- 接口 ----


@pytest.fixture
def api(monkeypatch):
    """真实应用和中间件；只替换登录和会话归属检查（它们需要数据库，另有数据库用例覆盖）。"""
    app = create_app(Settings(_env_file=None, app_env="test"))
    mine = uuid4()

    async def authorize(request, principal, conversation_id):
        if conversation_id != mine:
            raise NotFound("会话")

    monkeypatch.setattr(capture_router, "authorize_conversation", authorize)
    app.dependency_overrides[current_user] = lambda: Principal(uuid4())
    app.state.card_recognizer = StubCardRecognizer()
    client = TestClient(app)
    client.path = f"/api/v1/conversations/{mine}/transient-card-recognition"
    client.api = app
    return client


JPEG = {"Content-Type": "image/jpeg"}


def test_endpoint_returns_text_and_forbids_caching(api):
    response = api.post(api.path, content=IMAGE, headers=JPEG)
    assert response.status_code == 200
    assert response.json() == {"status": "succeeded", "original_text": STUB_CARD_TEXT}
    assert response.headers["cache-control"] == "no-store"


def test_endpoint_rejects_bad_requests_before_recognition(api):
    api.api.state.card_recognizer = Unreachable()
    oversize = IMAGE + b"x" * MAX_CARD_IMAGE_BYTES
    assert api.post(api.path, content=oversize, headers=JPEG).status_code == 413
    # 生成器请求体用分块传输，没有 Content-Length。
    chunked = (oversize[i : i + 65536] for i in range(0, len(oversize), 65536))
    assert api.post(api.path, content=chunked, headers=JPEG).status_code == 413
    assert api.post(api.path, content=b"bad", headers=JPEG).status_code == 422
    png = {"Content-Type": "image/png"}
    assert api.post(api.path, content=IMAGE, headers=png).status_code == 422
    other = f"/api/v1/conversations/{uuid4()}/transient-card-recognition"
    assert api.post(other, content=IMAGE, headers=JPEG).status_code == 404
    api.api.dependency_overrides.clear()
    assert api.post(api.path, content=IMAGE, headers=JPEG).status_code == 401


def test_the_card_limit_is_the_only_size_limit_on_the_real_app(api):
    """中间件都在：恰好 5 MB 收下，多一个字节回名片接口自己的错误码。

    手机队列把 413 当成“服务器永远不收”，所以应用里别的请求体上限不能拦住合格的照片。
    """
    exact = IMAGE + b"x" * (MAX_CARD_IMAGE_BYTES - len(IMAGE))
    accepted = api.post(api.path, content=exact, headers=JPEG)
    assert accepted.status_code == 200 and accepted.json()["status"] == "succeeded"
    refused = api.post(api.path, content=exact + b"x", headers=JPEG)
    assert refused.status_code == 413
    assert refused.json()["error"]["code"] == "CARD_IMAGE_TOO_LARGE"
    assert refused.json()["error"]["message"] == "名片照片不能超过 5 MB。"


@pytest.mark.parametrize("length", ["9" * 21, "9" * 5000])
def test_an_absurd_content_length_is_too_large_not_a_server_error(api, length):
    """Python 的 int() 拒绝几千位的数字；声明的长度由客户端写，不能让请求变成 500。"""
    api.api.state.card_recognizer = Unreachable()
    response = api.post(api.path, content=IMAGE, headers={**JPEG, "Content-Length": length})
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "CARD_IMAGE_TOO_LARGE"


def test_recognition_is_off_by_default():
    app = create_app(Settings(_env_file=None, app_env="test"))
    assert app.state.card_provider == app.state.card_recognizer.model_id == "disabled"


def test_photo_is_not_written_to_temp_files_or_logs(api, monkeypatch, caplog):
    """整条 HTTP 链路：成功、识别失败、提供方异常、照片不合格都不落盘，也不进日志。

    照片大于 1 MB：Starlette 的表单解析从这个大小开始写临时文件，用它证明没有走那条路。
    """
    for name in (
        "TemporaryFile",
        "NamedTemporaryFile",
        "SpooledTemporaryFile",
        "TemporaryDirectory",
        "mkstemp",
        "mkdtemp",
    ):
        monkeypatch.setattr(tempfile, name, lambda *a, **k: pytest.fail("temp file created"))

    class Broken:
        model_id = "broken"

        async def recognize(self, content, content_type):
            raise RuntimeError(f"provider echoed {content[:40]!r}")

    photo = IMAGE * (2 * 1024 * 1024 // len(IMAGE))
    client = TestClient(api.api, raise_server_exceptions=False)
    codes = []
    with caplog.at_level(logging.DEBUG):
        for recognizer in (
            StubCardRecognizer(),
            StubCardRecognizer(error_code="CARD_NO_TEXT"),
            Broken(),
        ):
            api.api.state.card_recognizer = recognizer
            codes.append(client.post(api.path, content=photo, headers=JPEG).status_code)
        codes.append(client.post(api.path, content=b"x" + photo, headers=JPEG).status_code)
    monkeypatch.undo()
    assert codes == [200, 200, 500, 422]
    assert "fictional-card-photo" not in caplog.text
    assert base64.b64encode(IMAGE).decode()[:16] not in caplog.text
    assert "Lena Vogt" not in caplog.text
