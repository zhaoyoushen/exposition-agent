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
    """给模型的全部事实；不在这里的资料（联系方式、备注、目标价等）模型看不到。"""

    company: str | None = None
    product: str | None = None
    requirements: str | None = None
    quantity: str | None = None
    delivery_requirement: str | None = None
    next_action: str | None = None
    follow_up_date: date | None = None
    exhibition_name: str | None = None


#: 规则代号 → 重写时告诉模型的话。只说规则，不回传模型写的原文（可能含注入的指令）。
RULE_HINTS = {
    "number": "出现了输入里没有的数字",
    "month": "出现了输入里没有的月份",
    "weekday": "出现了输入里没有的星期",
    "relative_date": "用了 tomorrow、next week 这类相对日期",
    "link": "写了网址或邮箱地址",
    "attachment": "提到了附件，这封邮件没有附件",
    "acronym": "用了输入里没有的英文缩写",
    "show_name": "写了输入里没有的展会名称；没有英文名称时写 the recent trade show",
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

#: (规则, 邮件里的说法, 输入里的依据)：邮件命中而输入没有依据就算违反。文字已转小写。
CLAIMS = tuple(
    (rule, re.compile(claim), re.compile(evidence))
    for rule, claim, evidence in (
        (
            "price",
            r"[$€£¥]|\b(?:usd|eur|gbp|rmb|cny|dollars?|euros?)\b",
            r"[$€£¥]|美元|美金|欧元|英镑|人民币|元|usd|eur|gbp|rmb|cny|dollar",
        ),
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
            r"\bdeposits?\b|\bpayments?\b|\bletter of credit\b",
            r"付款|定金|账期|预付|信用证|deposit|payment|letter of credit|\bl/c\b",
        ),
        (
            "lead_time",
            r"\b(?:lead|production) time\b|\bdeliver(?:y|ies)?\b|\bship(?:s|ped|ping|ments?)?\b",
            r"交|货|运|港|发|寄|送|lead time|deliver|ship",
        ),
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

_ACRONYM = re.compile(r"\b[A-Z]{2,}\b")
#: 英文邮件里常见、输入里通常写中文的缩写。
_ACRONYM_SOURCE = {
    "US": "美国",
    "USA": "美国",
    "UK": "英国",
    "UAE": "阿联酋",
    "EU": "欧盟",
    "OEM": "贴牌",
    "MOQ": "起订",
}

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

# 展会名称的样子：首字母大写的词 + Fair、Expo 等。小写的 show 是常用动词，只认 trade show。
_SHOW_NAME = re.compile(
    r"((?:\b[A-Z][\w&'’-]*[ \t]+(?:(?:and|of|&)[ \t]+)?)+)"
    r"((?:[Tt]rade[ \t]+)?(?:[Ff]air|[Ee]xpo|[Ee]xposition|[Ee]xhibition|Show|Messe)|trade show)\b"
)
#: 出现在名称前面、本身不算名称的词（句首和标题里会大写）。
_NOT_A_NAME = frozenset(
    "a an the this that our your we at in on from after since during recent last trade "
    "following follow-up up meeting visiting thank thanks and of".split()
)


def _show_name_known(before: str, kind: str, source: str) -> bool:
    """“the Recent Trade Show”这类泛称放行；其他名称必须在输入里逐字出现（不分大小写）。"""
    words = before.split()
    while words and words[0].lower() in _NOT_A_NAME:
        words.pop(0)
    name = " ".join([*words, *kind.split()]).lower()
    return not words or name in " ".join(source.split()).lower()


def violations(subject: str, paragraphs: list[str], facts: EmailFacts) -> list[str]:
    """返回违反的规则代号（``RULE_HINTS`` 的键），没有重复；空列表表示通过。"""
    letter = _normalize("\n".join([subject, *paragraphs]))
    # 展会名称要在拿掉已知名称之前查，否则“China Canton Fair”只剩 China，看不出是补全的。
    shows = _SHOW_NAME.findall(letter)
    # 照写公司或展会名称总是允许的（PO Q6），先拿掉，免得名称里的词被当成承诺或中文正文。
    for name in (facts.company, facts.exhibition_name):
        if name:
            letter = re.sub(re.escape(_normalize(name)), " ", letter, flags=re.IGNORECASE)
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
    # 名称可以提供数字和缩写（展会年份），不能证明承诺（公司名里有 Free 不代表免费）。
    everything = "\n".join(
        [
            record,
            _normalize(facts.company or ""),
            _normalize(facts.exhibition_name or ""),
            facts.follow_up_date.isoformat() if facts.follow_up_date else "",
        ]
    )
    weekdays = _record_weekdays(record)
    if facts.follow_up_date:
        weekdays.add(facts.follow_up_date.weekday())

    found = {
        "number": not _numbers(letter) <= _numbers(everything),
        "month": not _letter_months(letter) <= _record_months(everything),
        "weekday": not _letter_weekdays(letter) <= weekdays,
        "relative_date": bool(_RELATIVE.search(letter)),
        "link": bool(_LINK.search(letter)),
        "attachment": bool(_ATTACHMENT.search(letter)),
        "acronym": any(not _acronym_known(a, everything) for a in _ACRONYM.findall(letter)),
        "show_name": any(not _show_name_known(*show, everything) for show in shows),
        "language": bool(_NON_LATIN.search(letter)),
        "layout": bool(_LAYOUT.search(letter)),
    }
    for rule, claim, evidence in CLAIMS:
        found[rule] = bool(claim.search(letter.lower())) and not evidence.search(record.lower())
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


def _acronym_known(acronym: str, source: str) -> bool:
    known = _ACRONYM_SOURCE.get(acronym)
    return acronym.lower() in source.lower() or bool(known and known in source)
