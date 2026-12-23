"""离线模型契约测试：真实 LangChain/SDK/解析器，只有 HTTP 返回为替身。

这些测试验证代码协议与有界重试，不能证明真实大模型的事实提取质量。
"""

import asyncio
import json
from dataclasses import replace
from datetime import UTC, datetime
from io import BytesIO

import httpx
import pytest
from openpyxl import load_workbook
from openrouter import OpenRouter
from pydantic import SecretStr, ValidationError

from app.modules.leads.application.contracts import (
    ExportRow,
    ExtractionFailed,
    ExtractionInput,
    LeadFieldsV1,
)
from app.modules.leads.infrastructure.export import COLUMNS, export_workbook
from app.modules.leads.infrastructure.extractor import OpenRouterLeadExtractor


def sample_fields() -> dict:
    return {
        **dict.fromkeys(LeadFieldsV1.model_fields),
        "contact_name": "John",
        "quantity": "约 500 个",
    }


def source() -> ExtractionInput:
    return ExtractionInput(
        "John 需要约 500 个。",
        datetime(2026, 9, 12, tzinfo=UTC),
        "Europe/Paris",
        "采购展",
        "我们销售棉布袋",
        "",
    )


def test_required_nullable_schema_and_excel_text():
    fields = sample_fields()
    assert LeadFieldsV1.model_validate(fields).company is None
    for invalid in (
        {"contact_name": "John"},
        {**fields, "owner_id": "forged"},
        {**fields, "follow_up_date": "2026-02-30"},
        {**fields, "quantity": 500},
    ):
        with pytest.raises(ValidationError):
            LeadFieldsV1.model_validate(invalid)
    fields.update(company='=HYPERLINK("https://invalid.test","不要执行")', notes="中文\x01内容")
    row = ExportRow(fields, None, "采购展", "王小雨")
    sheet = load_workbook(BytesIO(export_workbook([row], "Europe/Paris"))).active
    assert [c.value for c in sheet[1]] == [label for _, label in COLUMNS]
    assert sheet["A2"].data_type == "s" and sheet["A2"].value.startswith("=HYPERLINK")
    assert sheet["Q2"].value == "中文内容"
    assert load_workbook(BytesIO(export_workbook([]))).active.max_row == 1


@pytest.mark.parametrize(
    "outputs,expected_calls,success",
    [
        ([sample_fields()], 1, True),
        (
            [{**sample_fields(), "follow_up_date_raw": "明天", "follow_up_date": "2000-01-01"}],
            1,
            True,
        ),
        ([{"contact_name": "John"}, sample_fields()], 2, True),
        ([{"unexpected": True}, {"unexpected": True}], 2, False),
    ],
)
def test_real_chain_schema_and_single_repair(outputs, expected_calls, success):
    captured = []

    def respond(request: httpx.Request):
        payload = json.loads(request.content)
        captured.append(payload)
        assert payload["provider"]["require_parameters"] is True
        contract = payload["response_format"]["json_schema"]
        assert contract["strict"] is True
        assert set(contract["schema"]["required"]) == set(LeadFieldsV1.model_fields)
        return httpx.Response(
            200,
            json={
                "id": "test-response",
                "system_fingerprint": None,
                "object": "chat.completion",
                "created": 1,
                "model": "test/model",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {
                            "role": "assistant",
                            "content": json.dumps(outputs[len(captured) - 1]),
                        },
                    }
                ],
                "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30},
            },
        )

    async def run():
        adapter = OpenRouterLeadExtractor(SecretStr("test-key"), "test/model", "lead-extraction-v1")
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with OpenRouter(api_key="test-key", async_client=client, retry_config=None) as sdk:
                chain = adapter.build_chain(sdk)
                if success:
                    result = await adapter.invoke_chain(
                        chain, replace(source(), content="John 需要约 500 个，明天联系。")
                    )
                    assert result.fields.contact_name == "John"
                    assert result.calls == expected_calls
                    assert result.token_usage["total_tokens"] == 30 * expected_calls
                    if outputs[-1].get("follow_up_date_raw") == "明天":
                        assert str(result.fields.follow_up_date) == "2026-09-13"
                else:
                    with pytest.raises(ExtractionFailed, match="INVALID_MODEL_OUTPUT"):
                        await adapter.invoke_chain(chain, source())

    asyncio.run(run())
    assert len(captured) == expected_calls
    assert "John" not in captured[0]["messages"][0]["content"]
    assert "2026-09-12" in captured[0]["messages"][1]["content"]


def test_unconfigured_adapter_never_calls_model():
    adapter = OpenRouterLeadExtractor(SecretStr(""), "", "lead-extraction-v1")
    with pytest.raises(ExtractionFailed, match="MODEL_NOT_CONFIGURED"):
        asyncio.run(adapter.extract(source()))


def test_real_chain_incremental_schema():
    def respond(request):
        payload = json.loads(request.content)
        assert "changed_fields" in payload["response_format"]["json_schema"]["schema"]["required"]
        assert "baseline" in payload["messages"][1]["content"]
        candidate = {
            **dict.fromkeys(LeadFieldsV1.model_fields),
            "quantity": "800 个",
            "changed_fields": ["quantity"],
        }
        return httpx.Response(
            200,
            json={
                "id": "incremental-test",
                "system_fingerprint": None,
                "object": "chat.completion",
                "created": 1,
                "model": "test/model",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": json.dumps(candidate)},
                    }
                ],
                "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30},
            },
        )

    async def run():
        adapter = OpenRouterLeadExtractor(SecretStr("test-key"), "test/model", "lead-extraction-v1")
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with OpenRouter(api_key="test-key", async_client=client, retry_config=None) as sdk:
                result = await adapter.invoke_chain(
                    adapter.build_chain(sdk, update=True),
                    replace(source(), baseline=sample_fields()),
                )
                assert result.changed_fields == ("quantity",)
                assert result.fields.quantity == "800 个"

    asyncio.run(run())


@pytest.mark.parametrize(
    "status,code,calls_with_retry,code_without_retry",
    [
        (400, "PROVIDER_REJECTED", 1, "PROVIDER_REJECTED"),
        (401, "MODEL_NOT_CONFIGURED", 1, "MODEL_NOT_CONFIGURED"),
        (403, "MODEL_NOT_CONFIGURED", 1, "MODEL_NOT_CONFIGURED"),
        (429, "PROVIDER_UNAVAILABLE", 3, "PROVIDER_RETRY_LATER"),
        (500, "PROVIDER_UNAVAILABLE", 3, "PROVIDER_UNAVAILABLE"),
        (503, "PROVIDER_UNAVAILABLE", 3, "PROVIDER_UNAVAILABLE"),
    ],
)
@pytest.mark.parametrize("inner_retry", [True, False])
def test_provider_retries_are_bounded(
    status, code, calls_with_retry, code_without_retry, inner_retry
):
    """OpenRouter 适配器：默认（后台整理）瞬态错误只发一次（QA EA-QA-17 D1）；
    评估脚本打开 retry_transient 后最多三次。4xx 拒绝的映射见 D2。

    走真实的链：OpenRouter SDK（``async_client`` 用 httpx.MockTransport 替身）+ LangChain
    ``ChatOpenRouter.with_structured_output``，经 ``chain.ainvoke``；SDK 抛出的异常带
    ``status_code``，错误分类在 ``structured.invoke_extraction``。"""
    calls = []

    def respond(request):
        calls.append(request)
        return httpx.Response(
            status,
            headers={"Retry-After": "0"},
            json={"error": {"code": status, "message": "test failure"}},
        )

    async def run():
        adapter = OpenRouterLeadExtractor(SecretStr("test-key"), "test/model", "lead-extraction-v1")
        adapter.retry_transient = inner_retry
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with OpenRouter(api_key="test-key", async_client=client, retry_config=None) as sdk:
                with pytest.raises(ExtractionFailed) as caught:
                    await adapter.invoke_chain(adapter.build_chain(sdk), source())
        assert caught.value.code == (code if inner_retry else code_without_retry)

    asyncio.run(run())
    assert len(calls) == (calls_with_retry if inner_retry else 1)
