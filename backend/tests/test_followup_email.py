"""EA-10 邮件生成服务：输入只含已确认的允许字段，称呼、落款和占位符由程序拼。

``ScriptedWriter`` 是模型替身，按顺序返回预先写好的结果并记下收到的输入；不代表真实模型质量。
"""

import asyncio
from dataclasses import asdict

import pytest
from pydantic import ValidationError

from app.modules.leads.application.contracts import LeadFieldsV1
from app.modules.leads.application.followup_email import (
    EmailCopyV1,
    EmailWriteFailed,
    Sender,
    write_followup_email,
)
from app.shared.domain.errors import Conflict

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


class ScriptedWriter:
    def __init__(self, *results):
        self.results, self.calls = list(results), []

    async def write(self, facts, feedback):
        self.calls.append((facts, feedback))
        result = self.results.pop(0)
        if isinstance(result, Exception):
            raise result
        return result


def run(writer, lead=LEAD, sender=SENDER, exhibition="虚构展"):
    return asyncio.run(write_followup_email(lead, exhibition, sender, writer))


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
        ("广交会", "the recent trade show"),
        ("2027 广交会 Canton Fair", "the recent trade show"),
        ("2027", "the recent trade show"),
        (" ", "the recent trade show"),
    ],
)
def test_exhibition_name_is_never_left_for_the_model_to_translate(name, given):
    writer = ScriptedWriter(GOOD)
    run(writer, exhibition=name)
    assert writer.calls[0][0].exhibition_name == given


def test_english_exhibition_name_may_appear_in_the_letter():
    letter = copy("It was a pleasure to meet you at CES 2031 Free Stock Expo.")
    assert "CES 2031" in run(ScriptedWriter(letter), exhibition="CES 2031 Free Stock Expo").body


def test_missing_sender_and_email_become_placeholders():
    lead = {**LEAD, "contact_details": "WhatsApp only"}
    email = run(ScriptedWriter(GOOD), lead, Sender(name=" ", company="", signature=""))
    assert email.to == "[Customer Email]"
    assert email.body.endswith("Best regards,\n[Your Name]\n[Your Company]\n[Your Signature]")
    assert email.placeholders == (
        "[Customer Email]",
        "[Your Name]",
        "[Your Company]",
        "[Your Signature]",
    )


def test_only_the_missing_sender_item_is_a_placeholder():
    email = run(ScriptedWriter(GOOD), sender=Sender("Amy Wang", "", "Sales"))
    assert email.placeholders == ("[Your Company]",)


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
    with pytest.raises(EmailWriteFailed) as error:
        run(writer)
    assert error.value.code == "EMAIL_UNSUPPORTED_FACTS"
    assert len(writer.calls) == 2


def test_malformed_output_is_retried_once():
    malformed = EmailWriteFailed("INVALID_MODEL_OUTPUT")
    assert run(ScriptedWriter(malformed, GOOD)).subject
    with pytest.raises(EmailWriteFailed) as error:
        run(ScriptedWriter(malformed, malformed))
    assert error.value.code == "INVALID_MODEL_OUTPUT"


def test_provider_failure_is_not_retried():
    writer = ScriptedWriter(EmailWriteFailed("PROVIDER_UNAVAILABLE"), GOOD)
    with pytest.raises(EmailWriteFailed):
        run(writer)
    assert len(writer.calls) == 1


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
