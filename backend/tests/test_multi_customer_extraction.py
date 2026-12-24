"""EA-12 检测的管道（不联网）：v2 输出多一个 ``customers``，保存前剥掉；v1 完全不变。

三家适配器都走真实 LangChain 链和 HTTP 替身。这里只验证“管道”：schema、提示词、版本号、
剥离和截断。识别质量要用真实模型跑虚构语料（``examples/evaluate_extraction.py``），
需要 owner 批准费用，本文件不调用任何真实模型。
"""

import asyncio
import json
from datetime import UTC, datetime

import httpx
import pytest
from openrouter import OpenRouter
from pydantic import SecretStr

from app.modules.leads.application.contracts import (
    MAX_CUSTOMER_MENTIONS,
    VERSION_FAMILIES,
    ExtractionFailed,
    ExtractionInput,
    LeadFieldsV1,
    version_family,
)
from app.modules.leads.infrastructure.deepseek import DeepSeekAdapter
from app.modules.leads.infrastructure.extractor import OpenRouterLeadExtractor
from app.modules.leads.infrastructure.ollama import OllamaAdapter
from app.modules.leads.infrastructure.prompts import (
    CUSTOMERS_RULES_NEW,
    CUSTOMERS_RULES_UPDATE,
    SYSTEM_V1,
)
from app.modules.leads.infrastructure.structured import invoke_extraction
from app.shared.infrastructure.config import Settings

V1, V2 = "lead-extraction-v1", "lead-extraction-v2"
TWO = [
    {"name": "Anna Nowak", "detail": "波兰 · 家居网店"},
    {"name": "Piotr", "detail": "超市采购"},
]


def fields(**kwargs):
    return {**dict.fromkeys(LeadFieldsV1.model_fields), "contact_name": "Anna Nowak", **kwargs}


def source(baseline=None):
    return ExtractionInput(
        "Anna Nowak 要样品；旁边的 Piotr 是超市采购，也要报价。",
        datetime(2026, 9, 12, tzinfo=UTC),
        "Europe/Paris",
        "虚构展",
        "",
        "",
        baseline=baseline,
    )


def json_adapter(provider, version):
    if provider == "deepseek":
        return DeepSeekAdapter(SecretStr("test-key"), "deepseek-flash", version)
    return OllamaAdapter("http://127.0.0.1:11434", "test-model", version)


def json_response(provider, content):
    if provider == "deepseek":
        return httpx.Response(
            200,
            json={
                "model": "m",
                "choices": [{"message": {"content": content}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            },
        )
    return httpx.Response(
        200,
        json={
            "model": "m",
            "message": {"content": content},
            "done": True,
            "done_reason": "stop",
            "prompt_eval_count": 1,
            "eval_count": 1,
        },
    )


def test_default_version_is_v1_and_families_are_distinct():
    """配置默认保持 v1（真实语料验证和 owner 批准之前不打开检测）。"""
    assert Settings.model_fields["prompt_version"].default == V1
    assert not version_family(V1).detects_customers
    assert version_family(V2).detects_customers
    assert version_family("test-only-name") == VERSION_FAMILIES[V1]
    v1, v2 = VERSION_FAMILIES[V1], VERSION_FAMILIES[V2]
    for name in ("new", "update", "update_summary", "new_schema", "patch_schema"):
        assert getattr(v1, name) != getattr(v2, name), name
    assert (v1.update, v1.update_summary, v1.new_schema, v1.patch_schema) == (
        "lead-update-v1",
        "lead-update-summary-v2",
        "lead-fields-v1",
        "lead-patch-v1",
    )


@pytest.mark.parametrize("provider", ["deepseek", "ollama"])
@pytest.mark.parametrize("update", [False, True])
def test_json_adapters_v2_strip_customers_and_v1_schema_is_unchanged(provider, update):
    captured = []
    output = fields(customers=TWO)
    if update:
        output["changed_fields"] = ["contact_name"]

    def respond(request):
        payload = json.loads(request.content)
        captured.append(payload)
        return json_response(provider, json.dumps(output))

    async def run(version):
        item = json_adapter(provider, version)
        value = source(baseline=fields() if update else None)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            return await invoke_extraction(
                item.build_chain(client, update=update),
                value,
                item.model_id,
                detect=item.detects_customers,
            )

    result = asyncio.run(run(V2))
    system = captured[0]["messages"][0]["content"]
    assert (CUSTOMERS_RULES_UPDATE if update else CUSTOMERS_RULES_NEW).strip() in system
    assert '"customers"' in system
    assert result.customers == tuple(TWO)
    # 字段部分仍是 LeadFieldsV1：customers 不会进草稿、确认资料和导出。
    assert "customers" not in result.fields.model_dump()

    # v1：schema 和提示词里没有 customers；模型多给这个字段算格式错误（extra=forbid）。
    captured.clear()
    with pytest.raises(ExtractionFailed, match="INVALID_MODEL_OUTPUT"):
        asyncio.run(run(V1))
    assert "customers" not in captured[0]["messages"][0]["content"]
    assert len(captured) == 2  # 一次修复，和 v1 原来的行为一样


def test_v2_truncates_long_lists_without_a_repair_call():
    """超过 5 位时截断，不判为格式错误：多于 2 位已经足够提示，不值得多花一次调用。"""
    captured = []
    many = [{"name": f"客户{i}", "detail": None} for i in range(8)]

    def respond(request):
        captured.append(request)
        return json_response("deepseek", json.dumps(fields(customers=many)))

    async def run():
        item = json_adapter("deepseek", V2)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            return await invoke_extraction(
                item.build_chain(client), source(), item.model_id, detect=True
            )

    result = asyncio.run(run())
    assert len(result.customers) == MAX_CUSTOMER_MENTIONS
    assert len(captured) == 1


def test_openrouter_v2_uses_strict_schema_with_customers():
    captured = []

    def respond(request):
        payload = json.loads(request.content)
        captured.append(payload)
        return httpx.Response(
            200,
            json={
                "id": "x",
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
                            "content": json.dumps(fields(customers=TWO[:1])),
                        },
                    }
                ],
                "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30},
            },
        )

    async def run():
        adapter = OpenRouterLeadExtractor(SecretStr("test-key"), "test/model", V2)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with OpenRouter(api_key="test-key", async_client=client, retry_config=None) as sdk:
                return await adapter.invoke_chain(adapter.build_chain(sdk), source())

    result = asyncio.run(run())
    schema = captured[0]["response_format"]["json_schema"]["schema"]
    assert "customers" in schema["required"]
    assert captured[0]["messages"][0]["content"].startswith(SYSTEM_V1.strip()[:20])
    assert result.customers == tuple(TWO[:1])


MISSING = object()
INVALID_CUSTOMERS = {
    "missing": MISSING,
    "null": None,
    "wrong-type-string": "Anna Nowak, Piotr",
    "wrong-type-object": {"name": "Anna Nowak"},
    "item-not-object": ["Anna Nowak", "Piotr"],
    "item-extra-key": [{"name": "Anna", "detail": None, "company": "X"}],
    "item-missing-key": [{"name": "Anna"}],
    "item-name-too-long": [{"name": "A" * 101, "detail": None}, TWO[1]],
    "item-wrong-type": [{"name": 7, "detail": None}, TWO[1]],
}


@pytest.mark.parametrize("provider", ["deepseek", "ollama", "openrouter"])
@pytest.mark.parametrize("update", [False, True])
@pytest.mark.parametrize("case", list(INVALID_CUSTOMERS))
def test_v2_invalid_customers_means_no_prompt_not_a_failed_run(provider, update, case, caplog):
    """打开 v2 前必须修好的第 2 条：customers 缺失、null、类型不对、某一项不合格时，
    照常返回字段（和 v1 一样生成草稿），customers 为 None（不出提示），不触发格式修复，
    记一条不含模型内容的警告。字段部分仍然严格（见下一个测试）。"""
    captured = []
    output = fields(company="Nordlicht Haushalt GmbH")
    if INVALID_CUSTOMERS[case] is not MISSING:
        output["customers"] = INVALID_CUSTOMERS[case]
    if update:
        output["changed_fields"] = ["company"]
    content = json.dumps(output, ensure_ascii=False)

    def respond(request):
        captured.append(request)
        if provider != "openrouter":
            return json_response(provider, content)
        return httpx.Response(
            200,
            json={
                "id": "x",
                "system_fingerprint": None,
                "object": "chat.completion",
                "created": 1,
                "model": "test/model",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": content},
                    }
                ],
                "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30},
            },
        )

    async def run():
        value = source(baseline=fields() if update else None)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            if provider == "openrouter":
                adapter = OpenRouterLeadExtractor(SecretStr("test-key"), "test/model", V2)
                with OpenRouter(api_key="test-key", async_client=client, retry_config=None) as sdk:
                    return await adapter.invoke_chain(
                        adapter.build_chain(sdk, update=update), value
                    )
            item = json_adapter(provider, V2)
            return await invoke_extraction(
                item.build_chain(client, update=update), value, item.model_id, detect=True
            )

    with caplog.at_level("WARNING", logger="uvicorn.error"):
        result = asyncio.run(run())
    assert result.customers is None
    assert result.fields.company == "Nordlicht Haushalt GmbH"
    assert result.calls == 1 and len(captured) == 1
    warnings = [r.getMessage() for r in caplog.records if r.levelname == "WARNING"]
    assert warnings == ["extraction_customers_invalid treated_as=no_prompt"]
    assert not any("Anna" in m or "Nordlicht" in m for m in warnings)


def test_v2_valid_customers_do_not_warn_and_bad_fields_still_repair(caplog):
    """合格名单不记警告；字段部分不合格（缺字段）仍按原来的规则修复一次，
    再失败就 INVALID_MODEL_OUTPUT。"""
    replies = [fields(customers=TWO), {"customers": TWO}, {"customers": TWO}]
    captured = []

    def respond(request):
        captured.append(request)
        return json_response("deepseek", json.dumps(replies[min(len(captured), 3) - 1]))

    async def run():
        item = json_adapter("deepseek", V2)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            return await invoke_extraction(
                item.build_chain(client), source(), item.model_id, detect=True
            )

    with caplog.at_level("WARNING", logger="uvicorn.error"):
        assert asyncio.run(run()).customers == tuple(TWO)
    assert not [r for r in caplog.records if r.levelname == "WARNING"]
    replies.pop(0)
    captured.clear()
    with pytest.raises(ExtractionFailed, match="INVALID_MODEL_OUTPUT"):
        asyncio.run(run())
    assert len(captured) == 2
