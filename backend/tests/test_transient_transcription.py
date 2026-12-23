"""一次性转写 HTTP 边界：验证鉴权、失败语义，以及服务端不保存录音（产品规则 R5）。

“不保存”用两种独立证据检查，而不是依赖某个存储替身没被调用：
1. 转写前后 app / storage 两个 schema 下每张表的行数完全不变（不写数据库、不写 Storage 对象）；
2. 应用发出的所有 HTTP 请求都不访问 Supabase Storage API。
旧的录音上传/清单接口已删除，应返回 404/405 而不是被重新接上。
"""

import os
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from local_stack import connect_local
from psycopg import sql
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.capture.application.contracts import TranscriptionFailed

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in"
)


def table_row_counts(admin_url: str) -> dict[str, int]:
    """用管理连接统计 app 与 storage schema 中每张表的行数（绕过 RLS，看到全部数据）。"""
    url = admin_url.replace("postgresql+psycopg://", "postgresql://", 1)
    with connect_local(url) as db:
        tables = db.execute(
            """SELECT table_schema, table_name FROM information_schema.tables
            WHERE table_schema IN ('app', 'storage') AND table_type = 'BASE TABLE'
            ORDER BY 1, 2"""
        ).fetchall()
        return {
            f"{schema}.{name}": db.execute(
                sql.SQL("SELECT count(*) FROM {}.{}").format(
                    sql.Identifier(schema), sql.Identifier(name)
                )
            ).fetchone()[0]
            for schema, name in tables
        }


@pytest.mark.parametrize("provider", ["local_whisper", "dashscope_fun_asr"])
def test_transient_transcription_never_stores_audio(
    local_users,  # noqa: F811
    provider,
    monkeypatch,
):
    settings, (alice, bob) = local_users
    admin_url = settings.migration_database_url.get_secret_value()
    assert admin_url, "MIGRATION_DATABASE_URL is required to verify nothing is stored"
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

    # 记录应用通过 httpx 发出的每个请求（认证校验也走这里），之后断言没有 Storage 调用。
    outbound: list[str] = []
    original_send = httpx.AsyncClient.send

    async def recording_send(self, request, *args, **kwargs):
        outbound.append(request.url.path)
        return await original_send(self, request, *args, **kwargs)

    monkeypatch.setattr(httpx.AsyncClient, "send", recording_send)

    transcriber = Transcriber()
    with TestClient(app) as client:
        app.state.audio_inspector = Inspector()
        app.state.transcriber = transcriber
        fair = client.post(
            "/api/v1/exhibitions",
            headers=alice["headers"],
            json={"name": "即用即弃录音", "id": str(uuid4())},
        ).json()
        conversation = client.get(
            f"/api/v1/exhibitions/{fair['id']}/conversation", headers=alice["headers"]
        ).json()
        path = f"/api/v1/conversations/{conversation['id']}/transient-transcription"
        audio = b"\x1a\x45\xdf\xa3test-only"
        kind = {"Content-Type": "audio/webm"}
        before = table_row_counts(admin_url)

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
        streamed = client.post(
            path + "?stream=true", content=audio, headers={**alice["headers"], **kind}
        )
        assert streamed.status_code == 200
        assert '"status": "succeeded"' in streamed.text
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

        assert table_row_counts(admin_url) == before
        assert outbound, "expected the auth check to go through the recorded client"
        assert not [p for p in outbound if p.startswith("/storage/")]
        assert not hasattr(app.state, "audio_storage")

        # 旧录音存储接口已删除：不应再有上传、清单、下载或删除路由。
        conversation_audio = f"/api/v1/conversations/{conversation['id']}/audio"
        legacy = [
            client.put(
                f"{conversation_audio}/{uuid4()}",
                content=audio,
                headers={**alice["headers"], **kind},
            ),
            client.get(conversation_audio, headers=alice["headers"]),
            client.get(f"/api/v1/audio-assets/{uuid4()}/content", headers=alice["headers"]),
            client.delete(f"/api/v1/audio-assets/{uuid4()}", headers=alice["headers"]),
        ]
        assert [response.status_code for response in legacy] == [404, 404, 404, 404]
