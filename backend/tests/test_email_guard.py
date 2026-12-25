"""EA-10 守卫：邮件里能机械核对的事实必须来自输入。只用虚构数据，不联网。"""

from datetime import date

import pytest

from app.modules.leads.application.email_guard import EmailFacts, violations

FACTS = EmailFacts(
    company="Felsmoor Haushalt",
    product="有机棉帆布袋",
    requirements="需要样品，外箱印客户标志",
    quantity="三款，每款约 2000 个",
    delivery_requirement="6 月底前到港",
    next_action="发报价单",
    follow_up_date=date(2027, 3, 15),
    exhibition_name="the recent trade show",
)
EMPTY = EmailFacts()


def check(text: str, facts: EmailFacts = FACTS, subject: str = "Following up") -> set[str]:
    return set(violations(subject, [text], facts))


@pytest.mark.parametrize(
    "text",
    [
        "Thank you for visiting our booth at the recent trade show.",
        "You are looking for three designs of organic cotton bags, about 2,000 pieces per design.",
        "Two thousand pieces per design should arrive by the end of June.",
        "We will send our quotation by Monday, March 15, 2027.",
        "We will also prepare the samples for Felsmoor Haushalt.",
        "Please feel free to reply with any questions. You may also call us.",
    ],
)
def test_statements_backed_by_the_record_pass(text):
    assert check(text) == set()


@pytest.mark.parametrize(
    ("text", "rule"),
    [
        ("You need 3,000 pieces.", "number"),
        ("You need five designs.", "number"),
        ("Call us on +86 138 0000 0000.", "number"),
        ("Delivery by the end of July.", "month"),
        ("We will write to you on Friday.", "weekday"),
        ("We will write to you tomorrow.", "relative_date"),
        ("We will write to you next week.", "relative_date"),
        ("See www.example.com for details.", "link"),
        ("Write to sales@example.com.", "link"),
        ("Please find our quotation attached.", "attachment"),
        ("The price is in USD.", "price"),
        ("We can offer a discount.", "discount"),
        ("Samples are free.", "free"),
        ("Our bags are certified.", "certification"),
        ("The bags are in stock.", "stock"),
        ("You would be our exclusive partner.", "exclusivity"),
        ("We guarantee the quality.", "guarantee"),
        ("A deposit is required.", "payment"),
        ("We will send our catalogue.", "catalogue"),
        ("We offer FOB terms.", "acronym"),
        ("我们会尽快联系。", "language"),
        ("Dear Klaus,", "layout"),
        ("Best regards,", "layout"),
        ("Regards from [Your Name].", "layout"),
    ],
)
def test_unsupported_statement_is_rejected(text, rule):
    assert rule in check(text)


@pytest.mark.parametrize(
    ("text", "rule"),
    [
        ("We will send samples.", "samples"),
        ("We will send our quotation.", "quotation"),
        ("Our prices are competitive.", "quotation"),
        ("We promise timely delivery.", "lead_time"),
        ("We will ship soon.", "lead_time"),
    ],
)
def test_next_steps_need_a_record(text, rule):
    assert rule in check(text, EMPTY)
    assert rule not in check(text)


def test_subject_is_checked_too():
    assert "number" in check("Thank you for your visit.", subject="Your order of 9000 bags")


@pytest.mark.parametrize(
    ("quantity", "text"),
    [
        ("年量可能 1 万", "About 10,000 pieces per year."),
        ("1.5万件", "About 15,000 pieces."),
        ("两千五百个", "About 2,500 pieces."),
        ("一万五左右", "About 15,000 pieces."),
        ("两千零五个", "About 2,005 pieces."),
        ("十二箱", "About twelve cartons."),
        ("２０００ 个", "About 2000 pieces."),
        ("5k pcs", "About 5,000 pieces."),
    ],
)
def test_number_notations_are_equivalent(quantity, text):
    assert check(text, EmailFacts(quantity=quantity)) == set()


def test_unit_is_part_of_the_number():
    """“2 万”不能放行 2：把 20000 写成 2 是和记录矛盾。"""
    assert "number" in check("You need 2 pieces.", EmailFacts(quantity="2万个"))


def test_names_do_not_back_commercial_claims():
    """公司名里有 Free 不代表记录里写了免费；但邮件里照写公司名没有问题。"""
    facts = EmailFacts(company="Free Stock Trading")
    assert check("It was a pleasure to meet Free Stock Trading.", facts) == set()
    assert "free" in check("The bags are free.", facts)


def test_chinese_company_name_may_appear_verbatim():
    assert check("We enjoyed meeting 虚构贸易.", EmailFacts(company="虚构贸易")) == set()


@pytest.mark.parametrize(
    "text",
    [
        "It was a pleasure to meet you at the Canton Fair.",
        "We met at the Canton trade fair.",
        "We met at the Spring Home Exhibition.",
        "We met at the China Import and Export Fair.",
    ],
)
def test_show_names_missing_from_the_input_are_rejected(text):
    # 其他字段里的中文展会名称也不能翻译。
    facts = EmailFacts(product="棉袋", requirements="广交会上看过样品")
    assert check(text, facts) == {"show_name"}


@pytest.mark.parametrize(
    "text",
    [
        "Following Up After Our Recent Trade Show Meeting",
        "Thank you for visiting us at the recent trade show.",
        "At Canton Fair we talked about cotton bags. The fair was busy.",
        "The Canton Fair gave us a good start. Our Exhibition team will write to you.",
        "We offer a fair comparison. Samples show the fabric.",
    ],
)
def test_the_typed_show_name_and_generic_phrases_pass(text):
    facts = EmailFacts(requirements="样品", exhibition_name="Canton Fair")
    assert check(text, facts) == set()
