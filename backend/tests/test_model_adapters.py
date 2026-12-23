"""真实 LangChain/Pydantic 与 HTTP 替身验证三家配置隔离、增量和有界失败。

不使用真实环境密钥，不联网；供应商事实质量需要另外运行虚构回归样例。
"""

import asyncio
import json
from dataclasses import replace
from datetime import UTC, datetime

import httpx
import pytest
from pydantic import SecretStr, ValidationError

from app.main import create_app
from app.modules.leads.application.context import merge_changes
from app.modules.leads.application.contracts import ExtractionFailed, ExtractionInput, LeadFieldsV1
from app.modules.leads.application.summaries import SummaryFailed, SummaryInput
from app.modules.leads.infrastructure.deepseek import DeepSeekAdapter
from app.modules.leads.infrastructure.extractor import OpenRouterLeadExtractor
from app.modules.leads.infrastructure.model_factory import create_models, model_configured
from app.modules.leads.infrastructure.ollama import OllamaAdapter, generation_schema
from app.modules.leads.infrastructure.structured import invoke_extraction, invoke_summary
from app.shared.infrastructure.config import Settings


def fields(**kwargs):
    return {**dict.fromkeys(LeadFieldsV1.model_fields), "contact_name": "John", **kwargs}


def source():
    return ExtractionInput(
        "John 明天联系。", datetime(2026, 9, 12, tzinfo=UTC), "Europe/Paris", "虚构展", "", ""
    )


def adapter(provider):
    if provider == "deepseek":
        return DeepSeekAdapter(SecretStr("only-deepseek-key"), "deepseek-flash")
    return OllamaAdapter("http://127.0.0.1:11434", "deepseek-r1:7b")


def response(provider, content, *, stop=True):
    if provider == "deepseek":
        return httpx.Response(
            200,
            json={
                "model": "actual-deepseek",
                "choices": [
                    {
                        "message": {"content": content},
                        "finish_reason": "stop" if stop else "length",
                    }
                ],
                "usage": {"prompt_tokens": 11, "completion_tokens": 7},
            },
        )
    return httpx.Response(
        200,
        json={
            "model": "actual-ollama",
            "message": {"content": content},
            "done": True,
            "done_reason": "stop" if stop else "length",
            "prompt_eval_count": 11,
            "eval_count": 7,
        },
    )


@pytest.mark.parametrize("provider", ["deepseek", "ollama"])
def test_protocol_incremental_clear_preserve_date_and_credentials(provider):
    captured = []
    baseline = fields(company="已有公司", contact_details="旧电话", quantity="每款 500 个")
    patch = fields(contact_details=None, follow_up_date="2000-01-01", follow_up_date_raw="明天")
    patch["changed_fields"] = ["contact_details", "follow_up_date", "follow_up_date_raw"]

    def respond(request):
        payload = json.loads(request.content)
        captured.append(payload)
        assert "baseline" in payload["messages"][1]["content"]
        assert "已有公司" not in payload["messages"][0]["content"]
        assert payload["stream"] is False
        if provider == "deepseek":
            assert str(request.url) == "https://api.deepseek.com/chat/completions"
            assert request.headers["Authorization"] == "Bearer only-deepseek-key"
            assert payload["response_format"] == {"type": "json_object"}
            assert payload["thinking"] == {"type": "disabled"}
            assert "changed_fields" in payload["messages"][0]["content"]
        else:
            assert str(request.url) == "http://127.0.0.1:11434/api/chat"
            assert "Authorization" not in request.headers
            assert "changed_fields" in payload["format"]["required"]
            assert payload["think"] is False and payload["options"]["num_ctx"] == 16384
        return response(provider, json.dumps(patch))

    async def run():
        item = adapter(provider)
        value = replace(source(), baseline=baseline)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            result = await invoke_extraction(
                item.build_chain(client, update=True), value, item.model_id
            )
        merged = merge_changes(baseline, result.fields, result.changed_fields)
        assert merged["company"] == "已有公司" and merged["quantity"] == "每款 500 个"
        assert merged["contact_details"] is None and merged["follow_up_date"] == "2026-09-13"
        assert result.model_id == f"actual-{provider}" and result.token_usage["total_tokens"] == 18

    asyncio.run(run())
    assert len(captured) == 1


@pytest.mark.parametrize("provider", ["deepseek", "ollama"])
@pytest.mark.parametrize("bad", ["{}", "not json", '{"private-extra":"secret"}', "truncated"])
def test_invalid_output_repairs_once_and_rejects_truncation(provider, bad):
    calls = []

    def respond(request):
        calls.append(json.loads(request.content))
        return response(
            provider, json.dumps(fields()) if bad == "truncated" else bad, stop=bad != "truncated"
        )

    async def run():
        item = adapter(provider)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with pytest.raises(ExtractionFailed, match="INVALID_MODEL_OUTPUT") as caught:
                await invoke_extraction(item.build_chain(client), source(), item.model_id)
            assert caught.value.calls == 2

    asyncio.run(run())
    assert len(calls) == 2
    assert "结构校验" in calls[1]["messages"][1]["content"]
    assert "private-extra" not in calls[1]["messages"][1]["content"]


@pytest.mark.parametrize("provider", ["deepseek", "ollama"])
@pytest.mark.parametrize("inner_retry", [True, False])
@pytest.mark.parametrize(
    "status,code,calls_with_retry,code_without_retry",
    [
        # QA EA-QA-17 D2（PO 2026-12-23）：401/403 是密钥或权限问题，其他 4xx（429 除外）是拒绝。
        (401, "MODEL_NOT_CONFIGURED", 1, "MODEL_NOT_CONFIGURED"),
        (403, "MODEL_NOT_CONFIGURED", 1, "MODEL_NOT_CONFIGURED"),
        (400, "PROVIDER_REJECTED", 1, "PROVIDER_REJECTED"),
        (404, "PROVIDER_REJECTED", 1, "PROVIDER_REJECTED"),
        # 瞬态：评估脚本（请求内重试）最多三次；后台整理（D1）只发一次，交给运行的自动重试。
        (429, "PROVIDER_UNAVAILABLE", 3, "PROVIDER_RETRY_LATER"),
        (503, "PROVIDER_UNAVAILABLE", 3, "PROVIDER_UNAVAILABLE"),
    ],
)
def test_http_retry_bound_and_safe_error(
    provider, inner_retry, status, code, calls_with_retry, code_without_retry, monkeypatch
):
    async def no_sleep(_):
        pass

    monkeypatch.setattr("app.modules.leads.infrastructure.structured.asyncio.sleep", no_sleep)
    calls = []

    def respond(request):
        calls.append(request)
        return httpx.Response(status, json={"error": "private-provider-body"})

    expected_code = code if inner_retry else code_without_retry

    async def run():
        item = adapter(provider)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with pytest.raises(ExtractionFailed, match=expected_code) as caught:
                await invoke_extraction(
                    item.build_chain(client),
                    source(),
                    item.model_id,
                    transient_retries=inner_retry,
                )
            assert "private" not in str(caught.value)

    asyncio.run(run())
    assert len(calls) == (calls_with_retry if inner_retry else 1)


def test_adapters_do_not_retry_transient_errors_inside_a_request_by_default():
    """应用装配的适配器默认不在请求内重试（D1）；只有评估脚本打开。"""
    from app.modules.leads.infrastructure.extractor import OpenRouterLeadExtractor
    from app.modules.leads.infrastructure.json_model import JsonModelAdapter

    assert OpenRouterLeadExtractor.retry_transient is False
    assert JsonModelAdapter.retry_transient is False
    assert adapter("deepseek").retry_transient is False
    assert adapter("ollama").retry_transient is False


@pytest.mark.parametrize("provider", ["deepseek", "ollama"])
def test_summary_success_and_no_retry_on_failure(provider):
    async def run():
        item = adapter(provider)
        calls = []

        def respond(request):
            calls.append(json.loads(request.content))
            return response(provider, json.dumps({"content": "数量由 500 更正为 800。"}))

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            result = await invoke_summary(
                item.build_chain(client, summary=True), SummaryInput("旧摘要", ()), item.model_id
            )
        assert result.content == "数量由 500 更正为 800。"
        assert result.model_id == f"actual-{provider}"
        assert "旧摘要" in calls[0]["messages"][1]["content"]
        calls.clear()

        def fail(request):
            calls.append(request)
            return response(provider, '{"content":""}')

        async with httpx.AsyncClient(transport=httpx.MockTransport(fail)) as client:
            with pytest.raises(SummaryFailed, match="SUMMARY_INVALID_OUTPUT"):
                await invoke_summary(
                    item.build_chain(client, summary=True), SummaryInput(None, ()), item.model_id
                )
        assert len(calls) == 1

    asyncio.run(run())


def test_factory_selects_only_requested_provider_and_summary_model():
    for provider, kind in [
        ("openrouter", OpenRouterLeadExtractor),
        ("deepseek", DeepSeekAdapter),
        ("ollama", OllamaAdapter),
    ]:
        settings = Settings(
            _env_file=None,
            ai_provider=provider,
            extraction_model="extract",
            summary_model="summary",
            openrouter_api_key="router-only",
            deepseek_api_key="deepseek-only",
        )
        first, second = create_models(settings)
        assert isinstance(first, kind) and second.model_id == "summary"
        assert model_configured(settings)
        app = create_app(settings)
        assert isinstance(app.state.extractor, kind)
        assert app.state.summarizer.model_id == "summary"
    assert isinstance(create_models(Settings(_env_file=None))[0], OpenRouterLeadExtractor)
    settings = Settings(
        _env_file=None,
        ai_provider="deepseek",
        extraction_model="deepseek-flash",
        openrouter_api_key="router-only",
        deepseek_api_key="",
    )
    assert not model_configured(settings)
    first, second = create_models(settings)
    with pytest.raises(ExtractionFailed, match="MODEL_NOT_CONFIGURED"):
        asyncio.run(first.extract(source()))
    with pytest.raises(SummaryFailed, match="SUMMARY_NOT_CONFIGURED"):
        asyncio.run(second.summarize(SummaryInput(None, ())))
    assert model_configured(
        Settings(_env_file=None, ai_provider="ollama", extraction_model="local")
    )


def test_invalid_provider_and_ollama_urls_fail_configuration():
    with pytest.raises(ValidationError):
        Settings(_env_file=None, ai_provider="typo")
    for value in [
        "file:///tmp",
        "http://user:secret@localhost:11434",
        "http://localhost/api/chat",
        "http://localhost?key=secret",
    ]:
        with pytest.raises(ValidationError):
            Settings(_env_file=None, ollama_base_url=value)


@pytest.mark.parametrize("provider", ["deepseek", "ollama"])
def test_repair_success_counts_usage_and_summary_transport_failure(provider):
    calls = []

    def respond(request):
        calls.append(request)
        return response(provider, "{}" if len(calls) == 1 else json.dumps(fields()))

    async def run():
        item = adapter(provider)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            result = await invoke_extraction(item.build_chain(client), source(), item.model_id)
            assert result.calls == 2 and result.token_usage["total_tokens"] == 36
            assert result.fields.contact_name == "John"
        calls.clear()

        def unavailable(request):
            calls.append(request)
            raise httpx.ReadTimeout("private response detail")

        async with httpx.AsyncClient(transport=httpx.MockTransport(unavailable)) as client:
            with pytest.raises(SummaryFailed, match="SUMMARY_UNAVAILABLE"):
                await invoke_summary(
                    item.build_chain(client, summary=True), SummaryInput(None, ()), item.model_id
                )
        assert len(calls) == 1

    asyncio.run(run())


@pytest.mark.parametrize("provider", ["deepseek", "ollama"])
def test_cancellation_propagates_without_retry(provider):
    calls = []

    async def cancelled(request):
        calls.append(request)
        raise asyncio.CancelledError()

    async def run():
        item = adapter(provider)
        async with httpx.AsyncClient(transport=httpx.MockTransport(cancelled)) as client:
            with pytest.raises(asyncio.CancelledError):
                await invoke_extraction(item.build_chain(client), source(), item.model_id)

    asyncio.run(run())
    assert len(calls) == 1


def test_ollama_generation_schema_does_not_weaken_local_validation():
    schema = LeadFieldsV1.model_json_schema()
    before = json.dumps(schema)
    generated = generation_schema(schema)
    assert "maxLength" not in json.dumps(generated)
    assert "format" not in json.dumps(generated)
    assert generated["required"] == schema["required"]
    assert generated["additionalProperties"] is False
    assert generated["properties"]["company"]["anyOf"] == [{"type": "string"}, {"type": "null"}]
    assert json.dumps(schema) == before
    for invalid in [fields(company="x" * 2001), fields(follow_up_date="2026-02-30")]:
        with pytest.raises(ValidationError):
            LeadFieldsV1.model_validate(invalid)
