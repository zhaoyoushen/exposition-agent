"""EA-10 邮件生成服务：输入只含已确认的允许字段，称呼、落款和占位符由程序拼。

``ScriptedWriter`` 是模型替身，按顺序返回预先写好的结果并记下收到的输入；不代表真实模型质量。
"""

import asyncio
import hashlib
import json
import logging
from dataclasses import asdict, fields
from typing import get_args
from uuid import UUID

import pytest
from pydantic import ValidationError

from app.modules.leads.application import followup_email
from app.modules.leads.application.contracts import LeadFieldsV1, stored_fields
from app.modules.leads.application.email_guard import RULE_HINTS, EmailFacts
from app.modules.leads.application.followup_email import (
    EMAIL_FIELDS,
    EmailCopyV1,
    EmailWriteFailed,
    Sender,
    UsableField,
    WrittenCopy,
    generate_followup_email,
)
from app.modules.leads.infrastructure.email_prompt import (
    EMAIL_PROMPT_VERSION,
    EMAIL_SYSTEM_V1,
    EMAIL_TEMPERATURE,
)
from app.shared.domain.errors import Conflict, Unavailable

SENDER = Sender(name="Amy Wang", company="Nordwind Trading", signature="Sales Manager\nExport Team")


def confirmed(**values):
    return {**dict.fromkeys(LeadFieldsV1.model_fields), **values}


LEAD = confirmed(
    company="Felsmoor Haushalt",
    contact_name="Klaus Weber",
    contact_details="电话 000；k.weber@example.com",
    product="有机棉帆布袋",
    quantity="每款约 2000 个",
    target_price="INTERNAL-PRICE",
    moq="INTERNAL-MOQ",
    notes="INTERNAL-NOTES",
    owner_name="INTERNAL-OWNER",
    follow_up_date="2027-03-15",
    follow_up_date_raw="下周一 INTERNAL-RAW",
    next_action="发报价单",
)


def copy(*paragraphs, subject="Follow-up on cotton bags", used=("product",)):
    return EmailCopyV1(subject=subject, paragraphs=list(paragraphs), used_fields=list(used))


GOOD = copy("Thank you for your interest in our cotton bags.", "We will send our quotation.")
BAD = copy("We need 9000 pieces.")


LEAD_ID = UUID("1ead0000-0000-4000-8000-000000000010")


class ScriptedWriter:
    def __init__(self, *results):
        self.results, self.calls = list(results), []

    async def write(self, facts, feedback):
        self.calls.append((facts, feedback))
        result = self.results.pop(0)
        if isinstance(result, Exception):
            raise result
        return WrittenCopy(result, "stand-in", {"total_tokens": 7})


def run(writer, lead=LEAD, sender=SENDER, exhibition="虚构展"):
    async def generate():
        return await generate_followup_email(
            LEAD_ID, lead, exhibition, sender, writer, asyncio.Semaphore(2)
        )

    return asyncio.run(generate())


def test_letter_is_assembled_around_the_model_text():
    email = run(ScriptedWriter(GOOD))
    assert email.to == "k.weber@example.com"
    assert email.subject == "Follow-up on cotton bags"
    assert email.body == (
        "Dear Klaus Weber,\n\n"
        "Thank you for your interest in our cotton bags.\n\n"
        "We will send our quotation.\n\n"
        "Best regards,\nAmy Wang\nNordwind Trading\nSales Manager\nExport Team"
    )
    assert email.placeholders == ()


def test_model_receives_only_the_allowed_fields():
    writer = ScriptedWriter(GOOD)
    run(writer)
    facts = asdict(writer.calls[0][0])
    assert set(facts) == {
        "company",
        "product",
        "requirements",
        "quantity",
        "delivery_requirement",
        "next_action",
        "follow_up_date",
        "exhibition_name",
    }
    sent = str(facts)
    for hidden in ("INTERNAL", "Klaus", "k.weber", "Amy", "Nordwind"):
        assert hidden not in sent


@pytest.mark.parametrize(
    ("name", "given"),
    [
        ("Canton Fair 2027 (fictional)", "Canton Fair 2027 (fictional)"),
        ("广交会", None),
        ("广交会 Canton Fair", "Canton Fair"),
        ("Canton Fair（广交会）", "Canton Fair"),
        ("广交会(Canton Fair)", "Canton Fair"),
        ("Canton Fair 2027 广交会", "Canton Fair 2027"),
        ("第135届Canton Fair", "Canton Fair"),
        ("Canton Fair 2027年春季", "Canton Fair"),
        ("上海 CIFF", "CIFF"),
        # 英文部分不止一段，或只是一个字母：拼起来就不是用户写的名称，用泛称。
        ("Canton 广交会 Fair", None),
        ("春季展 E馆", None),
        ("Canton Fair (Spring 春季)", None),
        ("2027", None),
        (" ", None),
    ],
)
def test_exhibition_name_is_never_left_for_the_model_to_translate(name, given):
    writer = ScriptedWriter(GOOD)
    run(writer, exhibition=name)
    assert writer.calls[0][0].exhibition_name == given


def test_english_exhibition_name_may_appear_in_the_letter():
    letter = copy("It was a pleasure to meet you at CES 2031 Free Stock Expo.")
    assert "CES 2031" in run(ScriptedWriter(letter), exhibition="CES 2031 Free Stock Expo").body


@pytest.mark.parametrize(
    ("typed", "translated"),
    [
        ("广交会", "Canton Fair"),
        ("广交会 Canton Fair", "China Import and Export Fair"),
        ("广交会 Canton Fair", "Guangzhou Canton Fair"),
    ],
)
def test_a_show_name_the_model_made_up_is_rewritten(typed, translated):
    """PO 2026-12-25、QA V10：模型自己翻译、补全的展会名称不能发出去。"""
    bad = copy(f"It was a pleasure to meet you at the {translated}.")
    good = copy("It was a pleasure to meet you at the recent trade show.")
    writer = ScriptedWriter(bad, good)
    assert "the recent trade show" in run(writer, exhibition=typed).body
    assert RULE_HINTS["show_name"] in writer.calls[1][1]


def test_only_the_english_part_of_a_mixed_show_name_reaches_the_letter():
    letter = copy("It was a pleasure to meet you at Canton Fair.")
    writer = ScriptedWriter(letter)
    assert "at Canton Fair." in run(writer, exhibition="广交会 Canton Fair").body
    assert "广交会" not in str(writer.calls)


def test_missing_sender_and_email_become_placeholders():
    lead = {**LEAD, "contact_details": "WhatsApp only"}
    email = run(ScriptedWriter(GOOD), lead, Sender(name=" ", company="", signature=""))
    assert email.to is None
    assert email.body.endswith("Best regards,\n[Your Name]\n[Company Name]\n[Your Signature]")
    assert email.placeholders == (
        "[Your Name]",
        "[Company Name]",
        "[Your Signature]",
    )


def test_only_the_missing_sender_item_is_a_placeholder():
    email = run(ScriptedWriter(GOOD), sender=Sender("Amy Wang", "", "Sales"))
    assert email.placeholders == ("[Company Name]",)


def test_sparse_lead_gets_a_neutral_greeting():
    email = run(ScriptedWriter(copy("Thank you for your visit.", used=())), confirmed())
    assert email.body.startswith("Hello,\n\n")
    assert email.used_fields == ()


def test_used_fields_keep_only_fields_the_lead_has():
    email = run(ScriptedWriter(copy("Thank you.", used=("quantity", "requirements"))))
    assert email.used_fields == ("contact_name", "quantity")


def test_unsupported_fact_is_rewritten_once_with_feedback():
    writer = ScriptedWriter(BAD, GOOD)
    assert "quotation" in run(writer).body
    assert writer.calls[0][1] == ""
    assert "数字" in writer.calls[1][1]
    assert "9000" not in writer.calls[1][1]


def test_second_unsupported_draft_fails():
    writer = ScriptedWriter(BAD, BAD)
    with pytest.raises(Unavailable) as error:
        run(writer)
    assert (error.value.code, error.value.retryable) == ("EMAIL_GENERATION_FAILED", True)
    assert len(writer.calls) == 2


def test_malformed_output_is_retried_once():
    malformed = EmailWriteFailed("INVALID_MODEL_OUTPUT")
    assert run(ScriptedWriter(malformed, GOOD)).subject
    with pytest.raises(Unavailable) as error:
        run(ScriptedWriter(malformed, malformed))
    assert error.value.code == "EMAIL_GENERATION_FAILED"


@pytest.mark.parametrize(
    ("raised", "code", "retryable"),
    [
        ("PROVIDER_UNAVAILABLE", "EMAIL_GENERATION_FAILED", True),
        ("PROVIDER_TIMEOUT", "EMAIL_GENERATION_TIMEOUT", True),
        ("MODEL_NOT_CONFIGURED", "EMAIL_MODEL_NOT_CONFIGURED", False),
    ],
)
def test_provider_failure_is_not_retried(raised, code, retryable):
    writer = ScriptedWriter(EmailWriteFailed(raised), GOOD)
    with pytest.raises(Unavailable) as error:
        run(writer)
    assert (error.value.code, error.value.retryable) == (code, retryable)
    assert len(writer.calls) == 1


def test_only_two_generations_run_at_once_and_waiting_counts_as_time(monkeypatch):
    monkeypatch.setattr(followup_email, "TOTAL_TIMEOUT", 0.2)

    class Stuck:
        running = 0

        async def write(self, facts, feedback):
            self.running += 1
            await asyncio.Event().wait()

    async def three():
        writer, slots = Stuck(), asyncio.Semaphore(followup_email.MAX_CONCURRENT)
        calls = [
            generate_followup_email(LEAD_ID, LEAD, "x", SENDER, writer, slots) for _ in range(3)
        ]
        results = await asyncio.gather(*calls, return_exceptions=True)
        # 超时后名额要还回来，否则第三次以后永远排队。
        await asyncio.wait_for(slots.acquire(), 1)
        return writer.running, results

    running, results = asyncio.run(three())
    assert running == 2
    assert [error.code for error in results] == ["EMAIL_GENERATION_TIMEOUT"] * 3


def test_log_has_rules_and_usage_but_no_content(caplog):
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        run(ScriptedWriter(BAD, GOOD))
    line = caplog.messages[-1]
    for part in (str(LEAD_ID), "outcome=ok", "calls=2", "rules=number", "stand-in", "tokens=14"):
        assert part in line
    for content in ("cotton", "9000", "Felsmoor", "Klaus", "Amy", "quotation"):
        assert content not in line


def test_field_list_is_defined_once():
    assert tuple(field.name for field in fields(EmailFacts)) == (*EMAIL_FIELDS, "exhibition_name")
    assert get_args(UsableField) == EMAIL_FIELDS


def test_changing_prompt_fields_or_temperature_needs_a_new_version():
    """改了提示词、字段或温度就要升 EMAIL_PROMPT_VERSION，并在这里登记新版本的摘要。

    v1 合并前还没有用真实模型评过分，所以展会名称规则（2026-12-25）直接改在 v1 里。
    """
    content = json.dumps([EMAIL_SYSTEM_V1, EMAIL_FIELDS, EMAIL_TEMPERATURE])
    digest = hashlib.sha256(content.encode()).hexdigest()[:16]
    assert {"followup-email-v1": "d82cf3d4b1e4b6b2"}[EMAIL_PROMPT_VERSION] == digest


def test_unconfirmed_lead_never_reaches_the_model():
    writer = ScriptedWriter(GOOD)
    with pytest.raises(Conflict) as error:
        run(writer, None)
    assert error.value.code == "LEAD_NOT_CONFIRMED"
    assert writer.calls == []


def test_invalid_stored_data_is_a_conflict():
    with pytest.raises(Conflict) as error:
        run(ScriptedWriter(GOOD), {"company": "x"})
    assert error.value.code == "STORED_DATA_INVALID"
    assert str(error.value) == (
        "这位客户已保存的资料格式不正确，暂时写不了邮件，请联系管理员处理。"
    )
    # 其他用到 stored_fields 的地方（整理、修改）仍是原来那句。
    with pytest.raises(Conflict) as other:
        stored_fields({"company": "x"})
    assert "暂时无法整理或修改" in str(other.value)


@pytest.mark.parametrize(
    "bad",
    [
        {"subject": "a\nBcc: x"},
        {"subject": " "},
        {"paragraphs": []},
        {"paragraphs": [" "]},
        {"used_fields": ["notes"]},
        {"extra": 1},
    ],
)
def test_model_output_contract(bad):
    with pytest.raises(ValidationError):
        EmailCopyV1.model_validate({**GOOD.model_dump(), **bad})
