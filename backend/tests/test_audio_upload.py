"""M4 真实编码样本、上传隔离、存储删除与清理回归；不替代手机麦克风验收。"""

import asyncio
import os
from concurrent.futures import ThreadPoolExecutor
from uuid import UUID, uuid4

import httpx
import psycopg
import pytest
from audio_samples import make_audio
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.capture.application.contracts import (
    MAX_AUDIO_BYTES,
    StorageUnavailable,
    object_key,
)
from app.modules.capture.application.service import validate_audio
from app.modules.capture.infrastructure.cleanup import cleanup_audio
from app.modules.capture.infrastructure.storage import BUCKET, SupabaseAudioStorage
from app.shared.domain.errors import InvalidInput

CONTENT = make_audio()


@pytest.mark.parametrize(
    "data,kind",
    [
        (b"", "audio/webm"),
        (b"hello", "audio/webm"),
        (CONTENT, "audio/mp4"),
        (CONTENT, "text/html"),
        (CONTENT + b"x" * MAX_AUDIO_BYTES, "audio/webm"),
    ],
    ids=["empty", "bad-header", "mime-mismatch", "unsupported", "oversize"],
)
def test_invalid_container_and_size(data, kind):
    with pytest.raises(InvalidInput):
        validate_audio(data, kind)


def test_container_checks_are_not_full_decoding():
    assert validate_audio(CONTENT, "audio/webm;codecs=opus") == "audio/webm"
    assert validate_audio(b"\x00\x00\x00\x14ftypM4A ", "audio/mp4") == "audio/mp4"
    assert validate_audio(b"OggSheader", "audio/ogg") == "audio/ogg"


def test_storage_transport_errors_are_safe_and_not_automatically_retried():
    calls = []

    def respond(request):
        calls.append(request)
        return httpx.Response(503, text="private provider failure")

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            storage = SupabaseAudioStorage(client, "https://storage.example.test", "test-key")
            with pytest.raises(StorageUnavailable) as error:
                await storage.put("test/immutable", CONTENT, "audio/webm")
            assert "private" not in str(error.value)
            assert len(calls) == 1

    asyncio.run(run())


@pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in")
@pytest.mark.skip(reason="旧持久化录音上传接口已关闭；由一次性转写集成测试替代")
def test_real_audio_storage_ownership_retries_and_recovery(local_users):  # noqa: F811
    settings, (alice, bob) = local_users
    app = create_app(settings)
    owner_ids = [UUID(alice["id"]), UUID(bob["id"])]
    admin_url = settings.migration_database_url.get_secret_value().replace(
        "postgresql+psycopg://", "postgresql://"
    )
    runtime_url = settings.database_url.get_secret_value().replace(
        "postgresql+asyncpg://", "postgresql://"
    )
    try:
        with TestClient(app) as client:
            exhibition = client.post(
                "/api/v1/exhibitions", headers=alice["headers"], json={"name": "音频隔离测试"}
            ).json()
            lead = client.post(
                f"/api/v1/exhibitions/{exhibition['id']}/leads",
                headers=alice["headers"],
                json={"client_lead_id": str(uuid4())},
            ).json()
            conversation = lead["conversation_id"]
            audio_id = str(uuid4())
            path = f"/api/v1/conversations/{conversation}/audio/{audio_id}"
            headers = {**alice["headers"], "Content-Type": "audio/webm;codecs=opus"}
            assert client.put(path, content=CONTENT).status_code == 401
            assert (
                client.put(
                    path, headers={**bob["headers"], "Content-Type": "audio/webm"}, content=CONTENT
                ).status_code
                == 404
            )
            assert client.put(path, headers=headers, content=b"bad").status_code == 422
            assert (
                client.put(path, headers=headers, content=b"x" * (MAX_AUDIO_BYTES + 1)).status_code
                == 413
            )
            storage = app.state.audio_storage

            class Offline:
                async def put(self, *args):
                    raise StorageUnavailable()

            app.state.audio_storage = Offline()
            assert client.put(path, headers=headers, content=CONTENT).status_code == 503
            pending = client.get(
                f"/api/v1/conversations/{conversation}/audio", headers=alice["headers"]
            ).json()["items"]
            assert len(pending) == 1 and pending[0]["status"] == "pending"
            assert (
                client.get(
                    f"/api/v1/audio-assets/{audio_id}/content", headers=alice["headers"]
                ).status_code
                == 409
            )
            app.state.audio_storage = storage
            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(
                    pool.map(lambda _: client.put(path, headers=headers, content=CONTENT), range(2))
                )
            assert [response.status_code for response in results] == [200, 200]
            assert all(response.json()["status"] == "uploaded" for response in results)
            assert client.put(path, headers=headers, content=make_audio(2)).status_code == 409
            assert (
                len(
                    client.get(
                        f"/api/v1/conversations/{conversation}/audio", headers=alice["headers"]
                    ).json()["items"]
                )
                == 1
            )
            assert (
                client.get(
                    f"/api/v1/conversations/{conversation}/audio", headers=bob["headers"]
                ).status_code
                == 404
            )
            download = f"/api/v1/audio-assets/{audio_id}/content"
            assert client.get(download, headers=bob["headers"]).status_code == 404
            response = client.get(download, headers=alice["headers"])
            assert response.content == CONTENT and response.headers["cache-control"] == "no-store"
            # 真实数据库运行角色验证 RLS：其他用户即使省略 owner 过滤也看不见。
            with psycopg.connect(runtime_url) as db:
                db.execute("SELECT set_config('app.user_id',%s,true)", (bob["id"],))
                assert (
                    db.execute(
                        "SELECT count(*) FROM app.audio_assets WHERE id=%s", (audio_id,)
                    ).fetchone()[0]
                    == 0
                )
            # 对象不能用公开地址或普通用户 token 绕过 API 读取。
            with psycopg.connect(admin_url, row_factory=psycopg.rows.dict_row) as db:
                asset = db.execute(
                    "SELECT * FROM app.audio_assets WHERE owner_id=%s AND id=%s",
                    (alice["id"], audio_id),
                ).fetchone()
            key = object_key(asset)
            origin = settings.supabase_url + f"/storage/v1/object/{BUCKET}/{key}"
            assert not httpx.get(
                origin,
                headers={
                    **bob["headers"],
                    "apikey": settings.supabase_publishable_key.get_secret_value(),
                },
            ).is_success
            assert not httpx.get(
                settings.supabase_url + f"/storage/v1/object/public/{BUCKET}/{key}"
            ).is_success
        # 应用实例重建后仍能取得同一文件。
        with TestClient(create_app(settings)) as restored:
            assert restored.get(download, headers=alice["headers"]).content == CONTENT
            delete_path = f"/api/v1/audio-assets/{audio_id}"
            assert restored.delete(delete_path, headers=bob["headers"]).status_code == 404
            real_storage = restored.app.state.audio_storage

            class DeleteOffline:
                async def delete(self, *args):
                    raise StorageUnavailable()

            restored.app.state.audio_storage = DeleteOffline()
            deleting = restored.delete(delete_path, headers=alice["headers"])
            assert deleting.status_code == 200 and deleting.json()["status"] == "deleting"
            assert restored.get(download, headers=alice["headers"]).status_code == 404
            restored.app.state.audio_storage = real_storage
            assert (
                restored.delete(delete_path, headers=alice["headers"]).json()["status"] == "deleted"
            )
            assert (
                restored.delete(delete_path, headers=alice["headers"]).json()["status"] == "deleted"
            )
            assert restored.put(path, headers=headers, content=CONTENT).status_code == 409
            assert (
                restored.get(
                    f"/api/v1/conversations/{conversation}/audio", headers=alice["headers"]
                ).json()["items"]
                == []
            )

            async def cleanup(*, dry_run=False, late_put=False, offline=False):
                engine = create_async_engine(
                    settings.migration_database_url.get_secret_value().replace(
                        "postgresql+psycopg://", "postgresql+asyncpg://"
                    )
                )
                try:
                    async with httpx.AsyncClient() as transport:
                        target = SupabaseAudioStorage(
                            transport,
                            settings.supabase_url,
                            settings.supabase_storage_key.get_secret_value(),
                        )
                        if late_put:
                            await target.put(key, CONTENT, "audio/webm")
                        result = await cleanup_audio(
                            async_sessionmaker(engine),
                            DeleteOffline() if offline else target,
                            owner_id=UUID(alice["id"]),
                            dry_run=dry_run,
                        )
                        if result["deleted"]:
                            with pytest.raises(StorageUnavailable):
                                await target.get(key)
                        return result
                finally:
                    await engine.dispose()

            # 模拟删除后晚到的存储写入，清单不复活，下一次核对删除残留对象。
            with psycopg.connect(admin_url) as db:
                db.execute(
                    "UPDATE app.audio_assets SET cleanup_after=now() WHERE owner_id=%s",
                    (alice["id"],),
                )
            assert asyncio.run(cleanup(dry_run=True, late_put=True))["selected"] == 1
            assert restored.get(download, headers=alice["headers"]).status_code == 404
            assert asyncio.run(cleanup(offline=True))["failed"] == 1
            assert asyncio.run(cleanup())["selected"] == 0  # 失败后的五分钟退避。
            with psycopg.connect(admin_url) as db:
                db.execute(
                    "UPDATE app.audio_assets SET cleanup_after=now() WHERE owner_id=%s",
                    (alice["id"],),
                )
            assert asyncio.run(cleanup())["deleted"] == 1

            expired_id = str(uuid4())
            expired_path = f"/api/v1/conversations/{conversation}/audio/{expired_id}"
            uploaded = restored.put(expired_path, headers=headers, content=CONTENT)
            assert uploaded.status_code == 200 and uploaded.json()["duration_ms"] > 0
            with psycopg.connect(admin_url) as db:
                db.execute(
                    "UPDATE app.audio_assets SET expires_at=now()-interval '1 second' "
                    "WHERE owner_id=%s AND id=%s",
                    (alice["id"], expired_id),
                )
            assert (
                restored.get(
                    f"/api/v1/audio-assets/{expired_id}/content", headers=alice["headers"]
                ).status_code
                == 404
            )
            assert restored.put(expired_path, headers=headers, content=CONTENT).status_code == 409
            assert asyncio.run(cleanup())["deleted"] == 1

            orphan_id = str(uuid4())
            assert (
                restored.put(
                    f"/api/v1/conversations/{conversation}/audio/{orphan_id}",
                    headers=headers,
                    content=CONTENT,
                ).status_code
                == 200
            )
            assert (
                restored.delete(f"/api/v1/leads/{lead['id']}", headers=alice["headers"]).status_code
                == 204
            )
            assert restored.get(download, headers=alice["headers"]).status_code == 404
            assert restored.put(path, headers=headers, content=CONTENT).status_code == 404
            assert asyncio.run(cleanup())["deleted"] == 1
    finally:
        # 只清理本 fixture 临时账号的对象和清单，随后原 fixture 删除临时账号。
        with psycopg.connect(admin_url, row_factory=psycopg.rows.dict_row) as db:
            assets = db.execute(
                "SELECT * FROM app.audio_assets WHERE owner_id=ANY(%s)", (owner_ids,)
            ).fetchall()
            key = settings.supabase_storage_key.get_secret_value()
            if assets:
                removed = httpx.request(
                    "DELETE",
                    settings.supabase_url + f"/storage/v1/object/{BUCKET}",
                    headers={"apikey": key, "Authorization": "Bearer " + key},
                    json={"prefixes": [object_key(asset) for asset in assets]},
                )
                assert removed.is_success
            db.execute("DELETE FROM app.audio_assets WHERE owner_id=ANY(%s)", (owner_ids,))
