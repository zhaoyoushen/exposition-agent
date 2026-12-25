"""名片识别用例和本地替身（EA-09）：校验、失败语义、不落盘、不进日志。不联网、不用数据库。"""

import asyncio
import base64
import logging
import tempfile

import pytest

from app.modules.capture.application.card_recognition import (
    MAX_CARD_IMAGE_BYTES,
    MAX_CARD_TEXT_CHARS,
    TransientCardRecognitionService,
    validate_card_image,
)
from app.modules.capture.infrastructure.card_recognizer import (
    STUB_CARD_TEXT,
    StubCardRecognizer,
    create_card_recognizer,
)
from app.shared.domain.errors import InvalidInput

#: 只有文件头的假照片；用例不解码。
IMAGE = b"\xff\xd8\xff\xe0fictional-card-photo"


def recognize(recognizer, content=IMAGE, kind="image/jpeg", **options):
    service = TransientCardRecognitionService(recognizer, **options)
    return asyncio.run(service.recognize(content, kind))


@pytest.mark.parametrize(
    "content,kind",
    [
        (b"", "image/jpeg"),
        (b"not an image", "image/jpeg"),
        (b"\x89PNG\r\n\x1a\nxxxx", "image/jpeg"),
        (IMAGE, "image/heic"),
        (IMAGE, "text/html"),
        (IMAGE, ""),
        (IMAGE + b"x" * MAX_CARD_IMAGE_BYTES, "image/jpeg"),
    ],
    ids=["empty", "bad-header", "mismatch", "heic", "html", "no-type", "oversize"],
)
def test_invalid_photo_never_reaches_the_provider(content, kind):
    class Unreachable:
        model_id = "unreachable"

        async def recognize(self, content, content_type):
            pytest.fail("provider called")

    with pytest.raises(InvalidInput):
        recognize(Unreachable(), content, kind)


def test_size_limit_is_inclusive_and_type_is_normalized():
    exact = IMAGE + b"x" * (MAX_CARD_IMAGE_BYTES - len(IMAGE))
    assert validate_card_image(exact, "IMAGE/JPEG; q=1") == "image/jpeg"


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

    result = recognize(Slow(), timeout_seconds=0.01)
    assert result["error_code"] == "CARD_RECOGNITION_TIMEOUT"


def test_factory_allows_the_stub_only_in_development_and_test():
    for env in ("development", "test"):
        assert create_card_recognizer("stub", env).model_id == "stub-card"
    with pytest.raises(ValueError):
        create_card_recognizer("stub", "production")
    with pytest.raises(ValueError):
        create_card_recognizer("something-else", "development")


def test_photo_is_not_written_to_temp_files_or_logs(monkeypatch, caplog):
    """用例这一层的证明；整条 HTTP 链路和数据库行数的证明随接口一起加。"""
    for name in (
        "TemporaryFile",
        "NamedTemporaryFile",
        "SpooledTemporaryFile",
        "TemporaryDirectory",
        "mkstemp",
        "mkdtemp",
    ):
        monkeypatch.setattr(tempfile, name, lambda *a, **k: pytest.fail("temp file created"))
    monkeypatch.setattr("builtins.open", lambda *a, **k: pytest.fail("file opened"))
    with caplog.at_level(logging.DEBUG):
        assert recognize(StubCardRecognizer())["original_text"] == STUB_CARD_TEXT
        assert recognize(StubCardRecognizer(error_code="CARD_NO_TEXT"))["status"] == "failed"
    monkeypatch.undo()
    logged = caplog.text
    assert "fictional-card-photo" not in logged
    assert base64.b64encode(IMAGE).decode()[:16] not in logged
    assert "Lena Vogt" not in logged
