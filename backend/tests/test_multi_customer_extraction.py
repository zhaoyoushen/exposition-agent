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
}


def run_v2(provider, update, customers):
    """用一个适配器跑一次 v2 提取，模型输出的 customers 是给定的值；返回 (结果, 请求数)。"""
    captured = []
    output = fields(company="Nordlicht Haushalt GmbH")
    if customers is not MISSING:
        output["customers"] = customers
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

    return asyncio.run(run()), len(captured)


PROVIDERS = ["deepseek", "ollama", "openrouter"]


def warnings_of(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.levelname == "WARNING"]


@pytest.mark.parametrize("provider", PROVIDERS)
@pytest.mark.parametrize("update", [False, True])
@pytest.mark.parametrize("case", list(INVALID_CUSTOMERS))
def test_v2_invalid_customers_means_no_prompt_not_a_failed_run(provider, update, case, caplog):
    """打开 v2 前必须修好的第 2 条：customers 缺失、null 或不是列表时，照常返回字段
    （和 v1 一样生成草稿），customers 为 None（不出提示），不触发格式修复，记一条不含模型
    内容的警告。字段部分仍然严格（见下面的测试）。"""
    with caplog.at_level("WARNING", logger="uvicorn.error"):
        result, requests = run_v2(provider, update, INVALID_CUSTOMERS[case])
    assert result.customers is None
    assert result.fields.company == "Nordlicht Haushalt GmbH"
    assert result.calls == 1 and requests == 1
    assert warnings_of(caplog) == ["extraction_customers_invalid treated_as=no_prompt"]


ANNA, PIOTR = TWO
#: PO 2026-12-24：(模型给的名单, 整理后的名单, 丢掉的项数)。整理后 2 位及以上才出提示。
ITEM_CASES = {
    # 不合格的项单独丢掉，不连累整张名单。
    "1-valid-plus-invalid": (
        [ANNA, {"name": "Piotr", "detail": None, "company": "X"}, {"name": 7, "detail": None}],
        [ANNA],
        2,
    ),
    "2-valid-plus-1-invalid": (
        [ANNA, {"name": "P" * 101, "detail": None}, PIOTR],
        [ANNA, PIOTR],
        1,
    ),
    "items-not-objects": (["Anna Nowak", "Piotr"], [], 2),
    "item-missing-key": ([{"name": "Anna"}, ANNA, PIOTR], [ANNA, PIOTR], 1),
    # 重复的客户合并：名字相同（忽略大小写和首尾空格），说明相同或有一边为空。
    "same-name-three-times": (
        [ANNA, {"name": " anna nowak ", "detail": "波兰 · 家居网店"}, ANNA],
        [ANNA],
        0,
    ),
    "same-name-empty-and-filled": (
        [
            {"name": "Anna Nowak", "detail": None},
            {"name": "ANNA NOWAK", "detail": "波兰 · 家居网店"},
        ],
        [ANNA],
        0,
    ),
    "same-name-two-details": (
        [ANNA, {"name": "Anna Nowak", "detail": "德国 · 超市"}],
        [ANNA, {"name": "Anna Nowak", "detail": "德国 · 超市"}],
        0,
    ),
    # 上限 5 位在丢掉和合并之后才算。
    "cap-after-merge": (
        [ANNA, ANNA, ANNA] + [{"name": f"客户{i}", "detail": None} for i in range(6)],
        [ANNA] + [{"name": f"客户{i}", "detail": None} for i in range(4)],
        0,
    ),
}


@pytest.mark.parametrize("provider", PROVIDERS)
@pytest.mark.parametrize("update", [False, True])
@pytest.mark.parametrize("case", list(ITEM_CASES))
def test_v2_drops_invalid_items_and_merges_repeated_customers(provider, update, case, caplog):
    """PO 2026-12-24：名单里不合格的项单独丢掉，重复的客户合并，上限 5 位最后算；
    草稿照常生成、不触发格式修复；丢掉的项只记条数，不记内容，不告诉用户。"""
    given, expected, dropped = ITEM_CASES[case]
    with caplog.at_level("WARNING", logger="uvicorn.error"):
        result, requests = run_v2(provider, update, given)
    assert list(result.customers) == expected
    assert result.fields.company == "Nordlicht Haushalt GmbH"
    assert result.calls == 1 and requests == 1
    logged = warnings_of(caplog)
    assert logged == ([f"extraction_customers_items_dropped count={dropped}"] if dropped else [])
    assert not any("Anna" in m or "Piotr" in m or "Nordlicht" in m for m in logged)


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
