"""跟进邮件的事实守卫（EA-10）：模型写的英文里，能机械核对的内容必须在输入里有依据。

输入是 ``EmailFacts``（给模型的全部事实）和模型写的主题、段落；
输出是违反的规则代号，空列表表示通过。
纯函数，不联网、不读库。

为什么用规则而不是再问一次模型：QA 规定出现一条记录之外的事实就整封否决，规则的结果稳定、可以测试。
代价是只能查数字、日期、链接、承诺用词这类有明确形式的内容。不带这些特征的编造（例如虚构的地名），
展会名称后面多写的地名，以及把客户的要求写成我方承诺，这里查不出来，靠提示词和真实模型评分。**通过守卫不等于事实正确。**

宁严勿宽：误拦的代价是重写一次或让用户再试，漏放的代价是把编造的内容发给客户。
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from datetime import date
from decimal import Decimal


@dataclass(frozen=True)
class EmailFacts:
    """给模型的全部事实；不在这里的资料（联系方式、备注、目标价、展会名称等）
    模型看不到。"""

    company: str | None = None
    product: str | None = None
    requirements: str | None = None
    quantity: str | None = None
    delivery_requirement: str | None = None
    next_action: str | None = None
    follow_up_date: date | None = None


#: 规则代号 → 重写时告诉模型的话。只说规则，不回传模型写的原文（可能含注入的指令）；
#: 唯一的例外是短的大写缩写，见 ``rewrite_hints``。
RULE_HINTS = {
    "number": "出现了输入里没有的数字",
    "month": "出现了输入里没有的月份",
    "weekday": "出现了输入里没有的星期",
    "relative_date": "用了 tomorrow、next week 这类相对日期",
    "link": "写了网址或邮箱地址",
    "attachment": "提到了附件，这封邮件没有附件",
    "acronym": "用了输入里没有的英文缩写",
    "show_name": "自己写了展会，提到展会时只能写 <SHOW>",
    "placeholder": "展会的记号写错了，必须一字不差写成 <SHOW>",
    "language": "正文不是英文",
    "layout": "写了称呼、落款或方括号，这些由程序添加",
    "price": "提到了输入里没有的价格或币种",
    "discount": "提到了输入里没有的折扣",
    "free": "提到了输入里没有的免费项目",
    "samples": "提到了输入里没有的样品",
    "quotation": "提到了输入里没有的报价或价格",
    "catalogue": "提到了输入里没有的目录或资料",
    "certification": "提到了输入里没有的认证",
    "stock": "提到了输入里没有的库存",
    "exclusivity": "提到了输入里没有的独家合作",
    "guarantee": "提到了输入里没有的保证或保修",
    "payment": "提到了输入里没有的付款条件",
    "lead_time": "提到了输入里没有的交货或交期",
}

#: 输入里只写名称也算提到了认证：“要CE”和“CE认证”一样（架构师 2026-12-26）。
#: 旁边不能还有拉丁字母，后面可以跟数字（ISO9001）；是哪一种由缩写规则核对。
#: 不分大小写，REACH 除外：reach 是常用动词，“please reach out”不是认证。
_CERTIFICATES = re.compile(
    r"(?<![A-Za-z])(?:REACH|(?i:CE|ISO|FDA|FSC|BSCI|SGS|RoHS|UL|CCC|GS|ETL|LFGB|BRC|GOTS|EN71|"
    r"ASTM|CPSIA|CPC|Oeko-Tex))(?![A-Za-z])"
)

#: 输入里有其中一个就是在说付款，能证明 payment 和 deposit（架构师的表，PO 2026-12-26 同意）。
#: 只管“有没有说到付款”：天数和比例由 number 核对，是哪一种方式由 ``_PAYMENT_METHODS`` 核对。
_PAYMENT_TERMS = (
    r"月结|季结|账期|帐期|赊销|放账|挂账|记账|结算|款到发货|先款后货|先货后款|见票即付|即期|远期|分期|托收|"
    r"预付|定金|订金|首付|首款|尾款|余款|全款|货款|付款|支付|转账|现金|信用证|电汇|汇款|"
    r"deposit|payment|letter of credit|(?:wire|telegraphic) transfer|"
    r"(?<![a-z])(?:t/t|tt|l/c|lc|d/p|d/a|oa|o/a|open account|cod|cad|cia|credit terms|"
    r"net[ \t]*\d+)(?![a-z])"
)

#: (规则, 邮件里的说法, 输入里的依据)：邮件命中而输入没有依据就算违反。文字已转小写。
CLAIMS = tuple(
    (rule, re.compile(claim), re.compile(evidence))
    for rule, claim, evidence in (
        ("discount", r"\bdiscount|\bspecial (?:price|offer)|% off", r"折扣|优惠|打折|discount"),
        # “feel free”是客套话；“BPA-free”“duty-free”不是免费。
        (
            "free",
            r"(?<!feel )(?<!-)\bfree\b|\bcomplimentary\b|\bno charge\b",
            r"免费|包邮|\bfree\b",
        ),
        ("samples", r"\bsamples?\b", r"样|sample"),
        ("quotation", r"\bquot(?:e|es|ation|ations)\b|\bpric(?:e|es|ing)\b", r"价|quot|price"),
        (
            "catalogue",
            r"\bcatalog(?:ue)?s?\b|\bbrochures?\b",
            r"目录|画册|图册|资料|catalog|brochure",
        ),
        ("certification", r"\bcertif|\bcomplian", r"认证|证书|certif|complian"),
        ("stock", r"\b(?:in|from|ready) stock\b", r"现货|库存|stock"),
        ("exclusivity", r"\bexclusiv", r"独家|exclusiv"),
        ("guarantee", r"\bguarant|\bwarrant", r"保证|质保|保修|guarant|warrant"),
        (
            "payment",
            r"\bdeposits?\b|\bpayments?\b",
            _PAYMENT_TERMS,
        ),
        (
            "lead_time",
            r"\b(?:lead|production) time\b|\bdeliver(?:y|ies)?\b|\bship(?:s|ped|ping|ments?)?\b",
            r"交|货|运|港|发|寄|送|lead time|deliver|ship",
        ),
    )
)


def _word(pattern: str) -> str:
    """不在更长的单词里；不用 \\b，因为“USD5”里的 USD 也要算。"""
    return rf"(?<![A-Za-z])(?:{pattern})(?![A-Za-z])"


#: 后面跟着 dollars 时不是美元的词，不分大小写；名单以外的都按美元算（“Five dollars”）。
_DOLLAR_PLACES = "|".join(
    place.replace(" ", r"[ \t]+")
    for place in (
        *("Australian", "Canadian", "Singapore", "Singaporean", "New Zealand", "Taiwan"),
        *("Taiwanese", "New Taiwan", "Brunei", "Fijian", "Jamaican", "Namibian", "Bahamian"),
        *("Barbadian", "Belize", "Bermudian", "Cayman", "Guyanese", "Liberian", "Trinidad"),
        *("East Caribbean", "Zimbabwean"),
    )
)
#: 拿掉时的先后：先港币和写明的美元，再是表以外的“某地的元”（A$、Australian dollars），
#: 剩下单独的 $ 和 dollars 才是美元（架构师 2026-12-26）。
#: (币种, 英文写法, 输入里的中文写法)；同一个币种才算依据，“5 美元”不能写成“EUR 5”。
_OTHER_DOLLARS = "other dollars"
_CURRENCIES = tuple(
    (currency, re.compile(written), re.compile(chinese) if chinese else None)
    for currency, written, chinese in (
        (
            "HKD",
            rf"(?i:(?<![A-Za-z])HK\$|{_word(r'HKD|Hong[ \t]+Kong[ \t]+dollars?')})",
            r"港币|港元",
        ),
        (
            "USD",
            rf"(?i:(?<![A-Za-z])(?:US|U\.S\.)\$|"
            rf"{_word(r'USD|U\.S\.D\.?|(?:US|U\.S\.|American)[ \t]+dollars?')})",
            r"美元|美金",
        ),
        (_OTHER_DOLLARS, rf"(?i:[a-z]+\$|{_word(rf'(?:{_DOLLAR_PLACES})[ \t]+dollars?')})", None),
        ("USD", rf"(?i:\$|{_word('dollars?')})", None),
        ("EUR", rf"(?i:€|{_word('EUR|euros?')})", r"欧元"),
        ("GBP", rf"(?i:£|{_word('GBP')})", r"英镑"),
        ("RMB", rf"(?i:¥|{_word('RMB|CNY|yuan')})", r"人民币|(?<![美欧日港澳韩加新台])元"),
        ("JPY", rf"(?i:{_word('JPY|yen')})", r"日元|日币|円"),
    )
)

_LAYOUT = re.compile(
    r"^\s*(?:dear|hi|hello)\b|[\[\]]|"
    r"^\s*(?:(?:best|kind|warm)\s+)?(?:regards|wishes)\b|^\s*(?:yours\s+)?sincerely\b",
    re.IGNORECASE | re.MULTILINE,
)
_LINK = re.compile(r"@|https?:|www\.|\b[\w-]+\.(?:com|cn|net|org|io)\b", re.IGNORECASE)
_ATTACHMENT = re.compile(r"\battach(?:ed|ment|ments)\b|\benclosed\b", re.IGNORECASE)
_NON_LATIN = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]")

_MONTHS = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")
_MONTH_NAME = (
    r"Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|June?|July?|Aug(?:ust)?|"
    r"Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?"
)
# May 也是情态动词：只在紧挨数字或跟在 by/of/in 等词后面时当作月份。
_MONTH = re.compile(
    rf"\b({_MONTH_NAME})\b|"
    r"\b(?:by|of|in|until|early|late|mid|this|next)[\s-]+(May)\b|\b(May)\s+\d|\d\s+(May)\b"
)
_WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
_WEEKDAY = re.compile(rf"\b({'|'.join(_WEEKDAYS)})s?\b", re.IGNORECASE)
_RELATIVE = re.compile(
    r"\b(?:today|tonight|tomorrow|yesterday)\b|"
    rf"\b(?:this|next|last)\s+(?:week|month|year|{'|'.join(_WEEKDAYS)}|{_MONTH_NAME}|May)\b",
    re.IGNORECASE,
)

#: 大写的缩写，和大小写混写的认证名称：后者不列出来，就没有规则核对是哪一种认证。
_ACRONYM = re.compile(r"\b(?:(?i:RoHS|Oeko-Tex)|[A-Z]{2,})\b")
#: 单个字母用点隔开的缩写：U.S.、U.S.A.。
_DOTTED = re.compile(r"(?<![A-Za-z])[A-Za-z](?:\.[A-Za-z])+(?![A-Za-z])\.?")
#: 同一个国家的两种缩写，互相算依据。
_SAME_ACRONYM = {"US": ("US", "USA"), "USA": ("US", "USA")}
#: 小写时是普通英文词，输入里要全大写才算缩写：“contact us”不能证明 US（架构师 2026-12-26）。
#: 名单以外的不分大小写，“ce认证”“po号”是常见的记法。
_ENGLISH_WORDS = frozenset(
    "US IT IS IN ON AT TO OF OR AN AS BE BY DO GO HE IF ME MY NO SO UP WE AM PM REACH".split()
)
#: 英文邮件里常见、输入里通常写中文的缩写，和能证明它的中文（架构师 2026-12-26，按真实记录再补）。
#: 认证和机构（CE、FDA、ISO 等）故意不在表里：“需要认证”没有说是哪一种，输入里要有同样的字母。
_ACRONYM_SOURCE = {
    "US": ("美国",),
    "USA": ("美国",),
    "UK": ("英国",),
    "UAE": ("阿联酋",),
    "EU": ("欧盟",),
    "HK": ("香港",),
    "NZ": ("新西兰",),
    "KSA": ("沙特",),
    "OEM": ("贴牌",),
    "ODM": ("设计代工", "原创设计", "代设计"),
    "MOQ": ("起订",),
    "FOB": ("离岸价", "离岸", "船上交货"),
    "CIF": ("到岸价", "到岸"),
    "EXW": ("出厂价", "工厂交货"),
    "DDP": ("完税后交货", "完税", "双清"),
    "QC": ("质检", "品控", "质量控制", "验货"),
    "PO": ("采购订单", "订单", "下单"),
    "PI": ("形式发票",),
    "ETA": ("预计到达", "预计到港", "到港时间", "到货时间"),
    "ETD": ("预计离港", "预计开船", "开船时间", "船期"),
    "VAT": ("增值税", "含税"),
    "PDF": ("电子版", "电子档"),
    "OA": ("赊销", "放账", "记账", "open account"),
    "COD": ("货到付款",),
}
_WIRE = r"(?i:(?:wire|telegraphic)[ \t]+transfer)"
_CREDIT = r"(?i:letter[ \t]+of[ \t]+credit)"
#: (邮件里的付款方式, 输入里的依据)：各看各的，“电汇”不能写成 L/C（架构师 2026-12-26）。
#: 由付款规则管，不算缩写。邮件里的缩写只认大写，输入里大小写都认。
#: D/P、D/A 只认带斜线的写法：单独的 DP、DA 意思太多。
_PAYMENT_METHODS = tuple(
    (
        re.compile(rf"(?<![A-Za-z])(?:{written})(?![A-Za-z])"),
        re.compile(rf"{chinese}|(?<![A-Za-z])(?:{latin})(?![A-Za-z])", re.I),
    )
    for written, chinese, latin in (
        (rf"T/T|TT|{_WIRE}", "电汇|汇款", rf"T/T|TT|{_WIRE}"),
        (rf"L/C|LC|{_CREDIT}", "信用证", rf"L/C|LC|{_CREDIT}"),
        ("D/P", "付款交单", "D/P"),
        ("D/A", "承兑交单", "D/A"),
    )
)

_CN_DIGITS = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5}
_CN_DIGITS |= {"六": 6, "七": 7, "八": 8, "九": 9}
_CN_UNITS = {"十": 10, "百": 100, "千": 1000}
_CN_SCALES = {"万": 10**4, "亿": 10**8}
_CN_NUMBER = re.compile(f"[{''.join((*_CN_DIGITS, *_CN_UNITS, *_CN_SCALES))}]+")
_DIGITS = re.compile(
    r"(\d[\d,]*(?:\.\d+)?)\s*(万|亿|千|百|k(?![a-z])|hundred\b|thousand\b|million\b)?"
)
_SCALES = {"万": 10**4, "亿": 10**8, "千": 1000, "百": 100, "k": 1000}
_SCALES |= {"hundred": 100, "thousand": 1000, "million": 10**6}

_WORDS = {
    word: value
    for value, word in enumerate(
        "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen "
        "fifteen sixteen seventeen eighteen nineteen".split()
    )
}
_WORDS |= {
    word: value * 10
    for value, word in enumerate(
        "twenty thirty forty fifty sixty seventy eighty ninety".split(), start=2
    )
}
_WORD_SCALES = {"dozen": 12, "hundred": 100, "thousand": 1000, "million": 10**6}
_ANY_WORD = "|".join((*_WORDS, *_WORD_SCALES))
_WORD_NUMBER = re.compile(rf"\b(?:{_ANY_WORD})s?\b(?:[\s-]+(?:and\s+)?(?:{_ANY_WORD})s?\b)*")
#: 数字后面的单位和 AM、PM，大写时不按缩写查，和小写一样。
#: 数字由 number 核对，单位对不对这里证明不了。
_UNIT = re.compile(
    rf"(?:\d|\b(?i:(?:{_ANY_WORD})s?))\s*(?:PCS|PC|KGS|KG|CM|MM|ML|CBM|GSM|SQM|LBS|OZ|AM|PM)\b"
)

#: 模型写展会时只能用这个记号，程序再换成名称或泛称（架构师 2026-12-25）。
#: 不用花括号（OpenRouter 的系统提示词是模板）和方括号（``layout`` 规则不许出现）。
SHOW_TOKEN = "<SHOW>"

# 哪些写法算提到展会：只算几乎不可能有别的意思的写法，拿不准就不算（架构师 2026-12-25）。
# week、festival、conference、forum、market 从不算：Golden Week 在外贸邮件里很常见。
_EVENT = re.compile(
    r"\b(?:expos?|expositions?|exhibitions?|messe|trade[ -]?shows?|trade[ -]?fairs?)\b", re.I
)
# “at the fair.”“the gift fair in Shenzhen”：fair 后面是结尾、标点或 in、at 等词。
# 单词里的连字符不算标点（fair-trade），“Gift Fair - Bottles”这种隔开两部分的算。
# 前面必须紧挨着一个词（“honest, fair, and”和句首不算），取出来排除形容词“that sounds fair”。
_FAIR = re.compile(
    r"([\w'’]+)[ \t]+fair\b"
    r"(?=\s*(?:$|[.!?…]|(?:in|at|on|last|this|where|when)\b|"
    # 后面带连字符的不算：“a fair after-sales policy”。
    r"(?:during|after|from)\b(?!-)|"
    # 弱分隔：前面是冠词、our 这类词时不算，“a fair, competitive price”。
    r"(?P<weak>[,;:()\"“”'’–—/|]|(?<=\s)-\s)))",
    re.I,
)
_DETERMINERS = frozenset(
    "a an the our your my their its his her this that these those any every each such no".split()
)
_ADJECTIVE_AFTER = frozenset(
    "be is are was were seem seems sound sounds look looks only very quite more as not "
    "than so too pretty all "
    # 副词用固定名单，不按 ly 结尾判断：July、family、Italy、monthly、supply 后面的 fair 是展会。
    "really entirely perfectly completely totally fairly truly absolutely extremely reasonably "
    "equally certainly definitely particularly especially simply clearly honestly generally "
    "relatively always "
    "and it's that's they're we're isn't aren't wasn't weren't".split()
)
_NAMED_FAIR = re.compile(r"\b[A-Z][\w'’&-]*[ \t]+Fair\b(?!-)")
_NAMED_SHOW = re.compile(r"\b[A-Z][\w'’&-]*[ \t]+Show\b")
_SENTENCE_START = re.compile(r"(?:^|[.!?:\n])[\s\"“”'’(]*$")
#: 主题首字母大写的写法（title case）里，这些词也常常小写，不能用来判断是普通句子。
_TITLE_LOWERCASE = frozenset(
    "with from into onto over upon than that about after before between through under during "
    "without within across along among around behind below beside beyond toward towards until "
    "versus while".split()
)
#: 客户的产品就是展会用品时，不查展会写法，否则这类客户永远写不出草稿。
_SHOW_PRODUCT = re.compile(rf"{_EVENT.pattern}|\b(?:fair|show)\b|展会|展览|博览|会展", re.I)


def _sentence_case(subject: str) -> bool:
    """主题是不是普通句子的写法：第一个词以后，有四个字母以上的小写实词（架构师 2026-12-25）。

    是的话，大写的 Fair 和 Show 就是名称；每个词都大写，或太短看不出来时，大写没有意义。
    带连字符的词算一个词。
    """
    words = [word.strip(".,;:!?()\"“”'’…–—/") for word in subject.split()[1:]]
    return any(
        re.fullmatch(r"[a-z'’-]+", word)
        and len(re.findall(r"[a-z]", word)) >= 4
        and word not in _TITLE_LOWERCASE
        for word in words
    )


# 记号紧挨着多余的尖括号：换成名称以后会留下来。在拿掉记号之前查。
_TOKEN_WITH_REMNANT = re.compile(rf"<\s*{SHOW_TOKEN}|{SHOW_TOKEN}\s*>")
# 拿掉正确的记号以后，像记号或标签的残留。其他的 < 和 > 是大于、小于，可以写（“price < USD 5”）。
# show 后面还有字母的不算（shower、shown）；不用 \b，否则没有关上的 <SHOW_NAME 会漏掉。
_REMNANT = re.compile(
    r"<[\s/]*show(?![a-z])|"  # <show>、< SHOW >、没有关上的 <SHOW
    r"<[a-z_/]+>|"  # <SHOW_NAME>、<EXPO>、<b>
    r"<[^<>\n]{0,30}show(?![a-z])[^<>\n]{0,30}>|"  # <TRADE SHOW>
    r"&[lg]t;",
    re.I,
)


def _mentions_show(text: str, *, subject: bool) -> bool:
    """文字里是否自己写了展会；调用前已拿掉记号和公司名称。

    普通句子写法的主题和正文规则相同；其他主题只查展会用词和 ``fair`` 的位置。
    """
    if _EVENT.search(text):
        return True
    for match in _FAIR.finditer(text):
        before = match[1].lower().replace("’", "'")
        if before in _ADJECTIVE_AFTER or (match["weak"] and before in _DETERMINERS):
            continue
        return True
    if subject and not _sentence_case(text):
        return False
    return bool(_NAMED_FAIR.search(text)) or any(
        not _SENTENCE_START.search(text[: match.start()]) for match in _NAMED_SHOW.finditer(text)
    )


def _token_garbled(text: str, record: str) -> bool:
    """拿掉正确的记号后还有像记号的残留，或只剩 SHOW：换不成名称，不能发给客户。

    SHOW 要在这里查：缩写规则按“输入里出现过这几个字母”放行，产品是 shower curtain 时就漏掉了。
    """
    bare = re.search(r"\bSHOW\b", text) and not re.search(r"\bSHOW\b", record)
    return bool(bare or _REMNANT.search(text))


def _currencies(text: str) -> tuple[str, set[str], list[str]]:
    """拿掉所有英文的币种写法，免得代码被当成缩写。

    返回剩下的文字、出现的币种（含中文写法），和表以外的写法原文（例如“A$”）。
    """
    found, others = set(), []
    for currency, written, chinese in _CURRENCIES:
        matches = written.findall(text)
        if currency == _OTHER_DOLLARS:
            others += matches
        elif matches or (chinese and chinese.search(text)):
            found.add(currency)
        text = written.sub(" ", text)
    return text, found, others


def _read(subject: str, paragraphs: list[str], facts: EmailFacts) -> tuple[list[str], str, str]:
    """统一写法后的（邮件各部分，客户记录，全部输入）；邮件里已拿掉展会记号和公司名称。"""
    # 先拿掉展会记号，再转半角：全角的“＜SHOW＞”程序换不掉，要留下来被查出。
    parts = [_normalize(text.replace(SHOW_TOKEN, " ")) for text in (subject, *paragraphs)]
    if facts.company:
        # 照写公司名称总是允许的，先拿掉，免得名称里的词被当成承诺、展会或中文正文。
        company = re.compile(re.escape(_normalize(facts.company)), re.IGNORECASE)
        parts = [company.sub(" ", part) for part in parts]
    record = _normalize(
        "\n".join(
            filter(
                None,
                (
                    facts.product,
                    facts.requirements,
                    facts.quantity,
                    facts.delivery_requirement,
                    facts.next_action,
                ),
            )
        )
    )
    # 公司名称可以提供数字和缩写，不能证明承诺（名称里有 Free 不代表免费）。
    everything = "\n".join(
        [
            record,
            _normalize(facts.company or ""),
            facts.follow_up_date.isoformat() if facts.follow_up_date else "",
        ]
    )
    return parts, record, everything


def _unknown_acronyms(letter: str, source: str) -> list[str]:
    """邮件里没有依据的缩写，按出现的先后，可能重复。币种、付款方式和数字后面的单位不在这里管。"""
    # 邮件里带点的写法，去掉点以后在对照表里才算缩写；P.S.、A.M. 和人名的首字母不算。
    letter = _DOTTED.sub(
        lambda match: plain if (plain := match[0].replace(".", "")) in _ACRONYM_SOURCE else " ",
        _currencies(letter)[0],
    )
    source = _undotted(source)
    for method, _ in _PAYMENT_METHODS:
        letter = method.sub(" ", letter)
    letter = _UNIT.sub(" ", letter)
    return [a for a in _ACRONYM.findall(letter) if not _acronym_known(a, source)]


def rewrite_hints(
    rules: list[str], subject: str, paragraphs: list[str], facts: EmailFacts
) -> list[str]:
    """重写时告诉模型的话。只有缩写规则会写出是哪些词。

    只回传 2 到 10 个大写字母的词，最多五个：这么短的大写字母带不了指令，其他原文仍然不回传。
    """
    parts, _, everything = _read(subject, paragraphs, facts)
    unknown = dict.fromkeys(_unknown_acronyms("\n".join(parts), everything))
    named = ", ".join([a for a in unknown if len(a) <= 10][:5])
    acronym = RULE_HINTS["acronym"]
    if named:
        acronym += f"（{named}），请用输入里的内容写成完整的词，或者不写"
    return [acronym if rule == "acronym" else RULE_HINTS[rule] for rule in rules]


def violations(subject: str, paragraphs: list[str], facts: EmailFacts) -> list[str]:
    """返回违反的规则代号（``RULE_HINTS`` 的键），没有重复；空列表表示通过。"""
    parts, record, everything = _read(subject, paragraphs, facts)
    letter = "\n".join(parts)
    weekdays = _record_weekdays(record)
    if facts.follow_up_date:
        weekdays.add(facts.follow_up_date.weekday())

    _, currencies, other_dollars = _currencies(letter)
    found = {
        "number": not _numbers(letter) <= _numbers(everything),
        "month": not _letter_months(letter) <= _record_months(everything),
        "weekday": not _letter_weekdays(letter) <= weekdays,
        "relative_date": bool(_RELATIVE.search(letter)),
        "link": bool(_LINK.search(letter)),
        "attachment": bool(_ATTACHMENT.search(letter)),
        "acronym": bool(_unknown_acronyms(letter, everything)),
        "show_name": not _SHOW_PRODUCT.search(_normalize(facts.product or ""))
        and any(_mentions_show(part, subject=index == 0) for index, part in enumerate(parts)),
        "placeholder": _token_garbled(letter, everything)
        or any(_TOKEN_WITH_REMNANT.search(_normalize(text)) for text in (subject, *paragraphs)),
        "language": bool(_NON_LATIN.search(letter)),
        "layout": bool(_LAYOUT.search(letter)),
        # 只核对币种；金额由 number 核对。表以外的币种要有同样的写法。
        "price": not currencies <= _currencies(record)[1]
        or any(money.lower() not in record.lower() for money in other_dollars),
    }
    for rule, claim, evidence in CLAIMS:
        found[rule] = bool(claim.search(letter.lower())) and not evidence.search(record.lower())
    # 写了名称就是提到了：认证名称能证明 certified，付款方式能证明 payment 和 deposit。
    # 是不是同一种，由缩写规则和下面这一条核对。
    found["certification"] &= not _CERTIFICATES.search(record)
    found["payment"] &= not any(e.search(_undotted(record)) for _, e in _PAYMENT_METHODS)
    found["payment"] |= any(
        method.search(letter) and not evidence.search(_undotted(record))
        for method, evidence in _PAYMENT_METHODS
    )
    return [rule for rule, hit in found.items() if hit]


def _normalize(value: str) -> str:
    """全角数字、字母和标点转半角（NFKC），两边用同一种写法比较。"""
    return unicodedata.normalize("NFKC", value)


def _numbers(value: str) -> set[Decimal]:
    """文字里的所有数值：阿拉伯数字（含千分位、万、k）、中文数字、英文数词。

    带单位的写法只算换算后的值：“2万”是 20000，不同时放行 2。
    单独的 “one” 不算数值（“one of our…”），其他数词都算。
    """
    value = value.lower()
    result = {
        Decimal(digits.replace(",", "")) * _SCALES.get(scale, 1)
        for digits, scale in _DIGITS.findall(value)
    }
    rest = _DIGITS.sub(" ", value)
    result |= {Decimal(_chinese_number(run)) for run in _CN_NUMBER.findall(rest)}
    for match in _WORD_NUMBER.finditer(rest):
        words = [word for word in re.split(r"[\s-]+", match.group()) if word != "and"]
        if words != ["one"]:
            result.add(Decimal(_english_number(words)))
    return result


def _chinese_number(run: str) -> int:
    """“两千五百”→2500，“十二”→12，“三万”→30000；口语的“一万五”→15000、“两千五”→2500。"""
    scales = {**_CN_UNITS, **_CN_SCALES}
    if len(run) > 2 and 0 < _CN_DIGITS.get(run[-1], 0) and scales.get(run[-2], 0) >= 100:
        return _chinese_number(run[:-1]) + _CN_DIGITS[run[-1]] * scales[run[-2]] // 10
    total = section = digit = 0
    for char in run:
        if char in _CN_DIGITS:
            digit = _CN_DIGITS[char]
        elif char in _CN_UNITS:
            section += (digit or 1) * _CN_UNITS[char]
            digit = 0
        else:
            total += (section + digit or 1) * _CN_SCALES[char]
            section = digit = 0
    return total + section + digit


def _english_number(words: list[str]) -> int:
    """["two", "thousand", "five", "hundred"] → 2500；“thousands” 按 1000 算。"""
    total = section = 0
    for word in words:
        singular = word if word in _WORDS else word.removesuffix("s")
        if singular in _WORDS:
            section += _WORDS[singular]
        elif _WORD_SCALES[singular] >= 1000:
            total += (section or 1) * _WORD_SCALES[singular]
            section = 0
        else:
            section = (section or 1) * _WORD_SCALES[singular]
    return total + section


def _letter_months(value: str) -> set[int]:
    names = (next(filter(None, groups)) for groups in _MONTH.findall(value))
    return {_MONTHS.index(name[:3].lower()) + 1 for name in names}


def _record_months(value: str) -> set[int]:
    """输入里的月份：“6 月”“六月”、ISO 日期、“6/30”（两种顺序都接受）和英文月份。"""
    months = _letter_months(value)
    months |= {int(month) for month in re.findall(r"(\d{1,2})\s*月", value)}
    months |= {_chinese_number(run) for run in re.findall(r"([一二三四五六七八九十]+)月", value)}
    months |= {int(month) for month in re.findall(r"\d{4}-(\d{2})-\d{2}", value)}
    for pair in re.findall(r"(?<!\d)(\d{1,2})/(\d{1,2})(?!\d)", value):
        months |= {int(part) for part in pair}
    return months


def _letter_weekdays(value: str) -> set[int]:
    return {_WEEKDAYS.index(name.lower()) for name in _WEEKDAY.findall(value)}


def _record_weekdays(value: str) -> set[int]:
    chinese = re.findall(r"(?:周|星期|礼拜)([一二三四五六日天])", value)
    return _letter_weekdays(value) | {
        "一二三四五六日".index(d.replace("天", "日")) for d in chinese
    }


def _undotted(text: str) -> str:
    """输入里缩写的点不算，U.S. 和 u.s. 都是 US。只给缩写和付款方式当依据用。

    改成大写：带点的一定是缩写，不会是 us 这个词。
    """
    return _DOTTED.sub(lambda match: match[0].replace(".", "").upper(), text)


def _acronym_known(acronym: str, source: str) -> bool:
    """输入里有同样的缩写，旁边不能还有拉丁字母：price 不能证明 CE，“CE认证”“ISO9001”可以。

    后面可以有一个小写的 s（LEDs 能证明 LED）。不分大小写，``_ENGLISH_WORDS`` 里的除外。
    调用前两边的点已经去掉。
    不用 ``\\b``：E 和“认”之间没有单词边界。
    """
    chinese = _ACRONYM_SOURCE.get(acronym, ())
    written = "|".join(
        form if form in _ENGLISH_WORDS else f"(?i:{form})"
        for form in _SAME_ACRONYM.get(acronym, (acronym,))
    )
    return bool(re.search(rf"(?<![A-Za-z])(?:{written})s?(?![A-Za-z])", source)) or any(
        words in source.lower() for words in chinese
    )
