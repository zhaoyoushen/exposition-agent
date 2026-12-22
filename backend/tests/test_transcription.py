"""转写适配器契约：工厂选择、请求格式与安全失败；供应商用替身，不代表识别质量。"""

import asyncio
import subprocess
from threading import Event
from time import monotonic

import httpx
import pytest
from pydantic import ValidationError

from app.modules.capture.application.contracts import TranscriptionFailed
from app.modules.capture.infrastructure.local_whisper import LocalWhisperTranscriber
from app.modules.capture.infrastructure.transcriber import GroqSpeechTranscriber
from app.modules.capture.infrastructure.transcriber_factory import create_transcriber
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
