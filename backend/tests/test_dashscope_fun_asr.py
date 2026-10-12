"""百炼一次性转写适配器：校验请求字节、密钥隔离和安全失败。"""

import asyncio
import base64
import json

import httpx
import pytest

from app.modules.capture.application.contracts import TranscriptionFailed
from app.modules.capture.infrastructure.dashscope_fun_asr import DashScopeFunASRTranscriber
from app.modules.capture.infrastructure.transcriber_factory import create_transcriber
from app.shared.infrastructure.config import Settings


@pytest.mark.parametrize(
    "kind,fmt", [("audio/webm", "webm"), ("audio/mp4", "mp4"), ("audio/ogg", "ogg")]
)
def test_fun_asr_sends_one_base64_request_without_other_keys(kind, fmt):
    requests = []
    content = b"\x00\x01\xffaudio"
    settings = Settings(
        stt_provider="dashscope_fun_asr",
        dashscope_api_key="speech-only-key",
        groq_api_key="groq-secret",
        deepseek_api_key="text-secret",
    )

    def respond(request):
        requests.append(request)
        assert str(request.url) == (
            "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
        )
        assert request.headers["authorization"] == "Bearer speech-only-key"
        assert request.headers["x-dashscope-sse"] == "disable"
        assert request.headers["content-type"] == "application/json"
        assert b"groq-secret" not in request.content
        assert b"text-secret" not in request.content
        body = json.loads(request.content)
        assert body["model"] == "fun-asr-realtime"
        assert body["parameters"] == {"format": fmt}
        assert body["resources"] == []
        assert body["input"]["messages"] == [
            {
                "role": "user",
                "content": [{"audio": f"data:{kind};base64,{base64.b64encode(content).decode()}"}],
            }
        ]
        return httpx.Response(200, json={"output": {"text": " John 要 cotton bags。 "}})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            transcriber = create_transcriber(settings, client)
            assert isinstance(transcriber, DashScopeFunASRTranscriber)
            assert await transcriber.transcribe(content, kind) == "John 要 cotton bags。"

    asyncio.run(run())
    assert len(requests) == 1


@pytest.mark.parametrize(
    "status,body,expected",
    [
        (401, {"message": "private"}, "TRANSCRIPTION_UNAVAILABLE"),
        (200, {"code": "InvalidApiKey", "message": "private"}, "TRANSCRIPTION_UNAVAILABLE"),
        (200, {"output": {"text": " "}}, "TRANSCRIPTION_INVALID_TEXT"),
        (200, {"output": {"text": 7}}, "TRANSCRIPTION_INVALID_TEXT"),
        (200, [], "TRANSCRIPTION_UNAVAILABLE"),
    ],
)
def test_fun_asr_fails_without_leaking_supplier_response_or_retrying(status, body, expected):
    calls = []

    def respond(request):
        calls.append(request)
        return httpx.Response(status, json=body)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with pytest.raises(TranscriptionFailed) as error:
                await DashScopeFunASRTranscriber(client, "test-key").transcribe(
                    b"audio", "audio/webm"
                )
            assert error.value.code == expected
            assert "private" not in str(error.value)

    asyncio.run(run())
    assert len(calls) == 1


def test_fun_asr_missing_key_does_not_call_supplier():
    async def run():
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(lambda _: pytest.fail("HTTP called"))
        ) as client:
            with pytest.raises(TranscriptionFailed) as error:
                await DashScopeFunASRTranscriber(client, "").transcribe(b"audio", "audio/webm")
            assert error.value.code == "TRANSCRIPTION_NOT_CONFIGURED"

    asyncio.run(run())


def test_fun_asr_timeout_is_safe_and_does_not_retry():
    calls = []

    def timeout(request):
        calls.append(request)
        raise httpx.ReadTimeout("private supplier detail", request=request)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(timeout)) as client:
            with pytest.raises(TranscriptionFailed) as error:
                await DashScopeFunASRTranscriber(client, "test-key").transcribe(
                    b"audio", "audio/webm"
                )
            assert error.value.code == "TRANSCRIPTION_TIMEOUT"
            assert "private" not in str(error.value)

    asyncio.run(run())
    assert len(calls) == 1
