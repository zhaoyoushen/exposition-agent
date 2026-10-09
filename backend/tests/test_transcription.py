"""转写 HTTP 契约及真实 PostgreSQL 流程；供应商/对象存储用替身，不代表识别质量。"""

import asyncio
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from time import monotonic
from uuid import uuid4

import httpx
import psycopg
import pytest
from audio_samples import make_audio
from fastapi.testclient import TestClient
from pydantic import ValidationError
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.capture.application.contracts import TranscriptionFailed
from app.modules.capture.infrastructure.local_whisper import LocalWhisperTranscriber
from app.modules.capture.infrastructure.transcriber import GroqSpeechTranscriber
from app.modules.capture.infrastructure.transcriber_factory import create_transcriber
from app.modules.leads.application.contracts import (
    ExtractionFailed,
    ExtractionResult,
    LeadFieldsV1,
)
from app.shared.infrastructure.config import Settings


def test_transcriber_factory_selects_groq_and_keeps_text_key_separate():
    """工厂只向语音适配器传 Groq 密钥；DeepSeek 文字密钥不进入转写请求。"""
    settings = Settings(
        stt_provider="groq",
        groq_api_key="speech-only-key",
        deepseek_api_key="text-only-key",
        stt_model="whisper-large-v3-turbo",
    )

    def respond(request):
        assert request.headers["authorization"] == "Bearer speech-only-key"
        assert b"whisper-large-v3-turbo" in request.content
        assert b"text-only-key" not in request.content
        return httpx.Response(200, json={"text": "John 要棉布袋。"})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            transcriber = create_transcriber(settings, client)
            assert isinstance(transcriber, GroqSpeechTranscriber)
            assert await transcriber.transcribe(b"audio", "audio/webm") == "John 要棉布袋。"

    asyncio.run(run())


def test_unknown_stt_provider_is_rejected_before_startup():
    with pytest.raises(ValidationError):
        Settings(stt_provider="unsupported")


def test_local_whisper_factory_uses_model_path_without_groq_key(tmp_path):
    """本地供应商由工厂选择；模型不存在时返回可重试错误，不调用 Groq。"""
    settings = Settings(
        stt_provider="local_whisper",
        stt_local_model_path=str(tmp_path),
        stt_local_threads=2,
        stt_local_language="zh",
        groq_api_key="should-not-be-used",
    )

    async def run():
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(lambda _: pytest.fail("HTTP called"))
        ) as client:
            transcriber = create_transcriber(settings, client)
            assert isinstance(transcriber, LocalWhisperTranscriber)
            assert transcriber.model_id == "faster-whisper-small-cpu-int8-zh"
            with pytest.raises(TranscriptionFailed) as error:
                await transcriber.transcribe(b"audio", "audio/webm")
            assert error.value.code == "TRANSCRIPTION_NOT_CONFIGURED"

    asyncio.run(run())


def test_local_whisper_rejects_invalid_settings():
    with pytest.raises(ValidationError):
        Settings(stt_local_threads=0)
    with pytest.raises(ValidationError):
        Settings(stt_local_language="unsupported")


def test_local_whisper_timeout_ends_worker(monkeypatch):
    """CPU 推理超时必须真正结束子进程，不能只取消等待它的 coroutine。"""
    processes = []

    class SlowProcess:
        returncode = None

        def __init__(self, *_args, **_kwargs):
            self.killed = False
            processes.append(self)

        def communicate(self, input=None, timeout=None):
            if self.killed:
                return b"", b""
            raise subprocess.TimeoutExpired("worker", timeout)

        def poll(self):
            return None if not self.killed else -9

        def kill(self):
            self.killed = True

    monkeypatch.setattr(
        "app.modules.capture.infrastructure.local_whisper.subprocess.Popen", SlowProcess
    )
    transcriber = LocalWhisperTranscriber("unused")
    with pytest.raises(TranscriptionFailed) as error:
        transcriber._run(b"audio", Event(), monotonic() + 0.01)
    assert error.value.code == "TRANSCRIPTION_TIMEOUT"
    assert len(processes) == 1 and processes[0].killed


@pytest.mark.parametrize("kind", ["audio/webm", "audio/mp4", "audio/ogg"])
def test_groq_multipart_and_no_translation(kind):
    requests = []

    def respond(request):
        requests.append(request)
        assert request.url == "https://api.groq.com/openai/v1/audio/transcriptions"
        assert request.headers["authorization"] == "Bearer test-key"
        assert b'filename="recording.' in request.content
        assert kind.encode() in request.content
        return httpx.Response(200, json={"text": " John 要 cotton bags。 "})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            transcriber = GroqSpeechTranscriber(client, "test-key", "whisper-large-v3")
            assert await transcriber.transcribe(b"audio", kind) == "John 要 cotton bags。"

    asyncio.run(run())
    assert len(requests) == 1


@pytest.mark.parametrize(
    "status,body",
    [
        (503, {"secret": "private"}),
        (200, []),
        (200, {"text": " "}),
        (200, {"text": 5}),
        (200, {"text": "x" * 20001}),
    ],
)
def test_provider_failures_safe_without_retries(status, body):
    calls = []

    def respond(request):
        calls.append(request)
        return httpx.Response(status, json=body)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with pytest.raises(TranscriptionFailed) as error:
                await GroqSpeechTranscriber(client, "key", "model").transcribe(b"a", "audio/webm")
            assert "private" not in str(error.value)

    asyncio.run(run())
    assert len(calls) == 1


@pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in")
@pytest.mark.skip(reason="旧录音对象转写接口已关闭；由一次性转写集成测试替代")
def test_transcription_persistence_isolation_and_retries(local_users):  # noqa: F811
    settings, (alice, bob) = local_users
    app = create_app(settings)

    class Storage:
        objects = {}

        async def put(self, key, content, kind):
            self.objects[key] = content

        async def get(self, key):
            return self.objects[key]

    class Transcriber:
        model_id = "offline-test"
        calls = 0
        entered, release = Event(), Event()

        async def transcribe(self, content, kind):
            self.calls += 1
            self.entered.set()
            while not self.release.is_set():
                await asyncio.sleep(0.01)
            return "John 要棉布袋。"

    class Extractor:
        model_id, prompt_version = "offline-test", "lead-extraction-v1"
        fail = True

        async def extract(self, source):
            if self.fail:
                raise ExtractionFailed()
            return ExtractionResult(
                LeadFieldsV1.model_validate(
                    {
                        **dict.fromkeys(LeadFieldsV1.model_fields),
                        "contact_name": "John",
                    }
                ),
                self.model_id,
                {},
                1,
            )

    with TestClient(app) as client:
        app.state.audio_storage = Storage()
        transcriber = Transcriber()
        app.state.transcriber = transcriber
        app.state.extractor = Extractor()
        exhibition = client.post(
            "/api/v1/exhibitions", headers=alice["headers"], json={"name": "转写测试"}
        ).json()
        lead = client.post(
            f"/api/v1/exhibitions/{exhibition['id']}/leads",
            headers=alice["headers"],
            json={"client_lead_id": str(uuid4())},
        ).json()
        audio_id = str(uuid4())
        upload = client.put(
            f"/api/v1/conversations/{lead['conversation_id']}/audio/{audio_id}",
            headers={**alice["headers"], "Content-Type": "audio/webm"},
            content=make_audio(),
        )
        assert upload.status_code == 200
        path = f"/api/v1/audio-assets/{audio_id}/transcription"
        submit = f"/api/v1/audio-assets/{audio_id}/message"
        assert client.post(path).status_code == 401
        for method in (client.get, client.post):
            assert method(path, headers=bob["headers"]).status_code == 404
        assert client.post(submit, headers=bob["headers"], json={"content": "x"}).status_code == 404
        assert client.get(path, headers=alice["headers"]).json()["status"] == "not_started"
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(client.post, path, headers=alice["headers"])
            try:
                assert transcriber.entered.wait(10)
                duplicate = client.post(path, headers=alice["headers"])
                assert duplicate.json()["status"] == "running"
            finally:
                transcriber.release.set()
            assert first.result(timeout=15).json()["status"] == "succeeded"
        assert (
            client.post(path, headers=alice["headers"]).json()["original_text"] == "John 要棉布袋。"
        )
        assert transcriber.calls == 1
        saved = client.post(submit, headers=alice["headers"], json={"content": "John 要有机棉袋。"})
        assert saved.status_code == 200
        message = saved.json()
        assert message["recorded_at"] == upload.json()["created_at"]
        again = client.post(submit, headers=alice["headers"], json={"content": "John 要有机棉袋。"})
        assert again.json()["id"] == message["id"]
        assert (
            client.post(submit, headers=alice["headers"], json={"content": "不同文字"}).status_code
            == 409
        )
        process = f"/api/v1/messages/{message['id']}/process"
        assert (
            client.post(
                process, headers=alice["headers"], json={"attempt_id": str(uuid4())}
            ).json()["status"]
            == "failed"
        )
        app.state.extractor.fail = False
        assert (
            client.post(
                process, headers=alice["headers"], json={"attempt_id": str(uuid4())}
            ).json()["status"]
            == "succeeded"
        )
        assert transcriber.calls == 1
        runtime = settings.database_url.get_secret_value().replace(
            "postgresql+asyncpg://", "postgresql://"
        )
        with psycopg.connect(runtime) as db:
            db.execute("SELECT set_config('app.user_id',%s,true)", (bob["id"],))
            assert (
                db.execute(
                    "SELECT count(*) FROM app.audio_transcriptions WHERE audio_id=%s", (audio_id,)
                ).fetchone()[0]
                == 0
            )
        # 重建应用后读取原始转写和消息绑定，不依赖 Python 进程内缓存。
        with TestClient(create_app(settings)) as restored:
            cached = restored.get(path, headers=alice["headers"]).json()
            assert cached["message_id"] == message["id"]
            assert cached["original_text"] == "John 要棉布袋。"
        assert (
            client.delete(f"/api/v1/leads/{lead['id']}", headers=alice["headers"]).status_code
            == 204
        )
        assert client.get(path, headers=alice["headers"]).status_code == 404


@pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in")
@pytest.mark.skip(reason="旧录音对象转写接口已关闭；由一次性转写集成测试替代")
def test_expired_attempt_cannot_overwrite_public_transcript(local_users):  # noqa: F811
    settings, (alice, _) = local_users
    app = create_app(settings)

    class Storage:
        async def put(self, *args):
            pass

        async def get(self, *args):
            return content

    class Failing:
        model_id = "offline-failure"

        async def transcribe(self, *args):
            raise TranscriptionFailed("TRANSCRIPTION_TIMEOUT")

    class Delayed:
        model_id = "offline-old"
        entered, release = Event(), Event()

        async def transcribe(self, *args):
            self.entered.set()
            while not self.release.is_set():
                await asyncio.sleep(0.01)
            return "旧结果"

    class Latest:
        model_id = "offline-new"

        async def transcribe(self, *args):
            return "最新转写"

    content = make_audio()
    with TestClient(app) as client:
        app.state.audio_storage = Storage()
        app.state.transcriber = Failing()
        exhibition = client.post(
            "/api/v1/exhibitions", headers=alice["headers"], json={"name": "公共转写租约"}
        ).json()
        conversation = client.get(
            f"/api/v1/exhibitions/{exhibition['id']}/conversation", headers=alice["headers"]
        ).json()
        audio_id = str(uuid4())
        assert (
            client.put(
                f"/api/v1/conversations/{conversation['id']}/audio/{audio_id}",
                headers={**alice["headers"], "Content-Type": "audio/webm"},
                content=content,
            ).status_code
            == 200
        )
        path = f"/api/v1/audio-assets/{audio_id}/transcription"
        assert client.post(path, headers=alice["headers"]).json()["status"] == "failed"
        delayed = Delayed()
        app.state.transcriber = delayed
        with ThreadPoolExecutor(max_workers=1) as pool:
            old = pool.submit(client.post, path, headers=alice["headers"])
            try:
                assert delayed.entered.wait(10)
                admin = settings.migration_database_url.get_secret_value().replace(
                    "postgresql+psycopg://", "postgresql://"
                )
                with psycopg.connect(admin) as db:
                    db.execute(
                        "UPDATE app.audio_transcriptions SET started_at=now()-interval '3 minutes' "
                        "WHERE owner_id=%s AND audio_id=%s",
                        (alice["id"], audio_id),
                    )
                app.state.transcriber = Latest()
                assert (
                    client.post(path, headers=alice["headers"]).json()["original_text"]
                    == "最新转写"
                )
            finally:
                delayed.release.set()
            assert old.result(timeout=10).json()["original_text"] == "最新转写"
        # 已转写成功后，即使录音到期也能复用文字，不能再次调用供应商。
        with psycopg.connect(admin) as db:
            db.execute(
                "UPDATE app.audio_assets SET expires_at=now()-interval '1 second' "
                "WHERE owner_id=%s AND id=%s",
                (alice["id"], audio_id),
            )
        app.state.transcriber = Failing()
        assert client.post(path, headers=alice["headers"]).json()["status"] == "succeeded"
        saved = client.post(
            f"/api/v1/audio-assets/{audio_id}/message",
            headers=alice["headers"],
            json={"content": "人工核对后的转写"},
        )
        assert saved.status_code == 200
        assert saved.json()["resolution"] == "needs_selection"
