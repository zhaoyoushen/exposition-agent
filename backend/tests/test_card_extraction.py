"""名片提取适配器和草稿两列 jsonb 的校验（EA-09）：真实 LangChain 链 + HTTP 替身，不联网。"""

import asyncio
import json
import logging

import httpx
import pytest
from openrouter import OpenRouter
from pydantic import SecretStr
from test_model_adapters import adapter, response

from app.modules.leads.application.card_contracts import (
    CardExtractionInput,
    dump_card_facts,
    dump_conflicts,
    load_card_facts,
    load_conflicts,
)
from app.modules.leads.application.card_merge import CardFacts, SourceConflict
from app.modules.leads.application.contracts import ExtractionFailed
from app.modules.leads.infrastructure.card_extraction import invoke_card_extraction
from app.modules.leads.infrastructure.extractor import OpenRouterLeadExtractor
from app.shared.domain.errors import Conflict

CARD_TEXT = "Lena Vogt\nNordlicht Haushalt GmbH\nlena.vogt@example.com\n28195 Bremen, Germany"


def source():
    return CardExtractionInput.build(
        CARD_TEXT,
        "莱娜在不莱梅，想卖到波兰，电话 0170 5556666",
        {"contact_name": "莱娜", "city": "不莱梅", "contact_details": "0170 5556666"},
    )


def output(**card):
    values = {
        "company": "Nordlicht Haushalt GmbH",
        "contact_name": "Lena Vogt",
        "country": "Germany",
        "city": "Bremen",
        "emails": ["lena.vogt@example.com"],
        "phones": [],
        **dict.fromkeys(("job_title", "address", "website", "business_type", "product")),
        **card,
    }
    return {
        "card": values,
        "spoken_job_title": None,
        "target_markets": ["波兰"],
        "same_fields": ["city"],
    }


def run(provider, respond):
    async def call():
        item = adapter(provider)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            return await invoke_card_extraction(
                item.build_card_chain(client), source(), item.model_id
            )

    return asyncio.run(call())


@pytest.mark.parametrize("provider", ["deepseek", "ollama"])
def test_card_text_and_spoken_values_are_separate_blocks(provider, caplog):
    def respond(request):
        human = json.loads(request.content)["messages"][1]["content"]
        data, _ = json.JSONDecoder().raw_decode(human[human.index("{") :])
        assert data["card_text"] == CARD_TEXT
        assert "波兰" in data["spoken_text"]
        # 只传四项用来比较的值，不传口述里的联系方式。
        assert data["spoken_values"] == {
            "company": None,
            "contact_name": "莱娜",
            "city": "不莱梅",
            "country": None,
        }
        # 模型把口述的电话抄进了名片：名片文字里没有，必须去掉。
        return response(provider, json.dumps(output(phones=["0170 5556666"])))

    with caplog.at_level(logging.WARNING):
        result = run(provider, respond)
    assert result.card.company == "Nordlicht Haushalt GmbH"
    assert result.card.emails == ("lena.vogt@example.com",) and result.card.phones == ()
    assert result.dropped_contacts == 1 and "dropped=1" in caplog.text
    assert "5556666" not in caplog.text
    assert result.spoken.target_markets == ("波兰",)
    assert result.same_fields == {"city"}
    assert result.calls == 1 and result.token_usage["total_tokens"] == 18
    assert result.model_id == f"actual-{provider}"


def test_invalid_output_is_repaired_once_then_fails():
    replies = ["{}", json.dumps(output())]
    result = run("deepseek", lambda request: response("deepseek", replies.pop(0)))
    assert result.calls == 2 and result.token_usage["total_tokens"] == 36

    wrong_field = json.dumps({**output(), "same_fields": ["email"]})
    with pytest.raises(ExtractionFailed, match="INVALID_MODEL_OUTPUT") as caught:
        run("deepseek", lambda request: response("deepseek", wrong_field))
    assert caught.value.calls == 2


@pytest.mark.parametrize(
    "status,code", [(429, "PROVIDER_RETRY_LATER"), (503, "PROVIDER_UNAVAILABLE")]
)
def test_provider_errors_use_the_existing_codes_without_retry(status, code):
    calls = []

    def respond(request):
        calls.append(1)
        return httpx.Response(status, json={"error": {"message": "Lena Vogt"}})

    with pytest.raises(ExtractionFailed, match=code) as caught:
        run("deepseek", respond)
    assert len(calls) == 1 and "Lena" not in str(caught.value)


def test_openrouter_uses_a_strict_schema_and_needs_a_key():
    item = OpenRouterLeadExtractor(SecretStr("test-only"), "test/model", "lead-extraction-v1")
    captured = []

    def respond(request):
        payload = json.loads(request.content)
        captured.append(payload)
        return httpx.Response(
            200,
            json={
                "id": "1",
                "object": "chat.completion",
                "created": 1,
                "model": "actual-openrouter",
                "system_fingerprint": None,
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "logprobs": None,
                        "message": {"role": "assistant", "content": json.dumps(output())},
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )

    async def call():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as transport:
            client = OpenRouter(api_key="test-only", async_client=transport, retry_config=None)
            return await invoke_card_extraction(
                item.build_card_chain(client), source(), item.model_id
            )

    assert asyncio.run(call()).card.city == "Bremen"
    schema = captured[0]["response_format"]["json_schema"]
    assert schema["strict"] is True and "same_fields" in schema["schema"]["required"]
    with pytest.raises(ExtractionFailed, match="MODEL_NOT_CONFIGURED"):
        asyncio.run(
            OpenRouterLeadExtractor(SecretStr(""), "x", "lead-extraction-v1").extract_card(source())
        )


# ---- lead_drafts 的两列 ----

FACTS = CardFacts(
    company="Nordlicht",
    emails=("a@example.com",),
    phones=("+49 421 0001111",),
    job_title="Purchasing",
    needs={"product": "bags"},
)
CONFLICT = SourceConflict("city", "city", "Bremen", "汉堡", "card")


def test_stored_card_data_round_trips_through_json():
    assert load_card_facts(json.loads(json.dumps(dump_card_facts(FACTS)))) == FACTS
    assert load_conflicts(json.loads(json.dumps(dump_conflicts((CONFLICT,))))) == (CONFLICT,)
    assert dump_card_facts(None) is None and load_card_facts(None) is None
    assert dump_conflicts(()) is None and load_conflicts(None) == ()


@pytest.mark.parametrize("bad", [[], {}, "x", {"company": 1}, {**dump_card_facts(FACTS), "x": 1}])
def test_damaged_card_facts_are_a_conflict_not_a_server_error(bad):
    with pytest.raises(Conflict) as caught:
        load_card_facts(bad)
    assert caught.value.code == "STORED_DATA_INVALID"


@pytest.mark.parametrize("bad", [{}, "x", [1], [{"field": "city"}]])
def test_damaged_conflicts_are_a_conflict_not_a_server_error(bad):
    with pytest.raises(Conflict) as caught:
        load_conflicts(bad)
    assert caught.value.code == "STORED_DATA_INVALID"
