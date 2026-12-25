"""名片和口述的合并规则（EA-09，PO 验收）：听谁的由这里的代码决定，不由模型决定。

规则：
- 姓名、公司、邮箱、电话、城市、国家、职位：以名片为准；
- 需求和意向（``NEED_FIELDS``）：以口述为准，口述没提到时才用名片上的；
- 职位、地址、网站、口述里的目标市场：写进 ``notes``，每项一行；
- 口述的 WhatsApp 号码和名片电话不算冲突：不同时移到 ``notes``，相同时只留一份；
- 两边都有值而且不同：记一条 ``SourceConflict``，由用户在核对页确认。

“口述”（``spoken``）指名片以外的来源：录音、打字，以及这位客户已有的资料。

三个入口：
- ``merge_card``：这次整理里有名片；
- ``keep_card``：名片以前拍过，这次只有口述，不能悄悄覆盖名片的值；
- ``carry_conflicts``：旧草稿被新草稿替代时，带上还没处理的冲突项。

都是纯函数：不读写数据库、不调用模型、不改输入。值不写日志。
.NET 类比：``@dataclass(frozen=True)`` 相当于 C# 的 record，``replace`` 相当于 ``with`` 表达式。
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from typing import Literal

#: 和 ``LeadFieldsV1`` 的单字段上限相同。拼接 notes 和联系方式时不能超过，否则整次整理会失败。
FIELD_LIMIT = 2000

IDENTITY_FIELDS = ("company", "contact_name", "country", "city")
#: 口述只说简称很常见（“Nordlicht”），这两项被名片的全称包含时不算冲突。
#: 城市和国家不能这样比：“York”不是“New York”。
SHORT_NAME_FIELDS = frozenset({"company", "contact_name"})
NEED_FIELDS = (
    "business_type",
    "product",
    "requirements",
    "quantity",
    "moq",
    "target_price",
    "delivery_requirement",
    "next_action",
)
NOTE_LABELS = {"job_title": "职位", "address": "地址", "website": "网站"}
TARGET_MARKET_LABEL = "目标市场"
WHATSAPP_LABEL = "WhatsApp"

Source = Literal["card", "spoken"]


@dataclass(frozen=True)
class CardFacts:
    """名片上写着的内容。None 或空表示名片上没有，不表示要清空。"""

    company: str | None = None
    contact_name: str | None = None
    country: str | None = None
    city: str | None = None
    emails: tuple[str, ...] = ()
    phones: tuple[str, ...] = ()
    job_title: str | None = None
    address: str | None = None
    website: str | None = None
    #: 名片上少见的需求类内容（例如手写的产品），键必须在 ``NEED_FIELDS`` 里。
    needs: Mapping[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class SpokenExtras:
    """口述里提到、但客户资料没有对应字段的内容。"""

    job_title: str | None = None
    target_markets: tuple[str, ...] = ()


@dataclass(frozen=True)
class SourceConflict:
    """一项要用户确认的冲突。

    ``field`` 是冲突的内容（可以是 ``email`` 这样的部分），``target`` 是它所在的资料字段。
    ``default`` 一侧的值已经写进草稿，并且原样出现在 ``target`` 里：用户改选时，
    界面把它换成另一侧的值即可。
    """

    field: str
    target: str
    card: str
    spoken: str
    default: Source


@dataclass(frozen=True)
class CardMerge:
    """``omitted``：因为字段长度上限没写进去的内容名；原文记录里仍有全文。"""

    fields: dict
    conflicts: tuple[SourceConflict, ...] = ()
    omitted: tuple[str, ...] = ()


# ---- 比较 ----


def _words(value: str) -> list[str]:
    """比较用的词：忽略大小写、全半角、标点和拉丁字母的重音（München = Munchen）。"""
    folded = unicodedata.normalize("NFKD", unicodedata.normalize("NFKC", value).casefold())
    return re.findall(r"[^\W_]+", re.sub("[\u0300-\u036f]", "", folded))


def _same_words(card: str, spoken: str) -> bool:
    return _words(card) == _words(spoken)


def _covers(card: str, spoken: str) -> bool:
    """名片的写法是否包含口述的写法。只看这个方向：口述更完整时仍要提示，免得内容丢掉。"""
    full, short = _words(card), _words(spoken)
    if set(short) <= set(full):
        return True
    # 中文没有空格，按连续文字比较；拉丁字母不能这样比（“Ann”不是“Anna”）。
    joined = "".join(short)
    return len(joined) >= 2 and not joined.isascii() and joined in "".join(full)


def _same_website(card: str, spoken: str) -> bool:
    def key(value: str) -> str:
        return re.sub(r"^(https?://)?(www\.)?", "", value.strip().casefold()).rstrip("/")

    return key(card) == key(spoken)


def _same_email(a: str, b: str) -> bool:
    return a.casefold() == b.casefold()


def _phone_key(value: str) -> str:
    return re.sub(r"\D", "", value.replace("(0)", "")).lstrip("0")


def _same_phone(a: str, b: str) -> bool:
    """按数字比较：一边没写国家码（+49 421… 和 0421…）也算同一个号码。"""
    long, short = sorted((_phone_key(a), _phone_key(b)), key=len, reverse=True)
    return long == short or (len(short) >= 7 and long.endswith(short))


# ---- 联系方式：一段自由文字里的邮箱和电话 ----

_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
_PHONE = re.compile(r"(?<![A-Za-z0-9@.+])\+?\(?\d[\d ().-]{5,}\d")
_DELIMITERS = "，,；;、/\n"
#: 这些渠道的号码和名片电话不是一回事，不参与比较，也不会被替换掉。
_MESSENGER = re.compile(
    r"whats\s?app|wechat|微信|telegram|viber|zalo|(?<![a-z])line(?![a-z])", re.IGNORECASE
)
_WHATSAPP = re.compile(r"whats\s?app", re.IGNORECASE)


@dataclass(frozen=True)
class _Found:
    start: int
    end: int
    value: str
    #: 号码前面同一小段里的说明（“手机”“WhatsApp”）从哪里开始。
    label_start: int
    messenger: bool


def _find(text: str, kind: str) -> list[_Found]:
    if kind == "email":
        matches = list(_EMAIL.finditer(text))
    else:
        # 先等长遮住邮箱，里面的数字不能当成电话，位置也不变。
        masked = _EMAIL.sub(lambda match: "@" * len(match.group()), text)
        matches = [
            match for match in _PHONE.finditer(masked) if len(re.sub(r"\D", "", match.group())) >= 7
        ]
    found, previous_end = [], 0
    for match in matches:
        before = text[previous_end : match.start()]
        label_start = previous_end + max(before.rfind(mark) for mark in _DELIMITERS) + 1
        found.append(
            _Found(
                match.start(),
                match.end(),
                match.group(),
                label_start,
                kind == "phone" and bool(_MESSENGER.search(text[label_start : match.start()])),
            )
        )
        previous_end = match.end()
    return found


def _merge_contact(
    text: str, kind: str, card_values: tuple[str, ...], same: Callable[[str, str], bool]
) -> tuple[str, SourceConflict | None]:
    """把名片的邮箱或电话并进联系方式。

    口述的值和名片有一个相同：其余的当作补充，都保留。一个都不相同：名片的值替换第一个，
    其余口述的值连同说明去掉，全部放进冲突项里。
    """
    every = _find(text, kind)
    spoken = [item for item in every if not item.messenger]
    if spoken and not any(same(card, item.value) for card in card_values for item in spoken):
        card_text = " / ".join(card_values)
        conflict = SourceConflict(
            kind,
            "contact_details",
            card_text,
            " / ".join(item.value for item in spoken),
            "card",
        )
        # 从后往前改，前面的位置不受影响。
        for item in reversed(spoken[1:]):
            text = text[: item.label_start].rstrip(_DELIMITERS + " ") + text[item.end :]
        first = spoken[0]
        return text[: first.start] + card_text + text[first.end :], conflict
    missing = [card for card in card_values if not any(same(card, item.value) for item in every)]
    return "；".join(part for part in (text, *missing) if part), None


def _take_whatsapp(text: str, card_phones: tuple[str, ...]) -> tuple[str, list[str]]:
    """取出和名片电话不同的 WhatsApp 号码，返回 (剩下的联系方式, 取出的号码)。"""
    taken: list[str] = []
    for item in reversed(_find(text, "phone")):
        label = text[item.label_start : item.start]
        if not _WHATSAPP.search(label) or any(_same_phone(p, item.value) for p in card_phones):
            continue
        taken.insert(0, item.value)
        text = text[: item.label_start].rstrip(_DELIMITERS + " ") + text[item.end :]
    return text.lstrip(_DELIMITERS + " "), taken


# ---- 备注：每项一行“名称：内容” ----


def _note_value(notes: str, label: str) -> str | None:
    for line in notes.splitlines():
        if line.startswith(f"{label}："):
            return line[len(label) + 1 :].strip() or None
    return None


def _set_note(notes: str, label: str, value: str) -> str:
    """替换这一项的那一行；没有时加在最后。"""
    lines, new = notes.splitlines(), f"{label}：{value}"
    for index, line in enumerate(lines):
        if line.startswith(f"{label}："):
            lines[index] = new
            return "\n".join(lines)
    return "\n".join([*lines, new])


def _one_line(value: str) -> str:
    return " ".join(value.split())


def omitted_notes(notes: str | None, card: CardFacts | None) -> list[str]:
    """名片上因为备注放不下而没写进去的项（25-18）。

    ``notes`` 是 AI 原值里的备注。备注里没有这一项、而且加上就超过上限，才算放不下：
    用户以前自己删掉的不算。
    """
    if card is None:
        return []
    text = notes or ""

    def left_out(name: str, label: str) -> bool:
        value = getattr(card, name)
        if not value or _note_value(text, label) is not None:
            return False
        return len(_set_note(text, label, _one_line(value))) > FIELD_LIMIT

    return [name for name, label in NOTE_LABELS.items() if left_out(name, label)]


# ---- 名片值的核对 ----


def _squash(value: str) -> str:
    """只留字母和数字，用来判断一个值是不是真的写在名片上。"""
    return re.sub(r"[\W_]", "", unicodedata.normalize("NFKC", value).casefold())


def grounded_card(card: CardFacts, card_text: str) -> tuple[CardFacts, int]:
    """去掉名片文字里找不到的邮箱和电话，返回 (核对后的名片, 去掉的个数)。

    模型同时看得到口述的内容，可能把口述的号码抄进名片的值里；名片的值会覆盖口述，
    所以每个邮箱和电话都必须出现在识别出的文字里（去掉空格和标点后比较，架构师 2026-12-25）。
    其他字段里夹带的邮箱或电话同样检查，不合格时整个字段去掉。
    """
    text = _squash(card_text)
    dropped = 0

    def on_card(value: str) -> bool:
        return bool(_squash(value)) and _squash(value) in text

    def check(value: str | None) -> str | None:
        nonlocal dropped
        if value is None:
            return None
        contacts = [item.value for kind in ("email", "phone") for item in _find(value, kind)]
        if all(on_card(item) for item in contacts):
            return value
        dropped += 1
        return None

    def keep(values: tuple[str, ...]) -> tuple[str, ...]:
        nonlocal dropped
        kept = tuple(value for value in values if on_card(value))
        dropped += len(values) - len(kept)
        return kept

    needs = {name: check(value) for name, value in card.needs.items()}
    checked = replace(
        card,
        **{name: check(getattr(card, name)) for name in (*IDENTITY_FIELDS, *NOTE_LABELS)},
        emails=keep(card.emails),
        phones=keep(card.phones),
        needs={name: value for name, value in needs.items() if value},
    )
    return checked, dropped


# ---- 三个入口 ----


def merge_card(
    base: Mapping[str, object],
    card: CardFacts,
    *,
    spoken: SpokenExtras | None = None,
    same_fields: frozenset[str] = frozenset(),
) -> CardMerge:
    """把名片内容并进 ``base``（口述整理后的完整字段，或客户已有资料）。

    ``same_fields``：模型认为两边说的是同一个东西、只是写法不同的项（“不莱梅”和“Bremen”）。
    只对 ``IDENTITY_FIELDS`` 有效，而且只去掉提示，不影响用哪个值（架构师 2026-12-25）；
    其他项即使列在里面也照常比较。
    """
    if not set(card.needs) <= set(NEED_FIELDS):
        raise ValueError("Unknown need field on the card")
    spoken = spoken or SpokenExtras()
    fields = dict(base)
    conflicts: list[SourceConflict] = []
    omitted: list[str] = []

    for name in IDENTITY_FIELDS:
        value, current = getattr(card, name), fields.get(name)
        if not value:
            continue
        same = _covers if name in SHORT_NAME_FIELDS else _same_words
        if current and name not in same_fields and not same(value, current):
            conflicts.append(SourceConflict(name, name, value, current, "card"))
        fields[name] = value

    for kind, values, same in (
        ("email", card.emails, _same_email),
        ("phone", card.phones, _same_phone),
    ):
        if not values:
            continue
        text, conflict = _merge_contact(fields.get("contact_details") or "", kind, values, same)
        if len(text) > FIELD_LIMIT:
            omitted.append(kind)
            continue
        fields["contact_details"] = text
        if conflict:
            conflicts.append(conflict)

    for name, value in card.needs.items():
        current = fields.get(name)
        if not current:
            fields[name] = value
        elif not _same_words(value, current):
            conflicts.append(SourceConflict(name, name, value, current, "spoken"))

    notes = fields.get("notes") or ""

    def write(name: str, label: str, value: str) -> bool:
        nonlocal notes
        updated = _set_note(notes, label, value)
        if len(updated) > FIELD_LIMIT:
            omitted.append(name)
            return False
        notes = updated
        return True

    if card.phones:
        # 资料没有单独的 WhatsApp 字段：和名片电话不同的号码写进备注（PO 2026-12-25）。
        contacts, numbers = _take_whatsapp(fields.get("contact_details") or "", card.phones)
        known = _note_value(notes, WHATSAPP_LABEL)
        listed = known.split("、") if known else []
        for number in numbers:
            if not any(_same_phone(number, item) for item in listed):
                listed.append(number)
        moved = _set_note(notes, WHATSAPP_LABEL, "、".join(listed))
        # 备注放不下时号码留在联系方式里，不丢，也不算没写进去。
        if numbers and len(moved) <= FIELD_LIMIT:
            notes, fields["contact_details"] = moved, contacts or None

    for name, label in NOTE_LABELS.items():
        value = getattr(card, name)
        current = _note_value(notes, label)
        if name == "job_title" and spoken.job_title:
            current = _one_line(spoken.job_title)
        if not value:
            # 名片没写职位：口述的职位也放进备注，已经在备注里的不重复写。
            if name == "job_title" and current and current not in notes:
                write(name, label, current)
            continue
        value = _one_line(value)
        same = _same_website if name == "website" else _same_words
        if write(name, label, value) and current and not same(value, current):
            conflicts.append(SourceConflict(name, "notes", value, current, "card"))

    known = _note_value(notes, TARGET_MARKET_LABEL)
    markets = known.split("、") if known else []
    added = [item for item in map(_one_line, spoken.target_markets) if item not in markets]
    if added:
        write("target_market", TARGET_MARKET_LABEL, "、".join([*markets, *added]))

    fields["notes"] = notes or None
    return CardMerge(fields, tuple(conflicts), tuple(omitted))


def keep_card(
    baseline: Mapping[str, object], proposed: Mapping[str, object], card: CardFacts
) -> CardMerge:
    """这次只有口述，而客户以前拍过名片：名片的值仍然优先，不同时提示。

    ``baseline`` 是整理前的资料，``proposed`` 是口述更新后的资料。只保护 ``baseline`` 里还在用的
    名片值：用户已经改掉的不再拿出来比。口述明确清空的字段（``proposed`` 为空）照常清空。
    """

    def in_use(name: str) -> str | None:
        value = getattr(card, name)
        return value if value and proposed.get(name) and baseline.get(name) == value else None

    contacts = str(baseline.get("contact_details") or "")
    if not proposed.get("contact_details"):
        contacts = ""
    emails, phones = _find(contacts, "email"), _find(contacts, "phone")
    notes = str(baseline.get("notes") or "") if proposed.get("notes") else ""

    def note_in_use(name: str) -> str | None:
        value = getattr(card, name)
        same = value and _note_value(notes, NOTE_LABELS[name]) == _one_line(value)
        return value if same else None

    active = replace(
        card,
        **{name: in_use(name) for name in IDENTITY_FIELDS},
        **{name: note_in_use(name) for name in NOTE_LABELS},
        emails=tuple(v for v in card.emails if any(_same_email(v, i.value) for i in emails)),
        phones=tuple(v for v in card.phones if any(_same_phone(v, i.value) for i in phones)),
        # 需求类以口述为准，不需要保护。
        needs={},
    )
    return merge_card(proposed, active)


def carry_conflicts(
    previous: tuple[SourceConflict, ...],
    fields: Mapping[str, object],
    new: tuple[SourceConflict, ...],
) -> tuple[SourceConflict, ...]:
    """新草稿的全部冲突项：旧草稿上还没处理的，加上这次新产生的。

    旧的一项在两种情况下不再带：同一内容有了新的冲突；默认值已经不在资料里（用户改选过，
    或被之后的记录更新）。只用于从待确认草稿接着整理；已确认的资料不带旧冲突。
    """
    replaced = {item.field for item in new}

    def still_open(item: SourceConflict) -> bool:
        current = str(fields.get(item.target) or "")
        shown = item.card if item.default == "card" else item.spoken
        return shown == current if item.target == item.field else shown in current

    return (
        *(item for item in previous if item.field not in replaced and still_open(item)),
        *new,
    )
