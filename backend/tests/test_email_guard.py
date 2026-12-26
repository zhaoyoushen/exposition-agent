"""EA-10 守卫：邮件里能机械核对的事实必须来自输入。只用虚构数据，不联网。"""

from datetime import date

import pytest

from app.modules.leads.application.email_guard import (
    RULE_HINTS,
    EmailFacts,
    rewrite_hints,
    violations,
)

FACTS = EmailFacts(
    company="Felsmoor Haushalt",
    product="有机棉帆布袋",
    requirements="需要样品，外箱印客户标志",
    quantity="三款，每款约 2000 个",
    delivery_requirement="6 月底前到港",
    next_action="发报价单",
    follow_up_date=date(2027, 3, 15),
)
EMPTY = EmailFacts()


def check(text: str, facts: EmailFacts = FACTS, subject: str = "Following up") -> set[str]:
    return set(violations(subject, [text], facts))


@pytest.mark.parametrize(
    "text",
    [
        "Thank you for visiting our booth at <SHOW>.",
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


PLAIN = EmailFacts(product="玻璃瓶", next_action="寄样品，报价格")


@pytest.mark.parametrize(
    "text",
    [
        "We met at the home and gift fair in Shenzhen.",
        "It was a pleasure to meet you at the fair.",
        "We met at the Shenzhen Gift Fair.",
        "We met at the Canton Fair and discussed bags.",
        "Thank you for visiting the Sample Home Gift Show.",
        "Thank you for your time at the recent expo.",
        "Good luck with your exhibition.",
        "It was a pleasure to meet you at the trade show.",
        "The fair where we met was busy.",
        "It was good to see you at the gift fair during our visit.",
        "We spoke at the gift fair after lunch.",
        "These are the bottles you know from the gift fair from our booth.",
        # 逗号、破折号这类弱分隔：前面是名词就算（架构师 2026-12-25）。
        "We met at the Shenzhen Gift Fair - it was busy.",
        "It was good to be at the home and gift fair, where we met.",
        "It was good to see you at the fair.",
        "We met at a fair in Shenzhen.",
        "Messe days are long.",
    ],
)
def test_a_show_written_out_instead_of_the_token_is_rejected(text):
    assert check(text, PLAIN) == {"show_name"}


@pytest.mark.parametrize(
    "text",
    [
        "We can show you our samples.",
        "The size is as shown below.",
        "In the video we will show each bottle.",
        "You are welcome in our showroom.",
        "We offer a fair price.",
        "Our prices are fair and reasonable.",
        "Our prices are reasonable and fair.",
        "To be fair, the bottles are heavy.",
        "We hope that sounds fair.",
        "That's fair.",
        "It isn't fair to ask for that.",
        "It isn’t fair.",
        "We carry our fair share of the work.",
        "We will write to you after Golden Week.",
        "Our fair-trade bottles are popular.",
        # 架构师 2026-12-25：fair 前面紧挨着一个词才算，逗号后面和句首不算。
        "Our pricing is honest, fair, and transparent.",
        "Fair enough.",
        "Fair, as always.",
        "That is more than fair.",
        "That is entirely fair.",
        "It was really fair of you.",
        "That is a really fair offer.",
        "That is so fair.",
        "It is all fair.",
        "That seems too fair, pretty fair.",
        "We offer a fair after-sales policy.",
        "That seems fair after all.",
        "It is only fair from our side.",
        "The bottles are blue, as the photos show.",
        # 弱分隔前面是冠词、our 这类词时，fair 是形容词或没有名字的 the fair。
        "This is a fair - and final - offer.",
        "This is a fair — and final — offer.",
        "We offer a fair, competitive price.",
        "You can count on our fair, transparent pricing.",
        "At the fair, we discussed your packaging.",
        "Our service is fair | reasonable | fast.",
        "Show me the bottle you like. We Show samples.",
        "It was a pleasure to meet you at <SHOW> and at our booth.",
    ],
)
def test_ordinary_uses_of_show_fair_and_week_pass(text):
    assert check(text, PLAIN) == set()


@pytest.mark.parametrize(
    "text",
    [
        "It was a pleasure to meet you at the July fair.",
        "We met at the family fair.",
        "We met at the Italy fair in Milan.",
        "We met at the monthly fair in Guangzhou.",
        "We met at the supply fair.",
    ],
)
def test_words_that_only_end_in_ly_do_not_make_fair_an_adjective(text):
    """架构师 2026-12-25：副词用固定名单，不按 ly 结尾判断。"""
    assert "show_name" in check(text, PLAIN)


@pytest.mark.parametrize(
    "adverb",
    "really entirely perfectly completely totally fairly truly absolutely extremely reasonably "
    "equally certainly definitely particularly especially simply clearly honestly generally "
    "relatively always".split(),
)
def test_listed_adverbs_make_fair_an_adjective(adverb):
    assert check(f"That is {adverb} fair.", PLAIN) == set()


@pytest.mark.parametrize("text", ["We will write next week.", "We will write this week."])
def test_next_week_is_not_a_show(text):
    """相对日期由 relative_date 拦（PO 2026-12-25：不改），不是展会规则。"""
    assert check(text, PLAIN) == {"relative_date"}


@pytest.mark.parametrize(
    ("subject", "rules"),
    [
        ("A Fair Price for Your Bottle Order", set()),
        ("We Will Show You Our Bottles", set()),
        ("Bottles From the Gift Fair", {"show_name"}),
        ("After the Shenzhen Expo", {"show_name"}),
        ("We Will Show You Our Samples", set()),
        ("Quotation for Bottles from Our Factory", set()),
        ("Follow-Up from the Family Fair", {"show_name"}),
        # 已知限制：主题每个词都大写时，Show 和中间的 Fair 分不清是不是名称。
        ("Bottles From the Sample Gift Show", set()),
        ("Family Show Follow-Up", set()),
        ("Shenzhen Gift Fair Follow-up", set()),
        ("Shenzhen Gift Fair and Your Bottles", set()),
        # 连字符（两边有空格）、破折号和竖线隔开主题的两部分，和冒号一样。
        ("Shenzhen Gift Fair: Glass Bottles", {"show_name"}),
        ("Shenzhen Gift Fair - Glass Bottles", {"show_name"}),
        ("Shenzhen Gift Fair – Glass Bottles", {"show_name"}),
        ("Shenzhen Gift Fair | Glass Bottles", {"show_name"}),
        ("Shenzhen Gift Fair after Our Booth", {"show_name"}),
        ("A Fair After-Sales Policy", set()),
        ("Fair-Trade Glass Bottles", set()),
    ],
)
def test_show_words_in_a_title_case_subject(subject, rules):
    assert check("Thank you.", PLAIN, subject) == rules


@pytest.mark.parametrize(
    "subject",
    [
        "It was great to meet you at the Family Fair",
        "Nice meeting you at our Family Show",
        "Following up after the July Fair in Guangzhou",
        "Samples we discussed at the Family Show last month",
        "Great meeting you at the Shenzhen Gift Fair",
        "Great meeting you at the Sample Gift Show",
        "Glass bottles from the Gift Fair booth",
        "Our eco-friendly Gift Show bottles",
    ],
)
def test_a_sentence_case_subject_follows_the_paragraph_rules(subject):
    """QA EA-QA-30：普通句子写法的主题里，大写的 Fair 和 Show 就是名称。"""
    assert "show_name" in check("Thank you.", PLAIN, subject)


@pytest.mark.parametrize(
    "subject",
    [
        "A fair price for your bottle order",
        "What we can show you next",
        "Show me the bottle you like",
    ],
)
def test_ordinary_show_words_in_a_sentence_case_subject_pass(subject):
    assert check("Thank you.", PLAIN, subject) == set()


def test_the_only_fair_is_a_known_limit():
    """only、all 这类词留在名单里：“It is only fair.”是常用句子（架构师 2026-12-25）。"""
    assert check("It is only fair.", PLAIN) == set()
    assert check("It was the only fair.", PLAIN) == set()


@pytest.mark.parametrize("text", ["We met at our family show.", "We met at the gift show."])
def test_lowercase_show_is_a_known_limit(text):
    """小写的 show 从不算：“as the photos show.”要能通过（架构师 2026-12-25）。"""
    assert check(text, PLAIN) == set()
    assert check("Thank you.", PLAIN, text) == set()


@pytest.mark.parametrize(
    "word", ["Week", "Market", "Festival", "Summit", "Convention", "Conference", "Forum"]
)
def test_made_up_names_with_other_event_words_are_a_known_limit(word):
    text = f"We met at the Shenzhen Home Gift {word}"
    assert check(text, PLAIN) == set()
    assert check("Thank you.", PLAIN, text) == set()


@pytest.mark.parametrize("product", ["展会用展示架", "exhibition stands", "Trade Show banners"])
def test_sellers_of_show_equipment_can_still_get_a_draft(product):
    facts = EmailFacts(product=product)
    assert check("Our stands suit every exhibition and trade fair.", facts) == set()


def test_shower_products_are_not_show_equipment():
    assert check("We met at the expo.", EmailFacts(product="shower curtain")) == {"show_name"}


@pytest.mark.parametrize(
    "token",
    ["<show>", "< SHOW >", "</SHOW>", "<SHOW_NAME>", "&lt;SHOW&gt;", "＜SHOW＞", "<SHOW", "SHOW"],
)
def test_a_garbled_token_is_rejected(token):
    # 产品里有 shower：缩写规则会把 SHOW 当成输入里有的，所以占位符规则自己要查。
    assert "placeholder" in check(f"We met at {token}.", EmailFacts(product="shower curtain"))
    assert "placeholder" in check("Thank you.", PLAIN, f"After {token}")


@pytest.mark.parametrize(
    "text", ["The thickness is > 2 mm.", "Moisture < 0.5% is fine.", "You need >= 500 pcs."]
)
def test_comparison_signs_are_not_a_garbled_token(text):
    """架构师 2026-12-25：客户的要求可以写成大于、小于，和展会记号无关。"""
    facts = EmailFacts(requirements="壁厚>2 mm，含水率<0.5%", quantity=">=500 个")
    assert check(text, facts) == set()


def test_a_bar_after_a_made_up_fair_counts():
    # 展位号不在输入里，所以数字规则也会报。
    assert check("the gift fair | booth 12", PLAIN) == {"show_name", "number"}


@pytest.mark.parametrize(
    "token", ["<TRADE SHOW>", "<the show>", "<EXPO>", "<b>", "<SHOW_NAME", "<shows>"]
)
def test_other_tag_like_remnants_are_rejected(token):
    assert "placeholder" in check(f"We met at {token}.", PLAIN)
    assert "placeholder" in check("Thank you.", PLAIN, f"After {token}")


@pytest.mark.parametrize("token", ["<<SHOW>>", "<SHOW>>", "<<SHOW>", "< <SHOW> >", "＜<SHOW>"])
def test_a_remnant_next_to_an_exact_token_is_rejected(token):
    """换成名称以后会留下多余的尖括号。"""
    assert "placeholder" in check(f"We met at {token}.", PLAIN)
    assert "placeholder" in check("Thank you.", PLAIN, f"Meeting at {token}")


@pytest.mark.parametrize("text", ["We met at <SHOW>.", "At <SHOW>, we met.", "We met (<SHOW>)."])
def test_an_exact_token_passes(text):
    assert check(text, PLAIN) == set()
    assert check("Thank you.", PLAIN, text) == set()


@pytest.mark.parametrize(
    "text",
    [
        "Option A < B in cost.",
        "You need a price < USD 5.",
        "You need a price <USD 5.",
        "You need a lead time < two weeks.",
        # show 后面还有字母，是别的词。
        "The cost is < shower heads.",
        "It is < two mm as shown, and weight > two kg.",
    ],
)
def test_a_comparison_with_a_word_is_not_a_garbled_token(text):
    facts = EmailFacts(requirements="价格<USD 5", delivery_requirement="两周内交货")
    assert check(text, facts) == set()


USD_RECORD, CNY_RECORD, EUR_RECORD = "单价低于 5 美元", "单价 5 元", "单价 5 欧元"


@pytest.mark.parametrize(
    ("record", "text"),
    [
        (USD_RECORD, "The price < USD 5 as you requested."),
        (USD_RECORD, "The price <USD 5 as you requested."),
        *((USD_RECORD, f"It is {x}.") for x in ("under US$5", "below $5", "5 US dollars", "USD5")),
        *((CNY_RECORD, f"It is {x}.") for x in ("RMB 5", "CNY 5", "5 yuan", "¥5", "￥5")),
        *((EUR_RECORD, f"It is {x}.") for x in ("EUR 5", "€5", "5 euros")),
        ("单价 5 英镑", "It is £5, or GBP 5."),
        ("单价 5 港元", "It is HK$5, or HKD 5."),
        ("单价 5 日元", "It is JPY 5, or 5 yen."),
        ("单价 usd 5", "It is 5 dollars."),
        ("单价 US$5", "It is USD 5."),
        ("单价 5 港币", "It is HK$5, or HKD 5."),
        ("单价 5 港币", "It is 5 Hong Kong dollars."),
        ("单价 5 yuan", "It is RMB 5, or 5 yuan."),
        ("单价 5 美元", "It is 5 U.S. dollars."),
        # 名单以外的词后面的 dollars 都是美元。
        (USD_RECORD, "Several dollars more per unit."),
        (USD_RECORD, "It is 5 American dollars."),
        ("单价 5 Canadian dollars", "It is 5 Canadian dollars."),
        (USD_RECORD, "Five dollars per piece is acceptable."),
        ("单价 50 美元", "Fifty dollars per piece is acceptable."),
        # 表以外的“某地的元”：输入里有同样的写法才行，不分大小写。
        ("单价 A$5", "It is A$5."),
        ("单价 a$5", "It is A$5."),
        ("单价 5 australian dollars", "It is 5 Australian dollars."),
    ],
)
def test_a_currency_in_the_record_can_be_written_in_english(record, text):
    assert check(text, EmailFacts(requirements=record)) == set()


@pytest.mark.parametrize(
    ("record", "money"),
    [
        *((USD_RECORD, x) for x in ("EUR 5", "€5", "RMB 5", "HK$5", "EUR5")),
        *((CNY_RECORD, x) for x in ("USD 5", "$5", "JPY 5")),
        (EUR_RECORD, "USD 5"),
        ("单价 HK$5", "USD 5"),
        *(
            (USD_RECORD, x)
            for x in ("A$5", "C$5", "S$5", "NT$5", "5 Australian dollars", "5 Canadian dollars")
        ),
        (USD_RECORD, "5 canadian dollars"),
        (USD_RECORD, "5 New Zealand dollars"),
        (USD_RECORD, "5 Hong Kong dollars"),
        ("单价 5 港币", "5 US dollars"),
        ("单价 5 港币", "$5"),
        ("单价 A$5", "$5"),
        ("单价 A$5", "C$5"),
        ("单价 5 Hong Kong dollars", "5 dollars"),
        # “欧元”“日元”里的元不是人民币；European 里的 euro 不是欧元。
        (EUR_RECORD, "RMB 5"),
        ("单价 5 日元", "¥5"),
        ("European 尺寸，单价 5 元", "EUR 5"),
        *(
            ("壁厚 5 mm", x)
            for x in ("USD 5", "US$5", "$5", "5 dollars", "EUR 5", "€5", "5 euros", "GBP 5", "£5")
        ),
        *(
            ("壁厚 5 mm", x)
            for x in ("RMB 5", "CNY 5", "5 yuan", "¥5", "HKD 5", "HK$5", "JPY 5", "5 yen")
        ),
    ],
)
def test_another_currency_than_the_record_is_a_price_violation(record, money):
    """架构师 2026-12-26：按币种核对，不同币种不能互相证明；代号是 price，不是 acronym。"""
    assert check(f"It is {money}.", EmailFacts(requirements=record)) == {"price"}


@pytest.mark.parametrize("money", ["USD 50", "USD 5.5", "$50", "5.5 US dollars"])
def test_the_right_currency_does_not_excuse_a_wrong_amount(money):
    """金额由数字规则核对，和币种的表分开。"""
    assert check(f"It is {money}.", EmailFacts(requirements=USD_RECORD)) == {"number"}


def test_number_words_before_dollars_in_a_title_case_subject():
    facts = EmailFacts(requirements="单价约 500 美元")
    assert check("Thank you.", facts, "Around Five Hundred dollars") == set()


def test_dollars_at_the_start_of_a_sentence_still_name_their_currency():
    assert check("Canadian dollars are fine.", EmailFacts(requirements=USD_RECORD)) == {"price"}
    assert check("Five dollars is fine.", EmailFacts(requirements="单价 5 港币")) == {"price"}


def test_other_currency_codes_stay_under_the_acronym_rule():
    assert check("It is AUD 5.", EmailFacts(requirements="单价 5 澳元")) == {"acronym"}
    assert check("It is AUD 5.", EmailFacts(requirements="单价 AUD 5")) == set()


@pytest.mark.parametrize(
    ("record", "text"),
    [
        ("FOB 深圳", "The price is FOB Shenzhen."),
        ("离岸价", "The price is FOB Shenzhen."),
        ("到岸价", "You asked for the CIF price."),
        ("出厂价", "Here are our EXW terms."),
        ("下单 500 个", "Thank you for your PO for 500 PCS."),
        ("下单 500 个", "You need 500 pcs."),
        ("形式发票", "We will send the PI."),
        ("预计到港时间 3 月 15 日", "The ETA is March 15."),
        ("发电子版目录", "We will send the catalogue as a PDF."),
        ("香港客户", "We will write to your HK office."),
        ("20 公斤", "Each carton is 20 KG."),
        ("20 公斤", "Each carton is 20 kg."),
        ("CE 认证", "You need CE certification."),
        ("电汇 30% 定金", "We agreed on a 30% deposit by T/T."),
        ("电汇 30% 定金", "We agreed on a 30% deposit by TT."),
        ("付款方式 t/t", "You will pay by wire transfer."),
        # 缩写旁边没有拉丁字母就算；挨着中文和数字也算。
        ("CE认证", "You need CE certification."),
        ("要ce认证", "You need CE certification."),
        ("ISO9001 证书", "You need an ISO certificate."),
        ("PO 号 123", "Thank you for your PO."),
        ("数量 500 个", "You need five hundred PCS."),
        ("信用证付款", "We accept payment by L/C at sight."),
        ("信用证付款", "We accept a letter of credit."),
        ("T/T 或 L/C 都可以", "You can pay by T/T."),
        ("T/T 或 L/C 都可以", "You can pay by L/C."),
        ("付LC", "You can pay by L/C."),
        ("汇款", "You can pay by telegraphic transfer."),
        ("付款交单", "You can pay by D/P."),
        ("承兑交单", "You can pay by D/A."),
        ("承兑交单", "Payment by D/A is fine."),
        ("承兑交单", "The payment terms are D/A."),
        # 能证明某种付款方式的，也能证明 payment 和 deposit 这两个词。
        ("D/P", "We can keep the payment terms as discussed."),
        ("wire transfer", "We can keep the payment terms as discussed."),
        # 输入里的缩写后面可以有一个小写的 s。
        ("LEDs", "We make LED lights."),
        ("500 PCs", "You need 500 PC."),
        ("两个 POs", "Thank you for your PO."),
        # 缩写里的点不算，两边都一样；US 和 USA 是同一个国家。
        ("USA", "You sell to the US."),
        ("US", "You sell to the USA."),
        ("U.S.", "You sell to the USA."),
        ("U.S.A.", "You sell to the US."),
        ("USA", "You sell to the U.S. market."),
        ("美国", "You sell to the U.S.A."),
        ("U.K.", "You sell to the UK."),
        ("英国", "You sell to the U.K."),
        ("U.A.E.", "You sell to the UAE."),
        # LC、TT 和带斜线的是同一种付款方式。
        ("L/C", "You can pay by LC."),
        ("LC", "You can pay by L/C."),
        ("LC", "We accept payment by L/C."),
        ("信用证", "You can pay by LC."),
        ("T/T", "You can pay by TT."),
        ("TT", "You can pay by T/T."),
        ("telegraphic transfer", "You can pay by T/T."),
        ("telegraphic transfer", "You can pay by TT."),
        # 带点的写法只有对照表里有的才算缩写；数字后面的 AM、PM 和单位一样不查。
        ("样品", "P.S. the samples are ready."),
        ("玻璃瓶", "You met J.K. Smith at our booth."),
        ("上午 10 点", "We can call you at 10 A.M."),
        ("上午 10 点", "We can call you at 10 AM."),
        ("下午 3 点", "We can call you at 3PM."),
        ("离岸价", "You asked for the F.O.B. price."),
        ("单价 5 美元", "The price is U.S.$5."),
        ("单价 5 美元", "The price is U.S.D. 5."),
        ("单价 U.S.$5", "The price is USD 5."),
        # 不是普通英文词的小写缩写照样算依据；是普通词的要大写，或者带点。
        ("US 客户", "You sell to the US."),
        ("u.s. 客户", "You sell to the US."),
        ("usa 客户", "You sell to the US."),
        ("po号 123", "Thank you for your PO."),
        ("qc 报告", "You asked for a QC report."),
        ("IT 设备", "You asked for IT equipment."),
        ("IT 部门", "You can write to our IT team."),
    ],
)
def test_trade_acronyms_backed_by_chinese_wording_pass(record, text):
    facts = EmailFacts(requirements=record, next_action="报价" if "price" in text else None)
    assert check(text, facts) == set()


@pytest.mark.parametrize(
    ("record", "text", "rule"),
    [
        ("需要认证", "You need FDA approval.", "acronym"),
        ("需要认证", "You need CE certification.", "acronym"),
        ("玻璃瓶", "We can ship FOB Shenzhen.", "acronym"),
        ("玻璃瓶", "You asked for the CIF price.", "acronym"),
        ("到岸价", "You asked for the FOB price.", "acronym"),
        ("玻璃瓶", "We will send the PI.", "acronym"),
        # 缩写的字母在更长的单词里，不算依据。
        ("price 5 元 per piece", "You need CE certification.", "acronym"),
        ("shipping 时间", "We will send the PI.", "acronym"),
        ("port 费用", "Thank you for your PO.", "acronym"),
        ("customer 要样品", "We ship to the US.", "acronym"),
        # 付款方式各看各的依据。
        ("电汇 30% 定金", "You can pay by L/C.", "payment"),
        ("电汇 30% 定金", "You can pay by letter of credit.", "payment"),
        ("信用证", "You can pay by T/T.", "payment"),
        ("付款交单", "You can pay by D/A.", "payment"),
        ("承兑交单", "You can pay by D/P.", "payment"),
        ("承兑交单", "Payment by D/P is fine.", "payment"),
        ("玻璃瓶", "Payment by D/A is fine.", "payment"),
        ("付款方式待定", "You can pay by wire transfer.", "payment"),
        ("电汇", "You can pay by LC.", "payment"),
        ("信用证", "You can pay by TT.", "payment"),
        ("玻璃瓶", "You can pay by LC.", "payment"),
        # 只放过一个小写的 s，后面不能再有字母。
        ("prices", "You need CE certification.", "acronym"),
        ("LEDss", "We make LED lights.", "acronym"),
        ("LEDsign", "We make LED lights.", "acronym"),
        ("500 PCS", "We make PC sheets.", "acronym"),
        # 加了点也要有依据。
        ("玻璃瓶", "You sell to the U.S. market.", "acronym"),
        ("英国", "You sell to the U.S.A.", "acronym"),
        ("U.K.", "You sell to the US.", "acronym"),
        ("玻璃瓶", "You can visit our U.S. office.", "acronym"),
        ("到岸价", "You asked for the F.O.B. price.", "acronym"),
        ("单价 5 欧元", "The price is U.S.$5.", "price"),
        ("单价 5 欧元", "The price is U.S.D. 5.", "price"),
        # AM、PM 只有紧跟在数字后面才不查。
        ("玻璃瓶", "We can call you in the AM.", "acronym"),
        # 普通英文词不是缩写的依据，句首大写和后面多一个 s 也一样。
        ("please contact us", "You can visit our US office.", "acronym"),
        ("please contact us", "You sell to the USA.", "acronym"),
        ("Contact Us", "You can visit our US office.", "acronym"),
        ("it is good", "You asked for IT equipment.", "acronym"),
        ("It is urgent", "You can write to our IT team.", "acronym"),
        ("its colour", "You asked for IT equipment.", "acronym"),
        # D/P、D/A 只认带斜线的写法。
        ("付款交单", "You can pay by DP.", "acronym"),
        ("承兑交单", "You can pay by DA.", "acronym"),
        # 单位只有紧跟在数字后面才不查。
        ("玻璃瓶", "We count in PCS.", "acronym"),
        ("玻璃瓶", "We accept payment by T/T.", "payment"),
        ("玻璃瓶", "We accept L/C at sight.", "payment"),
        ("玻璃瓶", "You can pay by wire transfer.", "payment"),
        ("玻璃瓶", "You can pay by telegraphic transfer.", "payment"),
        ("玻璃瓶", "You can pay by TT.", "payment"),
        ("玻璃瓶", "We accept D/P.", "payment"),
        ("玻璃瓶", "We accept D/A.", "payment"),
    ],
)
def test_trade_acronyms_without_a_source_are_rejected(record, text, rule):
    found = check(text, EmailFacts(requirements=record))
    assert rule in found
    # 付款方式只由付款规则管，不会再算一次缩写。
    assert rule == "acronym" or "acronym" not in found


@pytest.mark.parametrize(
    ("record", "text"),
    [
        ("ISO9001", "The factory is ISO certified."),
        ("ISO 14001", "The factory is ISO certified."),
        ("要CE", "You asked about CE certification."),
        ("要CE", "You need it to be CE certified."),
        ("要CE", "You asked about the CE mark."),
        ("要ce", "You need it to be CE certified."),
        ("CE, 交期两周", "You need it to be CE certified."),
        ("CE/ISO", "You need it to be CE and ISO certified."),
        ("需要 (CE)", "You need it to be CE compliant."),
        ("要RoHS", "You need it to be RoHS compliant."),
        ("EN71 玩具", "You asked about EN71 certification."),
        ("要 RoHS", "You need it to be RoHS compliant."),
        ("rohs", "You need it to be RoHS certified."),
        ("要 oeko-tex", "You need it to be Oeko-Tex certified."),
        ("要 Oeko-Tex", "You need it to be OEKO-TEX certified."),
        ("REACH 报告", "You need it to be REACH compliant."),
    ],
)
def test_a_certification_name_in_the_record_backs_the_certification_words(record, text):
    """EA-QA-30：“要CE”和“CE认证”说的是同一件事，结果要一样（架构师 2026-12-26）。"""
    assert check(text, EmailFacts(requirements=record)) == set()


@pytest.mark.parametrize(
    ("record", "text", "rules"),
    [
        # 是哪一种认证仍由缩写规则核对。
        ("要CE", "You need it to be FDA certified.", {"acronym"}),
        ("要CE", "You need it to be ISO certified.", {"acronym"}),
        # 大小写混写的名称也一样核对。
        ("要CE", "You need it to be RoHS certified.", {"acronym"}),
        ("要CE", "You need it to be Oeko-Tex certified.", {"acronym"}),
        ("需要认证", "You need it to be RoHS certified.", {"acronym"}),
        # reach 是常用动词，只有大写才算认证。
        ("please reach out to us", "The factory is fully certified.", {"certification"}),
        ("Reach out to us", "The factory is fully certified.", {"certification"}),
        ("reach out to us, 要CE", "You need it to be REACH certified.", {"acronym"}),
        ("玻璃瓶", "The factory is fully certified.", {"certification"}),
        ("玻璃瓶", "It is compliant with all standards.", {"certification"}),
        # 名称的字母在更长的单词里，不算。
        ("price 5 元", "The factory is fully certified.", {"certification"}),
        ("bags 100 个", "The factory is fully certified.", {"certification"}),
    ],
)
def test_certification_words_need_a_certification_in_the_record(record, text, rules):
    assert check(text, EmailFacts(requirements=record)) == rules


_PAYMENT_TERMS = (
    "月结 季结 账期 帐期 赊销 放账 挂账 记账 结算 货到付款 款到发货 先款后货 先货后款 见票即付 "
    "即期 远期 分期 托收 预付 预付款 定金 订金 首付 首款 尾款 余款 全款 货款 付款 支付 转账 现金 "
    "OA O/A oa COD CAD CIA net60"
).split()


@pytest.mark.parametrize(
    "record",
    [*_PAYMENT_TERMS, "Open Account", "net 30", "credit terms", "prepayment", "balance payment"],
)
def test_payment_terms_in_the_record_back_the_payment_words(record):
    """架构师的付款用语表（PO 2026-12-26 同意，只限付款）：每一个词都算依据。"""
    facts = EmailFacts(requirements=record)
    assert check("The payment terms and the deposit are fine.", facts) == set()


@pytest.mark.parametrize(
    ("record", "text"),
    [
        ("月结", "The payment terms are fine."),
        ("OA 60天", "Payment is due in 60 days."),
        ("OA 60天", "We noted OA 60 days."),
        ("尾款发货前付", "We noted the balance payment before shipment."),
        ("net 30", "We noted payment within 30 days."),
        ("货到付款", "We noted payment on delivery."),
        ("货到付款", "We noted COD."),
        ("赊销", "We noted OA."),
        ("放账", "We noted OA."),
        ("记账", "We noted OA."),
        ("Open Account", "We noted OA."),
    ],
)
def test_emails_may_repeat_the_payment_terms_of_the_record(record, text):
    assert check(text, EmailFacts(requirements=record)) == set()


@pytest.mark.parametrize(
    ("record", "text", "rules"),
    [
        ("玻璃瓶", "We noted payment within 30 days.", {"number", "payment"}),
        ("玻璃瓶", "We noted a 30% deposit.", {"number", "payment"}),
        ("玻璃瓶 30 个", "We noted payment within 30 days.", {"payment"}),
        ("OA 60天", "Payment is due in 90 days.", {"number"}),
        ("月结", "We noted OA.", {"acronym"}),
        ("赊销", "We noted COD.", {"acronym"}),
        # net 后面要有数字，拉丁写法要是整个词。
        ("net weight", "The payment terms are fine.", {"payment"}),
        ("load the boat", "The payment terms are fine.", {"payment"}),
    ],
)
def test_payment_words_without_payment_terms_are_rejected(record, text, rules):
    assert check(text, EmailFacts(requirements=record)) == rules


def test_the_rewrite_hint_names_rejected_acronyms_only():
    """只回传 2 到 10 个大写字母的缩写，最多五个；其他规则不带模型写的内容。"""
    text = "FOB FOB CIF EXW DDP ODM ETA ABCDEFGHIJK, tomorrow, OEM."
    facts = EmailFacts(requirements="贴牌")
    rules = violations("Following up", [text], facts)
    hints = "；".join(rewrite_hints(rules, "Following up", [text], facts))
    assert "FOB, CIF, EXW, DDP, ODM" in hints and hints.count("FOB") == 1
    assert "ETA" not in hints and "ABCDEFGHIJK" not in hints and "OEM" not in hints
    assert "用了 tomorrow" in hints


def test_the_rewrite_hint_without_a_short_acronym_is_the_plain_rule():
    hints = rewrite_hints(["acronym"], "Hello", ["ABCDEFGHIJK"], EmailFacts())
    assert hints == [RULE_HINTS["acronym"]]


def test_bare_show_compares_whole_words_in_the_record():
    assert "placeholder" in check("We met at SHOW.", EmailFacts(product="SHOWER curtain"))


def test_show_in_capitals_from_the_record_is_not_a_garbled_token():
    facts = EmailFacts(product="LED SHOW light")
    assert check("You asked about our LED SHOW light.", facts) == set()
