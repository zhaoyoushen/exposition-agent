"""名片和口述的合并规则（EA-09，PO 验收）：纯函数，不调用模型、不用数据库。数据都是虚构的。"""

import pytest

from app.modules.leads.application.card_merge import (
    CardFacts,
    SourceConflict,
    SpokenExtras,
    carry_conflicts,
    grounded_card,
    keep_card,
    merge_card,
)
from app.modules.leads.application.contracts import LeadFieldsV1

CARD = CardFacts(
    company="Nordlicht Haushalt GmbH",
    contact_name="Lena Vogt",
    country="Germany",
    city="Bremen",
    emails=("lena.vogt@example.com",),
    phones=("+49 421 000 1111",),
    job_title="Head of Purchasing",
    address="Musterstrasse 1, 28195 Bremen",
    website="www.example.com",
)


def fields(**values):
    return {**dict.fromkeys(LeadFieldsV1.model_fields), **values}


def only(result):
    assert len(result.conflicts) == 1, result.conflicts
    return result.conflicts[0]


def assert_defaults_visible(result):
    """界面靠“把默认值换成另一个值”来改选，所以默认值必须原样出现在目标字段里。"""
    for item in result.conflicts:
        shown = item.card if item.default == "card" else item.spoken
        assert shown in result.fields[item.target]


def test_card_only_fills_fields_and_notes_without_conflicts():
    result = merge_card(fields(), CARD)
    assert result.conflicts == () and result.omitted == ()
    assert result.fields["company"] == "Nordlicht Haushalt GmbH"
    assert result.fields["contact_name"] == "Lena Vogt"
    assert result.fields["country"] == "Germany"
    assert result.fields["city"] == "Bremen"
    assert result.fields["contact_details"] == "lena.vogt@example.com；+49 421 000 1111"
    assert result.fields["notes"].splitlines() == [
        "职位：Head of Purchasing",
        "地址：Musterstrasse 1, 28195 Bremen",
        "网站：www.example.com",
    ]
    LeadFieldsV1.model_validate(result.fields)


@pytest.mark.parametrize(
    "name,spoken",
    [
        ("company", "Südwind AG"),
        ("contact_name", "Hanna Weiss"),
        ("country", "Austria"),
        ("city", "Hamburg"),
    ],
)
def test_card_wins_identity_fields_and_the_difference_is_reported(name, spoken):
    result = merge_card(fields(**{name: spoken}), CARD)
    assert result.fields[name] == getattr(CARD, name)
    assert only(result) == SourceConflict(name, name, getattr(CARD, name), spoken, "card")


@pytest.mark.parametrize(
    "name,spoken",
    [
        ("company", "nordlicht haushalt gmbh"),
        ("company", "Nordlicht"),
        ("contact_name", "Lena"),
        ("city", "ＢＲＥＭＥＮ "),
    ],
)
def test_same_or_shorter_writing_is_not_a_conflict(name, spoken):
    result = merge_card(fields(**{name: spoken}), CARD)
    assert result.conflicts == ()
    assert result.fields[name] == getattr(CARD, name)


def test_shorter_place_names_and_longer_spoken_names_are_still_conflicts():
    """“York”不是“New York”；口述比名片更完整时也要提示，否则多出来的内容会悄悄丢掉。"""
    card = CardFacts(city="New York", company="Nordlicht")
    result = merge_card(fields(city="York", company="Nordlicht Haushalt"), card)
    assert {item.field for item in result.conflicts} == {"city", "company"}


def test_chinese_short_company_name_and_accents():
    card = CardFacts(company="诺德家居有限公司", city="München")
    assert merge_card(fields(company="诺德家居", city="Munchen"), card).conflicts == ()


def test_same_fields_suppresses_translations_but_never_email_or_phone():
    spoken = fields(city="不莱梅", contact_details="other@example.com，0421 999 8888")
    result = merge_card(spoken, CARD, same_fields=frozenset({"city", "email", "phone"}))
    assert result.fields["city"] == "Bremen"
    assert {item.field for item in result.conflicts} == {"email", "phone"}


def test_same_fields_only_applies_to_the_four_identity_fields():
    card = CardFacts(job_title="Purchasing", needs={"product": "Tote bags"})
    result = merge_card(
        fields(product="帆布袋"),
        card,
        spoken=SpokenExtras(job_title="采购"),
        same_fields=frozenset({"product", "job_title"}),
    )
    assert {item.field for item in result.conflicts} == {"product", "job_title"}


def test_card_contacts_must_appear_in_the_recognised_text():
    text = "Lena Vogt\nLena.Vogt @example.com\nTel +49 (421) 000-1111\nwww.example.com"
    card = CardFacts(
        contact_name="Lena Vogt",
        emails=("lena.vogt@example.com", "spoken@other.example"),
        phones=("+49 421 0001111", "0170 5556666", "-"),
        address="Musterstrasse 1，spoken@other.example",
        website="www.example.com",
        needs={"product": "袋子 0170 5556666", "business_type": "进口商"},
    )
    checked, dropped = grounded_card(card, text)
    assert dropped == 5
    assert checked.emails == ("lena.vogt@example.com",)
    assert checked.phones == ("+49 421 0001111",)
    assert checked.address is None and checked.website == "www.example.com"
    assert checked.needs == {"business_type": "进口商"} and checked.contact_name == "Lena Vogt"


def test_email_conflict_replaces_in_place_and_keeps_other_channels():
    result = merge_card(
        fields(contact_details="邮箱lena@other.example，WhatsApp +49 170 5556666，微信 lena_v"),
        CARD,
    )
    assert result.fields["contact_details"] == (
        "邮箱lena.vogt@example.com，微信 lena_v；+49 421 000 1111"
    )
    assert "WhatsApp：+49 170 5556666" in result.fields["notes"].splitlines()
    assert only(result) == SourceConflict(
        "email", "contact_details", "lena.vogt@example.com", "lena@other.example", "card"
    )


@pytest.mark.parametrize(
    "spoken", ["0421 0001111", "+49 (0)421 000-1111", "0049 421 0001111", "电话4210001111"]
)
def test_phone_formats_are_compared_by_digits(spoken):
    result = merge_card(fields(contact_details=spoken), CARD)
    assert result.conflicts == ()
    assert result.fields["contact_details"] == f"{spoken}；lena.vogt@example.com"


def test_phone_conflict_with_several_spoken_numbers():
    result = merge_card(fields(contact_details="电话 0421 9998888，手机 0170 1234567"), CARD)
    conflict = only(result)
    assert conflict.card == "+49 421 000 1111"
    assert conflict.spoken == "0421 9998888 / 0170 1234567"
    assert result.fields["contact_details"] == "电话 +49 421 000 1111；lena.vogt@example.com"
    assert_defaults_visible(result)


def test_whatsapp_equal_to_the_card_phone_is_kept_once():
    result = merge_card(fields(contact_details="WhatsApp 0421 0001111"), CARD)
    assert result.conflicts == ()
    assert result.fields["contact_details"] == "WhatsApp 0421 0001111；lena.vogt@example.com"
    assert "WhatsApp" not in result.fields["notes"]


def test_whatsapp_stays_in_contacts_without_a_card_phone_or_room_in_notes():
    """资料没有 WhatsApp 字段（PO 2026-12-25：写进备注）；备注放不下时留在原处，不丢号码。"""
    spoken = "WhatsApp +49 170 5556666"
    no_phone = merge_card(fields(contact_details=spoken), CardFacts(city="Bremen"))
    assert no_phone.fields["contact_details"] == spoken
    full = merge_card(fields(contact_details=spoken, notes="备" * 1995), CARD)
    assert spoken in full.fields["contact_details"]


def test_second_whatsapp_number_is_added_not_replaced():
    result = merge_card(
        fields(contact_details="WhatsApp 0170 5556666", notes="WhatsApp：0160 1112222"), CARD
    )
    assert "WhatsApp：0160 1112222、0170 5556666" in result.fields["notes"].splitlines()


def test_one_matching_phone_means_the_other_is_additional():
    result = merge_card(fields(contact_details="0421 0001111 / 0170 1234567"), CARD)
    assert result.conflicts == ()
    assert "0170 1234567" in result.fields["contact_details"]


def test_digits_inside_an_email_are_not_a_phone():
    card = CardFacts(phones=("+49 421 000 1111",))
    result = merge_card(fields(contact_details="lena12345678@example.com"), card)
    assert result.conflicts == ()


def test_spoken_needs_win_and_card_only_fills_gaps():
    card = CardFacts(needs={"business_type": "Importer", "product": "Baskets"})
    result = merge_card(fields(business_type="连锁超市", quantity="500 个"), card)
    assert result.fields["business_type"] == "连锁超市"
    assert result.fields["product"] == "Baskets"
    assert result.fields["quantity"] == "500 个"
    assert only(result) == SourceConflict(
        "business_type", "business_type", "Importer", "连锁超市", "spoken"
    )


def test_needs_reject_fields_that_are_not_needs():
    with pytest.raises(ValueError):
        merge_card(fields(), CardFacts(needs={"company": "X"}))


def test_target_market_goes_to_notes_and_does_not_conflict_with_country():
    result = merge_card(
        fields(notes="喜欢浅色"), CARD, spoken=SpokenExtras(target_markets=("波兰", "捷克"))
    )
    assert result.conflicts == ()
    assert result.fields["country"] == "Germany"
    assert result.fields["notes"].splitlines()[0] == "喜欢浅色"
    assert "目标市场：波兰、捷克" in result.fields["notes"].splitlines()


def test_job_title_conflict_points_at_notes():
    result = merge_card(fields(), CARD, spoken=SpokenExtras(job_title="老板"))
    assert only(result) == SourceConflict(
        "job_title", "notes", "Head of Purchasing", "老板", "card"
    )
    assert_defaults_visible(result)


def test_spoken_job_title_is_kept_when_the_card_has_none():
    result = merge_card(fields(), CardFacts(), spoken=SpokenExtras(job_title="采购经理"))
    assert result.fields["notes"] == "职位：采购经理"
    assert result.conflicts == ()


def test_merging_the_same_card_twice_changes_nothing():
    first = merge_card(fields(city="Hamburg"), CARD, spoken=SpokenExtras(target_markets=("波兰",)))
    again = merge_card(first.fields, CARD, spoken=SpokenExtras(target_markets=("波兰",)))
    assert again.fields == first.fields
    assert again.conflicts == ()


def test_full_notes_or_contacts_never_exceed_the_field_limit():
    """放不下的内容不写并列出来；已有文字一个字都不动，整理也不会因此失败。"""
    notes, contacts = "备" * 1995, "微" * 1995
    result = merge_card(fields(notes=notes, contact_details=contacts), CARD)
    assert result.fields["notes"] == notes
    assert result.fields["contact_details"] == contacts
    assert set(result.omitted) == {"email", "phone", "job_title", "address", "website"}
    LeadFieldsV1.model_validate(result.fields)


def test_input_is_not_modified():
    base = fields(city="Hamburg")
    merge_card(base, CARD)
    assert base == fields(city="Hamburg")


# ---- 先拍名片，后补口述 ----


def test_later_speech_cannot_silently_replace_a_card_value():
    baseline = merge_card(fields(), CARD).fields
    proposed = {**baseline, "city": "Hamburg", "quantity": "500 个"}
    result = keep_card(baseline, proposed, CARD)
    assert result.fields["city"] == "Bremen"
    assert result.fields["quantity"] == "500 个"
    assert only(result) == SourceConflict("city", "city", "Bremen", "Hamburg", "card")


def test_value_the_user_already_changed_is_not_brought_back():
    """用户把名片的城市改成了 Hamburg：之后的口述照常更新，不再拿名片出来比。"""
    baseline = {**merge_card(fields(), CARD).fields, "city": "Hamburg"}
    result = keep_card(baseline, {**baseline, "city": "Kiel"}, CARD)
    assert result.fields["city"] == "Kiel"
    assert result.conflicts == ()


def test_explicit_clearing_is_respected():
    baseline = merge_card(fields(), CARD).fields
    proposed = {**baseline, "city": None, "contact_details": None, "notes": None}
    result = keep_card(baseline, proposed, CARD)
    assert result.fields == proposed
    assert result.conflicts == ()


def test_later_phone_does_not_drop_the_card_email():
    baseline = merge_card(fields(), CARD).fields
    result = keep_card(baseline, {**baseline, "contact_details": "0170 1234567"}, CARD)
    assert only(result).field == "phone"
    assert "+49 421 000 1111" in result.fields["contact_details"]
    assert "lena.vogt@example.com" in result.fields["contact_details"]


# ---- 没处理的冲突带到新草稿 ----


def test_unresolved_conflicts_are_carried_until_the_value_changes():
    first = merge_card(fields(city="Hamburg", contact_details="0421 9998888"), CARD)
    assert {item.field for item in first.conflicts} == {"city", "phone"}
    assert carry_conflicts(first.conflicts, first.fields, ()) == first.conflicts
    # 用户改选了口述的城市：这一项不再出现。
    chosen = {**first.fields, "city": "Hamburg"}
    assert [item.field for item in carry_conflicts(first.conflicts, chosen, ())] == ["phone"]


def test_a_new_conflict_replaces_the_old_one_for_the_same_field():
    old = SourceConflict("city", "city", "Bremen", "Hamburg", "card")
    new = SourceConflict("city", "city", "Bremen", "Kiel", "card")
    assert carry_conflicts((old,), fields(city="Bremen"), (new,)) == (new,)
