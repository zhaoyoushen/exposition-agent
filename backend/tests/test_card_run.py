"""一次整理里口述和名片怎么合到一起（EA-09）：不需要数据库，模型是替身。"""

import asyncio
from datetime import UTC, datetime
from uuid import uuid4

import pytest

from app.modules.leads.application.card_contracts import (
    CARD_PROMPT_VERSION,
    CARD_SCHEMA_VERSION,
    CardExtractionResult,
    dump_card_facts,
    dump_conflicts,
)
from app.modules.leads.application.card_merge import (
    FIELD_LIMIT,
    CardFacts,
    SourceConflict,
    SpokenExtras,
    omitted_notes,
)
from app.modules.leads.application.card_run import plan_card, run_extraction
from app.modules.leads.application.contracts import (
    ExtractionFailed,
    ExtractionInput,
    ExtractionResult,
    LeadFieldsV1,
)
from app.modules.leads.application.processing import Baseline, prepare_input
from app.modules.leads.application.review import draft_view
from app.modules.leads.application.service import _needs_action
from app.shared.domain.errors import Conflict

NOW = datetime(2026, 3, 12, 9, 14, tzinfo=UTC)
CARD = CardFacts(
    company="Nordlicht Haushalt GmbH",
    contact_name="Lena Vogt",
    city="Bremen",
    emails=("lena.vogt@example.com",),
)


def fields(**values) -> dict:
    return {**dict.fromkeys(LeadFieldsV1.model_fields), **values}


def record(sequence: int, content: str, kind: str = "voice") -> dict:
    return {
        "id": uuid4(),
        "sequence": sequence,
        "content": content,
        "capture_kind": kind,
        "recorded_at": NOW,
        "captured_at": NOW,
    }


VOICE = record(1, "莱娜，汉堡，要 500 个收纳盒")
PHOTO = record(2, "Lena Vogt\nNordlicht Haushalt GmbH\nBremen", "card")


class Models:
    """记下每次调用；``spoken`` 是口述提取的结果，``card`` 是名片提取的结果。"""

    model_id, prompt_version = "spoken-model", "lead-extraction-v1"

    def __init__(self, spoken=None, card=CARD, card_error=None, changed=None, extras=None):
        self.spoken, self.card, self.card_error = spoken or fields(), card, card_error
        self.changed, self.extras = changed, extras or SpokenExtras()
        self.seen: list = []

    async def extract(self, source):
        self.seen.append(source)
        result = LeadFieldsV1.model_validate(self.spoken)
        return ExtractionResult(result, self.model_id, {"total_tokens": 10}, 1, self.changed)

    async def extract_card(self, source):
        self.seen.append(source)
        if self.card_error:
            raise ExtractionFailed(self.card_error, calls=2, token_usage={"total_tokens": 5})
        return CardExtractionResult(
            self.card, self.extras, frozenset(), "card-model", {"total_tokens": 5}, 1
        )


def source(baseline=None) -> ExtractionInput:
    return ExtractionInput("口述", NOW, "Europe/Berlin", "虚构展会", "", "", baseline)


def run(models, plan, baseline=None):
    return asyncio.run(run_extraction(models, source(baseline), plan))


def test_voice_and_card_use_two_calls_and_report_the_conflict():
    models = Models(fields(contact_name="Lena", city="汉堡", quantity="500 个"))
    result = run(models, plan_card([VOICE, PHOTO], None, None))
    assert result.fields["city"] == "Bremen" and result.fields["quantity"] == "500 个"
    assert result.conflicts == (SourceConflict("city", "city", "Bremen", "汉堡", "card"),)
    assert result.card_facts == CARD
    assert (result.model_id, result.calls, result.token_usage) == (
        "spoken-model",
        2,
        {"total_tokens": 15},
    )
    card_input = models.seen[1]
    assert card_input.card_text == PHOTO["content"]
    assert card_input.spoken_text == VOICE["content"]
    assert card_input.spoken_values["city"] == "汉堡"


def test_a_card_alone_costs_one_call_and_keeps_existing_data():
    models = Models()
    baseline = fields(city="汉堡", quantity="500 个")
    result = run(models, plan_card([PHOTO], None, None), baseline)
    assert len(models.seen) == 1 and result.calls == 1 and result.model_id == "card-model"
    assert result.fields["quantity"] == "500 个" and result.fields["company"] == CARD.company
    assert [item.field for item in result.conflicts] == ["city"]
    assert run(models, plan_card([PHOTO], None, None)).fields["contact_name"] == "Lena Vogt"


def test_card_failure_fails_the_run_with_both_calls_counted():
    with pytest.raises(ExtractionFailed) as caught:
        run(Models(card_error="PROVIDER_UNAVAILABLE"), plan_card([VOICE, PHOTO], None, None))
    assert caught.value.code == "PROVIDER_UNAVAILABLE"
    assert caught.value.calls == 3 and caught.value.token_usage == {"total_tokens": 15}


def test_invalid_change_list_is_still_an_invalid_model_output():
    with pytest.raises(ExtractionFailed) as caught:
        run(Models(changed=None), plan_card([VOICE], None, None), fields(city="汉堡"))
    assert caught.value.code == "INVALID_MODEL_OUTPUT" and caught.value.calls == 1


def test_later_speech_is_compared_with_the_earlier_card_without_a_card_call():
    base = {"card_facts": dump_card_facts(CARD)}
    baseline = fields(city="Bremen", company=CARD.company)
    models = Models(fields(city="Hamburg"), changed=("city",))
    result = run(models, plan_card([VOICE], base, None), baseline)
    assert len(models.seen) == 1
    assert result.fields["city"] == "Bremen"
    assert result.conflicts == (SourceConflict("city", "city", "Bremen", "Hamburg", "card"),)
    assert result.card_facts == CARD  # 继续带到新草稿


def test_second_card_replaces_the_first_and_speech_is_still_reported():
    """新名片写了公司、没写城市：公司和口述比，城市仍由旧名片保护。"""
    base = {"card_facts": dump_card_facts(CARD)}
    baseline = fields(company=CARD.company, city="Bremen")
    second = CardFacts(company="Nordlicht Export AG")
    models = Models(
        fields(company="Sudwind", city="Kiel"), card=second, changed=("company", "city")
    )
    result = run(models, plan_card([VOICE, PHOTO], base, None), baseline)
    assert {(c.field, c.card, c.spoken) for c in result.conflicts} == {
        ("company", "Nordlicht Export AG", "Sudwind"),
        ("city", "Bremen", "Kiel"),
    }
    assert result.card_facts.company == "Nordlicht Export AG"
    assert result.card_facts.city == "Bremen"


def test_open_conflicts_follow_the_pending_draft():
    old = SourceConflict("city", "city", "Bremen", "Hamburg", "card")
    pending = {"card_facts": dump_card_facts(CARD), "source_conflicts": dump_conflicts((old,))}
    baseline = fields(city="Bremen")
    models = Models(fields(quantity="800 个"), changed=("quantity",))
    assert run(models, plan_card([VOICE], pending, pending), baseline).conflicts == (old,)
    # 基线是已确认的草稿：名片的值照带，旧冲突不再带。
    assert run(models, plan_card([VOICE], pending, None), baseline).conflicts == ()


def test_without_any_card_the_result_is_the_plain_extraction():
    result = run(Models(fields(city="汉堡")), plan_card([VOICE], None, None))
    assert result.fields == fields(city="汉堡")
    assert result.card_facts is None and result.conflicts == ()


# ---- 登记运行时的输入 ----


class Repo:
    def __init__(self, stores: bool):
        self.stores_card_facts = stores

    async def exhibition(self, _):
        return {"timezone": "Europe/Berlin", "name": "虚构展会"}

    async def team_context(self):
        return {"company_background": "", "product_glossary": ""}

    async def messages(self, *_, **__):
        return []

    async def count_before(self, *_):
        return 0

    async def summary(self, _):
        return None

    async def summary_messages(self, *_):
        return []


def prepare(inputs, stores=True, draft=None):
    lead = {"conversation_id": uuid4(), "exhibition_id": uuid4(), "confirmed_data": None}
    baseline = Baseline(None, frozenset(), frozenset(), draft)
    return asyncio.run(prepare_input(Repo(stores), lead, inputs, baseline, Models()))


def test_card_text_is_kept_out_of_the_spoken_content_and_versions_are_recorded():
    prepared = prepare([VOICE, PHOTO])
    assert prepared.source.content == VOICE["content"]
    assert prepared.prompt_version == "lead-extraction-v1"
    assert prepared.card_versions() == {
        "card_prompt_version": CARD_PROMPT_VERSION,
        "card_schema_version": CARD_SCHEMA_VERSION,
    }
    assert prepare([VOICE]).card_versions() == {}


def test_a_card_only_run_is_recorded_with_the_card_prompt():
    prepared = prepare([PHOTO])
    assert (prepared.prompt_version, prepared.schema_version) == (
        CARD_PROMPT_VERSION,
        CARD_SCHEMA_VERSION,
    )


def test_without_the_two_columns_a_card_is_an_ordinary_record():
    """tb0012 之前：不能存冲突项，就不产生冲突项，名片文字照旧一起整理。"""
    prepared = prepare([VOICE, PHOTO], stores=False)
    assert PHOTO["content"] in prepared.source.content and not prepared.card.card_text


def test_invalid_stored_card_data_fails_before_any_model_call():
    with pytest.raises(Conflict) as caught:
        prepare([VOICE], draft={"card_facts": {"company": 1}})
    assert caught.value.code == "STORED_DATA_INVALID"


# ---- 草稿响应、待处理的计数 ----


class Actor:
    def can_act_for(self, _):
        return True


def test_draft_response_has_conflicts_and_omitted_notes_but_not_the_card_values():
    card = CardFacts(address="Musterstrasse 1", website="www.example.com", job_title="Buyer")
    conflict = SourceConflict("city", "city", "Bremen", "Hamburg", "card")
    full = "职位：Buyer\n" + "字" * (FIELD_LIMIT - 12)
    draft = {
        "status": "pending",
        "confirmer_id": None,
        "ai_candidate_data": fields(notes=full),
        "card_facts": dump_card_facts(card),
        "source_conflicts": dump_conflicts((conflict,)),
    }
    view = draft_view(Actor(), draft, {})
    assert "card_facts" not in view
    assert view["source_conflicts"] == dump_conflicts((conflict,))
    assert view["omitted_notes"] == ["address", "website"]
    # 备注放得下、只是没有这一行（用户以前删掉了）：不算放不下。
    assert omitted_notes("短备注", card) == []
    plain = draft_view(Actor(), {"status": "pending", "confirmer_id": None}, {})
    assert plain["source_conflicts"] == [] and plain["omitted_notes"] == []


def test_a_group_counts_once():
    group = uuid4()
    review = [
        {"id": uuid4(), "capture_group_id": group},
        {"id": uuid4(), "capture_group_id": group},
        {"id": uuid4(), "capture_group_id": None},
        {"id": uuid4(), "capture_group_id": None},
    ]
    assert _needs_action({"retry": [], "review": review, "confirm": []}) == 3
