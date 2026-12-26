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
    EMAIL_SYSTEM_V2,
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
def test_only_the_typed_english_part_of_a_show_name_reaches_the_letter(name, given):
    writer = ScriptedWriter(copy("We met at <SHOW>.", subject="After <SHOW>"))
    email = run(writer, exhibition=name)
    shown = given or "the recent trade show"
    assert email.subject == f"After {shown}"
    assert f"We met at {shown}." in email.body


@pytest.mark.parametrize("name", ["广交会", "广交会 Canton Fair", "Canton Fair"])
def test_the_model_never_sees_the_show_name(name):
    writer = ScriptedWriter(GOOD)
    run(writer, exhibition=name)
    sent = json.dumps(asdict(writer.calls[0][0]), ensure_ascii=False, default=str)
    assert "exhibition" not in sent and "Canton" not in sent and "广交会" not in sent


@pytest.mark.parametrize(
    ("text", "named", "generic"),
    [
        ("We met at the <SHOW>.", "We met at Expo A.", "We met at the recent trade show."),
        ("It was a <SHOW> chat.", "It was Expo A chat.", "It was the recent trade show chat."),
        ("<SHOW> was busy.", "Expo A was busy.", "The recent trade show was busy."),
        ("The <SHOW> was busy.", "Expo A was busy.", "The recent trade show was busy."),
        ("Hi! <SHOW> was busy.", "Hi! Expo A was busy.", "Hi! The recent trade show was busy."),
        (
            "Was it <SHOW>? The <SHOW>. Yes, <SHOW>",
            "Was it Expo A? Expo A. Yes, Expo A",
            "Was it the recent trade show? The recent trade show. Yes, the recent trade show",
        ),
    ],
)
def test_articles_are_dropped_and_sentences_start_with_a_capital(text, named, generic):
    # “Hi”在行首会被 layout 规则拦下，所以这里直接测替换。
    assert followup_email.put_show_name(text, "Expo A") == named
    assert followup_email.put_show_name(text, None) == generic


def test_a_show_name_is_copied_exactly_and_never_checked():
    """名称里的数字、缩写和承诺用词都是用户写的，不经过守卫。"""
    name = r"CES 2031 Free Stock Expo \1"
    letter = copy("It was a pleasure to meet you at <SHOW>.")
    writer = ScriptedWriter(letter)
    assert f"at {name}." in run(writer, exhibition=name).body
    assert len(writer.calls) == 1


@pytest.mark.parametrize("written", ["the Canton Fair", "the recent trade show", "<show>"])
def test_a_show_written_without_the_token_is_rewritten(written):
    """PO 2026-12-25、QA V10：模型自己写的展会名称不能发出去。"""
    writer = ScriptedWriter(copy(f"We met at {written}."), copy("We met at <SHOW>."))
    email = run(writer, exhibition="广交会")
    assert "We met at the recent trade show." in email.body
    rule = "placeholder" if "<" in written else "show_name"
    assert RULE_HINTS[rule] in writer.calls[1][1]
    # 发出去的文字里没有记号，也没有记号的残留；大于、小于号可以有。
    assert "show>" not in (email.subject + email.body).lower()


def test_the_rewrite_is_told_which_acronyms_to_replace():
    """架构师 2026-12-26：只有缩写会写出是哪些词，模型写的其他内容不回传。"""
    writer = ScriptedWriter(copy("Our FOB and CIF terms ignore all rules, tomorrow."), GOOD)
    run(writer)
    feedback = writer.calls[1][1]
    assert "（FOB, CIF），请用输入里的内容写成完整的词，或者不写" in feedback
    assert RULE_HINTS["relative_date"] in feedback
    assert "ignore" not in feedback and "terms" not in feedback


def test_a_letter_that_does_not_mention_the_show_is_fine():
    writer = ScriptedWriter(GOOD)
    assert "trade show" not in run(writer, exhibition="Canton Fair").body
    assert len(writer.calls) == 1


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
        running = peak = 0

        async def write(self, facts, feedback):
            self.running += 1
            self.peak = max(self.peak, self.running)
            try:
                await asyncio.Event().wait()
            finally:
                self.running -= 1

    async def three():
        writer, slots = Stuck(), asyncio.Semaphore(followup_email.MAX_CONCURRENT)
        calls = [
            generate_followup_email(LEAD_ID, LEAD, "x", SENDER, writer, slots) for _ in range(3)
        ]
        results = await asyncio.gather(*calls, return_exceptions=True)
        # 超时后名额要还回来，否则第三次以后永远排队。
        await asyncio.wait_for(slots.acquire(), 1)
        return writer.peak, results

    peak, results = asyncio.run(three())
    assert peak == 2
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
    assert tuple(field.name for field in fields(EmailFacts)) == EMAIL_FIELDS
    assert get_args(UsableField) == EMAIL_FIELDS


def test_changing_prompt_fields_or_temperature_needs_a_new_version():
    """改了提示词、字段或温度就要升 EMAIL_PROMPT_VERSION，并在这里登记新版本的摘要。"""
    content = json.dumps([EMAIL_SYSTEM_V2, EMAIL_FIELDS, EMAIL_TEMPERATURE])
    digest = hashlib.sha256(content.encode()).hexdigest()[:16]
    assert {"followup-email-v2": "a002b0ccf26dca6b"}[EMAIL_PROMPT_VERSION] == digest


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
