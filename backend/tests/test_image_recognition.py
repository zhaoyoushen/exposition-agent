"""图片输入边界与供应商契约；样例为虚构内容，不消耗真实模型额度。"""

import asyncio
import json
import os
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.capture.application.image_recognition import MAX_IMAGE_BYTES, validate_image
from app.modules.capture.infrastructure.dashscope_ocr import DashScopeOCR, ImageRecognitionFailed
from app.modules.capture.presentation.router import audio_service
from app.shared.domain.errors import InvalidInput, NotFound
from app.shared.infrastructure.config import Settings


def test_image_validation_rejects_mismatched_type_and_large_payload():
    assert validate_image(b"\xff\xd8\xffexample", "image/jpeg") == "image/jpeg"
    with pytest.raises(InvalidInput):
        validate_image(b"\xff\xd8\xffexample", "image/png")
    with pytest.raises(InvalidInput):
        validate_image(b"x" * (MAX_IMAGE_BYTES + 1), "image/jpeg")


def test_ocr_sends_image_once_and_returns_text_only():
    requests = []

    def respond(request):
        requests.append(request)
        body = json.loads(request.content)
        assert request.headers["authorization"] == "Bearer test-key"
        assert body["model"] == "qwen-vl-ocr"
        assert body["input"]["messages"][0]["content"][0]["image"].startswith(
            "data:image/png;base64,"
        )
        assert body["parameters"]["ocr_options"]["task"] == "text_recognition"
        return httpx.Response(
            200,
            json={
                "output": {"choices": [{"message": {"content": [{"text": "张三\n需求：500件"}]}}]}
            },
        )

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            result = await DashScopeOCR(client, "test-key").recognize(
                b"\x89PNG\r\n\x1a\n", "image/png"
            )
            assert result == "张三\n需求：500件"

    asyncio.run(run())
    assert len(requests) == 1


def test_ocr_provider_failure_does_not_leak_response_or_retry():
    calls = 0

    def respond(_request):
        nonlocal calls
        calls += 1
        return httpx.Response(503, json={"secret": "private-image-data"})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with pytest.raises(ImageRecognitionFailed) as error:
                await DashScopeOCR(client, "test-key").recognize(b"image", "image/jpeg")
            assert "private-image-data" not in str(error.value)

    asyncio.run(run())
    assert calls == 1


def test_localization_keeps_names_company_and_email_and_translates_locations():
    original = (
        "Company: ACME Trading Co.\nName: Alex Chen\nEmail: alex@example.com\n"
        "Country: France\nCity: Paris"
    )

    def respond(request):
        body = json.loads(request.content)
        assert body["model"] == "qwen-flash"
        assert body["parameters"]["response_format"] == {"type": "json_object"}
        masked = body["input"]["messages"][1]["content"]
        assert "ACME Trading Co." not in masked and "Alex Chen" not in masked
        translated = (
            masked.replace("Company:", "公司：")
            .replace("Name:", "姓名：")
            .replace("Email:", "邮箱：")
            .replace("Country: France", "国家：法国")
            .replace("City: Paris", "城市：巴黎")
        )
        return httpx.Response(
            200,
            json={
                "output": {
                    "choices": [
                        {
                            "finish_reason": "stop",
                            "message": {
                                "content": json.dumps(
                                    {"translated_text": translated}, ensure_ascii=False
                                )
                            },
                        }
                    ]
                }
            },
        )

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            result = await DashScopeOCR(client, "test-key").localize(original)
            assert "国家：法国" in result and "城市：巴黎" in result
            assert "ACME Trading Co." in result and "Alex Chen" in result
            assert "alex@example.com" in result

    asyncio.run(run())


def test_chinese_card_skips_unnecessary_translation_call():
    original = (
        "公司：ACME Trading Co.\n姓名：Alex Chen\n邮箱：alex@example.com\n国家：法国\n城市：巴黎"
    )
    calls = 0

    def respond(_request):
        nonlocal calls
        calls += 1
        return httpx.Response(500)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            assert await DashScopeOCR(client, "test-key").localize(original) == original

    asyncio.run(run())
    assert calls == 0


def test_japanese_kanji_labels_still_get_translated():
    original = "会社名：Sakura Tech 株式会社\n氏名：Yuki Tanaka\n国：日本\n都市：大阪"
    calls = 0

    def respond(request):
        nonlocal calls
        calls += 1
        masked = json.loads(request.content)["input"]["messages"][1]["content"]
        translated = (
            masked.replace("会社名", "公司")
            .replace("氏名", "姓名")
            .replace("国：", "国家：")
            .replace("都市", "城市")
        )
        return httpx.Response(
            200,
            json={
                "output": {
                    "choices": [
                        {
                            "finish_reason": "stop",
                            "message": {
                                "content": json.dumps(
                                    {"translated_text": translated}, ensure_ascii=False
                                )
                            },
                        }
                    ]
                }
            },
        )

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            localized = await DashScopeOCR(client, "test-key").localize(original)
            assert "公司：Sakura Tech 株式会社" in localized
            assert "姓名：Yuki Tanaka" in localized
            assert "国家：日本" in localized and "城市：大阪" in localized

    asyncio.run(run())
    assert calls == 1


def test_localization_rejects_changed_protected_values():
    original = (
        "Company: ACME Trading Co.\nName: Alex Chen\nEmail: alex@example.com\nCountry: France"
    )

    def respond(_request):
        return httpx.Response(
            200,
            json={
                "output": {
                    "choices": [
                        {
                            "finish_reason": "stop",
                            "message": {
                                "content": json.dumps(
                                    {
                                        "translated_text": (
                                            "公司：艾克米贸易\n姓名：陈亚历克斯\n"
                                            "邮箱：wrong@example.com\n国家：法国"
                                        )
                                    },
                                    ensure_ascii=False,
                                )
                            },
                        }
                    ]
                }
            },
        )

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with pytest.raises(ImageRecognitionFailed) as error:
                await DashScopeOCR(client, "test-key").localize(original)
            assert error.value.code == "IMAGE_LOCALIZATION_INVALID_TEXT"

    asyncio.run(run())


def test_image_endpoint_checks_conversation_before_provider_call():
    """无权会话即使提交合法图片，也不能消耗供应商调用或泄露识别结果。"""
    app = create_app(Settings(_env_file=None, stt_provider="groq"))

    class Denied:
        async def authorize(self, _conversation_id):
            raise NotFound()

    class Recognizer:
        calls = 0

        async def recognize(self, *_args):
            self.calls += 1
            return "private text"

    app.dependency_overrides[audio_service] = lambda: Denied()
    recognizer = Recognizer()
    with TestClient(app) as client:
        app.state.image_recognizer = recognizer
        response = client.post(
            "/api/v1/conversations/00000000-0000-0000-0000-000000000001/image-recognition",
            content=b"\x89PNG\r\n\x1a\n",
            headers={"Content-Type": "image/png"},
        )
    assert response.status_code == 404
    assert recognizer.calls == 0


@pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local integration opt-in")
def test_image_endpoint_real_ownership_and_no_auto_save(local_users):  # noqa: F811
    settings, (alice, bob) = local_users
    app = create_app(settings)

    class Recognizer:
        calls = 0
        localization_fails = False

        async def recognize(self, _content, _kind):
            self.calls += 1
            return "ACME Trading Co."

        async def localize(self, _original):
            if self.localization_fails:
                raise ImageRecognitionFailed("IMAGE_LOCALIZATION_UNAVAILABLE")
            return "公司：ACME Trading Co."

    recognizer = Recognizer()
    with TestClient(app) as client:
        app.state.image_recognizer = recognizer
        fair = client.post(
            "/api/v1/exhibitions", headers=alice["headers"], json={"name": "OCR test"}
        ).json()
        lead = client.post(
            f"/api/v1/exhibitions/{fair['id']}/leads",
            headers=alice["headers"],
            json={"client_lead_id": str(uuid4())},
        ).json()
        path = f"/api/v1/conversations/{lead['conversation_id']}/image-recognition"
        image = b"\x89PNG\r\n\x1a\nexample"
        assert (
            client.post(
                path, content=image, headers={**bob["headers"], "Content-Type": "image/png"}
            ).status_code
            == 404
        )
        assert recognizer.calls == 0
        result = client.post(
            path, content=image, headers={**alice["headers"], "Content-Type": "image/png"}
        )
        assert result.status_code == 200 and result.json()["original_text"] == "ACME Trading Co."
        assert result.json()["localized_text"] == "公司：ACME Trading Co."
        assert result.json()["localization_status"] == "succeeded"
        assert recognizer.calls == 1
        recognizer.localization_fails = True
        fallback = client.post(
            path, content=image, headers={**alice["headers"], "Content-Type": "image/png"}
        )
        assert fallback.status_code == 200
        assert fallback.json()["localized_text"] == "ACME Trading Co."
        assert fallback.json()["localization_status"] == "failed"
        assert (
            client.get(f"/api/v1/leads/{lead['id']}", headers=alice["headers"]).json()["messages"]
            == []
        )
