"""一次性转写 HTTP 边界：验证鉴权、无录音对象、失败语义和旧上传关闭。"""

import os
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.capture.application.contracts import TranscriptionFailed

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in"
)


@pytest.mark.parametrize("provider", ["local_whisper", "dashscope_fun_asr"])
def test_transient_transcription_never_writes_audio_storage(local_users, provider):  # noqa: F811
    settings, (alice, bob) = local_users
    settings = settings.model_copy(update={"stt_provider": provider})
    app = create_app(settings)

    class Inspector:
        async def inspect(self, content: bytes, kind: str) -> int:
            assert kind == "audio/webm" and content.startswith(b"\x1a\x45\xdf\xa3")
            return 1000

    class Transcriber:
        model_id = "transient-test"
        fail = False

        async def transcribe(self, content: bytes, kind: str) -> str:
            if self.fail:
                raise TranscriptionFailed("TRANSCRIPTION_UNAVAILABLE")
            return "John 要 500 个袋子"

    class Storage:
        async def put(self, *_args, **_kwargs):
            pytest.fail("one-shot transcription must not write audio storage")

        async def get(self, *_args, **_kwargs):
            pytest.fail("one-shot transcription must not read audio storage")

    transcriber = Transcriber()
    with TestClient(app) as client:
        app.state.audio_inspector = Inspector()
        app.state.transcriber = transcriber
        app.state.audio_storage = Storage()
        fair = client.post(
            "/api/v1/exhibitions", headers=alice["headers"], json={"name": "即用即弃录音"}
        ).json()
        conversation = client.get(
            f"/api/v1/exhibitions/{fair['id']}/conversation", headers=alice["headers"]
        ).json()
        path = f"/api/v1/conversations/{conversation['id']}/transient-transcription"
        audio = b"\x1a\x45\xdf\xa3test-only"
        kind = {"Content-Type": "audio/webm"}
        assert client.post(path, content=audio, headers=kind).status_code == 401
        assert (
            client.post(path, content=audio, headers={**bob["headers"], **kind}).status_code == 404
        )
        success = client.post(path, content=audio, headers={**alice["headers"], **kind})
        assert success.status_code == 200
        assert success.json() == {
            "status": "succeeded",
            "original_text": "John 要 500 个袋子",
        }
        transcriber.fail = True
        failed = client.post(path, content=audio, headers={**alice["headers"], **kind})
        assert failed.json() == {
            "status": "failed",
            "original_text": None,
            "error_code": "TRANSCRIPTION_UNAVAILABLE",
        }
        assert (
            client.post(path, content=b"bad", headers={**alice["headers"], **kind}).status_code
            == 422
        )
        assert (
            client.get(
                f"/api/v1/conversations/{conversation['id']}/audio", headers=alice["headers"]
            ).json()["items"]
            == []
        )
        legacy = client.put(
            f"/api/v1/conversations/{conversation['id']}/audio/{uuid4()}",
            content=audio,
            headers={**alice["headers"], **kind},
        )
        assert legacy.status_code == 410
