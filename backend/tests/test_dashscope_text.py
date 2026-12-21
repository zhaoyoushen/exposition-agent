"""百炼文本适配器：HTTP 替身验证 json_schema 请求、地域地址、失败映射和默认模型。

不读取真实 DASHSCOPE_API_KEY，不联网；通用修复/重试行为见 test_model_adapters。
"""

import asyncio
import json
from datetime import UTC, datetime

import httpx
import pytest
from pydantic import SecretStr, ValidationError

from app.modules.leads.application.contracts import ExtractionFailed, ExtractionInput, LeadFieldsV1
from app.modules.leads.infrastructure.dashscope import DashScopeAdapter
from app.modules.leads.infrastructure.model_factory import (
    create_models,
    extraction_model,
    model_configured,
)
from app.modules.leads.infrastructure.structured import invoke_extraction
from app.shared.infrastructure.config import Settings

SINGAPORE = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"


def source():
    return ExtractionInput(
        "虚构客户 Anna，来自虚构公司 Example GmbH，需要 300 个样品。",
        datetime(2026, 12, 21, tzinfo=UTC),
        "Europe/Berlin",
        "虚构展",
        "",
        "",
    )


def fields(**kwargs):
    return {**dict.fromkeys(LeadFieldsV1.model_fields), "contact_name": "Anna", **kwargs}


def completion(content, finish="stop"):
    return httpx.Response(
        200,
        json={
            "model": "qwen-flash",
            "choices": [{"message": {"content": content}, "finish_reason": finish}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 5},
        },
    )


def run(respond, item=None):
    item = item or DashScopeAdapter(SecretStr("fictional-key"), "qwen-flash")

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            return await invoke_extraction(item.build_chain(client), source(), item.model_id)

    return asyncio.run(go())


def test_success_sends_lead_fields_json_schema_to_configured_region():
    captured = []

    def respond(request):
        captured.append(request)
        return completion(json.dumps(fields(company="Example GmbH", quantity="300 个")))

    item = DashScopeAdapter(SecretStr("fictional-key"), "qwen-flash", base_url=SINGAPORE + "/")
    result = run(respond, item)
    assert result.fields.company == "Example GmbH" and result.model_id == "qwen-flash"
    assert result.token_usage == {"input_tokens": 20, "output_tokens": 5, "total_tokens": 25}
    request = captured[0]
    assert str(request.url) == f"{SINGAPORE}/chat/completions"
    body = json.loads(request.content)
    assert body["model"] == "qwen-flash" and body["stream"] is False
    assert body["response_format"] == {
        "type": "json_schema",
        "json_schema": {
            "name": "LeadFieldsV1",
            "strict": True,
            "schema": LeadFieldsV1.model_json_schema(),
        },
    }
    assert body["enable_thinking"] is False


@pytest.mark.parametrize("bad", ["", '{"company": 1}'])
def test_empty_or_schema_invalid_output_repairs_once_then_fails(bad):
    calls = []

    def respond(request):
        calls.append(request)
        return completion(bad)

    with pytest.raises(ExtractionFailed, match="INVALID_MODEL_OUTPUT") as caught:
        run(respond)
    assert len(calls) == 2 and caught.value.token_usage["total_tokens"] == 50


def test_empty_choice_content_null_is_invalid_output():
    def respond(request):
        return httpx.Response(
            200, json={"choices": [{"message": {"content": None}, "finish_reason": "stop"}]}
        )

    with pytest.raises(ExtractionFailed, match="INVALID_MODEL_OUTPUT"):
        run(respond)


def test_timeout_retries_three_times_then_safe_error(monkeypatch):
    async def no_sleep(_):
        pass

    monkeypatch.setattr("app.modules.leads.infrastructure.structured.asyncio.sleep", no_sleep)
    calls = []

    def respond(request):
        calls.append(request)
        raise httpx.ReadTimeout("private detail")

    with pytest.raises(ExtractionFailed, match="PROVIDER_UNAVAILABLE") as caught:
        run(respond)
    assert len(calls) == 3 and "private" not in str(caught.value)


def test_auth_error_is_not_retried_and_hides_body():
    calls = []

    def respond(request):
        calls.append(request)
        return httpx.Response(401, json={"code": "InvalidApiKey", "message": "private-body"})

    with pytest.raises(ExtractionFailed, match="PROVIDER_UNAVAILABLE") as caught:
        run(respond)
    assert len(calls) == 1 and "private" not in str(caught.value)


def test_missing_key_never_sends_request():
    item = DashScopeAdapter(SecretStr(""), "qwen-flash")
    assert not item.configured()
    with pytest.raises(ExtractionFailed, match="MODEL_NOT_CONFIGURED"):
        asyncio.run(item.extract(source()))


def test_factory_defaults_to_qwen_flash_beijing_and_reuses_asr_key():
    settings = Settings(_env_file=None, ai_provider="dashscope", dashscope_api_key="k")
    assert extraction_model(settings) == "qwen-flash" and model_configured(settings)
    first, second = create_models(settings)
    assert isinstance(first, DashScopeAdapter) and first.model_id == "qwen-flash"
    assert second.model_id == "qwen-flash"
    assert first.endpoint == ("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions")
    assert not model_configured(Settings(_env_file=None, ai_provider="dashscope"))
    custom = Settings(
        _env_file=None,
        ai_provider="dashscope",
        dashscope_api_key="k",
        extraction_model="qwen-plus",
        dashscope_base_url=SINGAPORE,
    )
    first, _ = create_models(custom)
    assert first.model_id == "qwen-plus" and first.base_url == SINGAPORE
    # 其他供应商不继承百炼默认模型。
    assert extraction_model(Settings(_env_file=None, ai_provider="deepseek")) == ""


@pytest.mark.parametrize(
    "value",
    [
        "http://dashscope.aliyuncs.com/compatible-mode/v1",
        "https://user:secret@dashscope.aliyuncs.com/compatible-mode/v1",
        "https://dashscope.aliyuncs.com/compatible-mode/v1?key=secret",
        "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
    ],
)
def test_invalid_base_url_fails_configuration(value):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, dashscope_base_url=value)
