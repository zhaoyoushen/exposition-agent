"""真机测试启动方式（EA-DEVICE-01）：录音原样留底，结果固定且不联网，生产环境开不了。

不需要数据库：登录核对和会话归属用替身，格式检查、解码和响应都是正式代码。
"""

import asyncio
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
from datetime import UTC, date, datetime
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from audio_samples import make_audio
from fastapi.testclient import TestClient
from pydantic import ValidationError

BACKEND = Path(__file__).resolve().parents[1]
ROOT = BACKEND.parent
# 加在最后：backend/ 下有 alembic 目录，放前面会挡住同名的包。
sys.path.append(str(BACKEND))

from app.main import create_app  # noqa: E402
from app.modules.capture.application.contracts import MAX_AUDIO_BYTES  # noqa: E402
from app.modules.capture.presentation import router as capture_router  # noqa: E402
from app.modules.identity.application.ports import InvalidToken, Principal  # noqa: E402
from app.modules.leads.application.card_contracts import CardExtractionInput  # noqa: E402
from app.modules.leads.application.contracts import (  # noqa: E402
    VERSION_FAMILIES,
    ExtractionInput,
)
from app.modules.leads.application.email_guard import EmailFacts, violations  # noqa: E402
from app.modules.leads.application.summaries import SummaryInput  # noqa: E402
from app.shared.domain.errors import NotFound  # noqa: E402
from app.shared.infrastructure.config import Settings, UnsafeConfiguration  # noqa: E402
from device_test import fakes  # noqa: E402
from device_test.app import SAFE_PROVIDERS, create_device_test_app  # noqa: E402
from device_test.audio_dump import (  # noqa: E402
    AUDIO_DIR_VARIABLE,
    TRANSCRIPTION_ROUTE,
    audio_directory,
    write_audio,
)

USER = uuid4()
FILE_NAME = re.compile(r"\d{8}T\d{12}Z\.(webm|mp4)")


def settings(**values) -> Settings:
    return Settings(_env_file=None, **{"app_env": "test", **SAFE_PROVIDERS, **values})


class Verifier:
    async def verify(self, token: str) -> Principal:
        if token != str(USER):
            raise InvalidToken()
        return Principal(USER)


@pytest.fixture
def client(tmp_path, monkeypatch):
    owned = uuid4()

    async def authorize(request, principal, conversation_id: UUID) -> None:
        if conversation_id != owned:
            raise NotFound()

    monkeypatch.setattr(capture_router, "authorize_conversation", authorize)
    app = create_device_test_app(settings(), str(tmp_path))
    with TestClient(app, raise_server_exceptions=False) as test_client:
        app.state.verifier = Verifier()
        test_client.owned = owned
        yield test_client


def upload(client, content, kind="audio/webm", *, conversation=None, user=USER, stream=False):
    path = TRANSCRIPTION_ROUTE.format(conversation_id=conversation or client.owned)
    headers = {"Content-Type": kind, "Authorization": f"Bearer {user}"}
    return client.post(path, params={"stream": stream}, content=content, headers=headers)


def saved(directory: Path) -> list[Path]:
    return sorted(directory.iterdir())


# ---- 录音留底 ----


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize(
    ("kind", "mime"), [("webm", "audio/webm;codecs=opus"), ("mp4", "audio/mp4")]
)
def test_recording_is_kept_byte_for_byte_and_the_fixed_text_returned(
    client, tmp_path, kind, mime, stream
):
    content = make_audio(kind=kind)
    response = upload(client, content, mime, stream=stream)
    assert response.status_code == 200
    body = json.loads(response.text.removeprefix("data: ")) if stream else response.json()
    assert body == {"status": "succeeded", "original_text": fakes.fake_transcript(content)}
    (file,) = saved(tmp_path)
    assert file.read_bytes() == content
    assert FILE_NAME.fullmatch(file.name) and file.suffix == f".{kind}"


def test_the_text_tells_an_upload_repeated_from_a_second_recording(client, tmp_path):
    first, second = make_audio(seconds=1), make_audio(seconds=2)
    texts = [upload(client, content).json()["original_text"] for content in (first, first, second)]
    assert texts[0] == texts[1] != texts[2]
    # 编号就是文件 SHA-256 的前 6 位，QA 用 Get-FileHash 也能算出来。
    ids = [hashlib.sha256(file.read_bytes()).hexdigest()[:6] for file in saved(tmp_path)]
    assert all(f"录音编号 {number}。" in text for number, text in zip(ids, texts, strict=True))


def test_business_card_stub_is_on(client):
    assert client.app.state.card_provider == "stub"
    assert create_app(Settings(_env_file=None, app_env="test")).state.card_provider == "disabled"


def test_upload_sent_in_pieces_is_kept_whole(client, tmp_path):
    content = make_audio(seconds=2)
    pieces = (content[start : start + 700] for start in range(0, len(content), 700))
    assert upload(client, pieces).status_code == 200
    assert [file.read_bytes() for file in saved(tmp_path)] == [content]


@pytest.mark.parametrize(
    "content", [b"\x1a\x45\xdf\xa3 cannot be decoded", b"no webm header at all", b""]
)
def test_undecodable_recording_is_kept_although_the_server_rejects_it(client, tmp_path, content):
    assert upload(client, content).status_code == 422
    assert [file.read_bytes() for file in saved(tmp_path)] == [content]


def test_nothing_is_kept_without_login_or_for_someone_elses_conversation(client, tmp_path):
    audio = make_audio()
    assert upload(client, audio, user="not-logged-in").status_code == 401
    assert upload(client, audio, conversation=uuid4()).status_code == 404
    assert saved(tmp_path) == []


def test_other_formats_and_oversized_bodies_are_not_kept(client, tmp_path):
    assert upload(client, make_audio(kind="ogg"), "audio/ogg").status_code == 200
    assert upload(client, b"x" * (MAX_AUDIO_BYTES + 1)).status_code == 413
    assert saved(tmp_path) == []


def test_a_failed_write_fails_the_request(client, tmp_path, monkeypatch):
    def full_disk(*args):
        raise OSError("disk full")

    monkeypatch.setattr("device_test.audio_dump.write_audio", full_disk)
    response = upload(client, make_audio())
    assert response.status_code == 500 and response.json()["error"]["retryable"] is True


def test_fail_next_rejects_exactly_one_recording_and_still_keeps_it(client, tmp_path):
    flag = tmp_path / fakes.FAIL_NEXT
    flag.touch()
    content = make_audio()
    failed = upload(client, content)
    # 手机据此停在“转写失败”：422，且不是“没认出文字”的 TRANSCRIPTION_INVALID_TEXT。
    assert failed.status_code == 422 and failed.json()["error"]["code"] == "INVALID_INPUT"
    assert not flag.exists()
    assert [file.read_bytes() for file in saved(tmp_path)] == [content]
    assert upload(client, content).json()["status"] == "succeeded"


def test_same_moment_never_overwrites(tmp_path, monkeypatch):
    class Frozen(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2027, 1, 2, 9, 0, tzinfo=UTC)

    monkeypatch.setattr("device_test.audio_dump.datetime", Frozen)
    first, second = (write_audio(tmp_path, text, ".webm") for text in (b"one", b"two"))
    assert (first.read_bytes(), second.read_bytes()) == (b"one", b"two")


def test_the_copied_route_is_the_real_one():
    assert TRANSCRIPTION_ROUTE in create_app(settings()).openapi()["paths"]


@pytest.mark.parametrize("value", ["", "  ", "relative/dir", str(ROOT), str(BACKEND / "tests")])
def test_directory_must_be_set_absolute_and_outside_the_repository(value):
    with pytest.raises(RuntimeError, match=AUDIO_DIR_VARIABLE):
        audio_directory(value)


def test_directory_must_exist(tmp_path):
    with pytest.raises(RuntimeError, match="existing directory"):
        audio_directory(str(tmp_path / "missing"))


# ---- AI 替身：固定内容，走正式校验，不联网 ----


def source(baseline: dict | None = None) -> ExtractionInput:
    return ExtractionInput(
        content=fakes.FAKE_TRANSCRIPT,
        recorded_at=datetime(2027, 1, 2, 9, 0, tzinfo=UTC),
        timezone="Europe/Paris",
        exhibition_name="虚构展会",
        company_background="",
        product_glossary="",
        baseline=baseline,
    )


@pytest.mark.parametrize("prompt_version", sorted(VERSION_FAMILIES))
def test_ai_results_are_fixed_valid_and_offline(tmp_path, monkeypatch, prompt_version):
    app = create_device_test_app(settings(prompt_version=prompt_version), str(tmp_path))
    attempts = []

    def refuse(*args, **kwargs):
        attempts.append(args)
        raise OSError("network is not allowed in this test")

    async def run():
        # 事件循环建好以后再拦：Windows 的事件循环自己要用一对本机 socket。
        loop = asyncio.get_running_loop()
        for target, name in (
            (socket, "create_connection"),
            (socket, "getaddrinfo"),
            (loop, "create_connection"),
            (loop, "getaddrinfo"),
            (loop, "sock_connect"),
        ):
            monkeypatch.setattr(target, name, refuse)
        state = app.state
        return (
            await state.extractor.extract(source()),
            await state.extractor.extract(source(baseline=fakes.NEW_LEAD)),
            await state.extractor.extract_card(
                CardExtractionInput.build(fakes.STUB_CARD_TEXT, "", fakes.NEW_LEAD)
            ),
            await state.summarizer.summarize(SummaryInput(None, ({"content": "虚构"},))),
            await state.email_writer.write(EmailFacts(follow_up_date=date(2027, 1, 5)), ""),
        )

    new, update, card, summary, email = asyncio.run(run())
    assert attempts == []
    assert new.fields.model_dump(mode="json") == fakes.NEW_LEAD and new.calls == 1
    assert update.changed_fields == ("next_action",) and update.calls == 1
    assert card.card.contact_name == "Lena Vogt" and card.calls == 1
    assert card.card.emails and card.card.phones and card.dropped_contacts == 0
    assert summary.content == fakes.SUMMARY["content"]
    assert violations(email.copy.subject, email.copy.paragraphs, EmailFacts()) == []
    assert {new.model_id, card.model_id, summary.model_id, email.model_id} == {fakes.FAKE_MODEL_ID}


def run_entry(tmp_path, **variables) -> subprocess.CompletedProcess:
    """像 uvicorn 那样在新进程里取 ``device_test.app:app``；环境里放假的密钥。"""
    code = (
        "from device_test import app as entry\n"
        "s = entry.app.state.settings\n"
        "keys = (s.groq_api_key, s.dashscope_api_key, s.openrouter_api_key, s.deepseek_api_key,\n"
        "        s.provider_http_proxy)\n"
        "assert not any(key.get_secret_value() for key in keys)\n"
        "assert (s.stt_provider, s.ai_provider) == ('local_whisper', 'ollama')\n"
        "print('started')\n"
    )
    environment = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join((str(BACKEND / "src"), str(BACKEND))),
        "PYTHONIOENCODING": "utf-8",
        "APP_ENV": "development",
        AUDIO_DIR_VARIABLE: str(tmp_path),
        "STT_PROVIDER": "dashscope_fun_asr",
        "AI_PROVIDER": "deepseek",
        "EXTRACTION_MODEL": "paid-model",
        "GROQ_API_KEY": "fictional",
        "DASHSCOPE_API_KEY": "fictional",
        "OPENROUTER_API_KEY": "fictional",
        "DEEPSEEK_API_KEY": "fictional",
        "PROVIDER_HTTP_PROXY": "http://127.0.0.1:9",
        **variables,
    }
    return subprocess.run(
        [sys.executable, "-c", code],
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        encoding="utf-8",
        timeout=120,
    )


def test_entry_ignores_configured_paid_providers_and_keys(tmp_path):
    result = run_entry(tmp_path)
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "started"


# ---- 生产环境开不了 ----


def test_entry_refuses_production(tmp_path):
    result = run_entry(tmp_path, APP_ENV="production")
    assert result.returncode != 0 and "Device-test mode stores recordings" in result.stderr
    with pytest.raises(UnsafeConfiguration):
        create_device_test_app(settings(app_env="production"), str(tmp_path))


@pytest.mark.parametrize("values", [{"stt_provider": "fake"}, {"ai_provider": "fake"}])
def test_the_normal_app_has_no_fake_provider_setting(values):
    with pytest.raises(ValidationError):
        settings(**values)


def test_the_directory_variable_does_nothing_in_the_normal_app(tmp_path, monkeypatch):
    monkeypatch.setenv(AUDIO_DIR_VARIABLE, str(tmp_path))
    app = create_app(settings(app_env="production", card_recognizer="disabled"))
    assert all("device_test" not in layer.cls.__module__ for layer in app.user_middleware)
    assert not hasattr(app.state, "transcriber")
    assert not isinstance(app.state.extractor, fakes.FakeModelAdapter)


def test_the_image_and_the_production_files_do_not_contain_the_mode():
    """镜像只收白名单里的文件；产品代码和生产 Compose 也不提这个启动方式。"""
    allowed = [
        line.removeprefix("!")
        for line in (BACKEND / ".dockerignore").read_text(encoding="utf-8").splitlines()
        if line.startswith("!")
    ]
    assert (BACKEND / ".dockerignore").read_text(encoding="utf-8").startswith("**\n")
    assert all(
        entry.startswith(("src/", "alembic", "requirements.lock", "Dockerfile"))
        for entry in allowed
    )
    product = [
        *(BACKEND / "src").rglob("*.py"),
        BACKEND / "Dockerfile",
        ROOT / "deploy/compose.yaml",
        ROOT / "compose.yaml",
    ]
    mentions = re.compile("device[_-]test", re.IGNORECASE)
    assert [p for p in product if mentions.search(p.read_text(encoding="utf-8"))] == []
