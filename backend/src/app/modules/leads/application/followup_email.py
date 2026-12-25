"""英文跟进邮件草稿用例（EA-10）：已确认资料 → 模型写主题和正文 → 守卫检查 → 程序拼成整封信。

模型只写主题和正文段落。称呼、落款、收件人和占位符都由这里拼，所以模型没有机会写错客户姓名、
猜性别或编造发件人；发件人资料和客户联系方式也因此不需要发给模型。

副作用：只有 ``writer.write`` 会联网（最多两次）。不读写数据库，不发邮件，不改客户资料；
调用方先在短事务里读好资料、结束事务，再调用这里。

.NET 类比：``EmailWriter`` 相当于注入的接口。差别是 Protocol 按结构匹配，实现类不用声明继承它。
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, fields
from typing import Annotated, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field

from app.modules.leads.application.contracts import LeadFieldsV1, stored_fields
from app.modules.leads.application.email_guard import RULE_HINTS, EmailFacts, violations
from app.shared.domain.errors import Conflict

CUSTOMER_EMAIL = "[Customer Email]"
#: 展会名称含中文等非拉丁文字、或没有拉丁字母时，给模型的泛称（PO Q6）。
GENERIC_EXHIBITION = "the recent trade show"
YOUR_NAME = "[Your Name]"
YOUR_COMPANY = "[Your Company]"
YOUR_SIGNATURE = "[Your Signature]"

#: 第一次加重写一次。
MAX_ATTEMPTS = 2
MALFORMED = "INVALID_MODEL_OUTPUT"
UNSUPPORTED = "EMAIL_UNSUPPORTED_FACTS"

UsableField = Literal[
    "company",
    "product",
    "requirements",
    "quantity",
    "delivery_requirement",
    "next_action",
    "follow_up_date",
]
# 正则里的 \S 保证不是空白；主题不许换行，避免写进 mailto 或邮件头时多出一行。
Subject = Annotated[str, Field(min_length=1, max_length=150, pattern=r"^[^\r\n]+$")]
Paragraph = Annotated[str, Field(min_length=1, max_length=1200)]


class EmailCopyV1(BaseModel):
    """模型的输出契约：主题、正文段落，以及自己用了哪些字段。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    subject: Subject
    paragraphs: list[Paragraph] = Field(min_length=1, max_length=6)
    used_fields: list[UsableField]


class EmailWriteFailed(Exception):
    """安全的失败码，不包含供应商响应或客户资料。"""

    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


class EmailWriter(Protocol):
    """模型边界。``feedback`` 第一次为空，重写时说明上次违反了哪些规则。

    输出不符合 ``EmailCopyV1`` 时抛 ``EmailWriteFailed("INVALID_MODEL_OUTPUT")``，会重写一次；
    其他失败（没配置、超时、供应商报错）用各自的码，不在这里重试。
    """

    async def write(self, facts: EmailFacts, feedback: str) -> EmailCopyV1: ...


@dataclass(frozen=True)
class Sender:
    """发件人资料：英文名和签名来自本人，公司英文名来自团队；没填就是空字符串。

    ``name`` 是专门用于邮件落款的英文名（PO Q1），不是应用里的显示名：显示名是同事认得的中文名，
    没填时还会退回邮箱前缀，写进落款就成了编造的发件人。
    """

    name: str
    company: str
    signature: str


@dataclass(frozen=True)
class FollowupEmail:
    """``placeholders`` 按出现顺序列出还要用户补的占位符；``used_fields`` 是用到的已确认字段。"""

    to: str
    subject: str
    body: str
    placeholders: tuple[str, ...]
    used_fields: tuple[str, ...]


async def write_followup_email(
    confirmed_data: object, exhibition_name: str, sender: Sender, writer: EmailWriter
) -> FollowupEmail:
    """写一封草稿；``confirmed_data`` 是客户已确认的资料，不接受待确认草稿。

    失败：没确认过 → 409 ``LEAD_NOT_CONFIRMED``；已存资料不合规 → 409 ``STORED_DATA_INVALID``；
    模型失败或两次都没通过检查 → ``EmailWriteFailed``。没通过检查的草稿不会返回给用户。
    """
    if confirmed_data is None:
        raise Conflict("资料确认后才能写跟进邮件，因为邮件只用已确认的内容。", "LEAD_NOT_CONFIRMED")
    lead = LeadFieldsV1.model_validate(stored_fields(confirmed_data))
    facts = email_facts(lead, exhibition_name)
    copy = await _checked_copy(facts, writer)
    return _assemble(copy, lead, facts, sender)


def email_facts(lead: LeadFieldsV1, exhibition_name: str) -> EmailFacts:
    """挑出可以给模型的字段。备注、负责人、目标价等可能是内部信息，不给（QA V5、TC-MAIL-03）。"""
    return EmailFacts(
        company=lead.company or None,
        product=lead.product or None,
        requirements=lead.requirements or None,
        quantity=lead.quantity or None,
        delivery_requirement=lead.delivery_requirement or None,
        next_action=lead.next_action or None,
        follow_up_date=lead.follow_up_date,
        exhibition_name=exhibition_in_english(exhibition_name),
    )


def exhibition_in_english(name: str) -> str:
    """展会名称按用户填的写；含非拉丁文字时换成泛称。

    由程序判断而不是写在提示词里：译名（“广交会”译成什么）是记录里没有的事实，守卫也查不出译错。
    中英混写也用泛称，否则模型会去翻译其中的中文，或把中文留在英文信里。
    """
    letters = [char for char in name if char.isalpha()]
    latin = all(unicodedata.name(char, "").startswith("LATIN") for char in letters)
    return name.strip() if letters and latin else GENERIC_EXHIBITION


async def _checked_copy(facts: EmailFacts, writer: EmailWriter) -> EmailCopyV1:
    feedback, code = "", MALFORMED
    for _ in range(MAX_ATTEMPTS):
        try:
            copy = await writer.write(facts, feedback)
        except EmailWriteFailed as exc:
            if exc.code != MALFORMED:
                raise
            code, feedback = MALFORMED, "上次的结果不符合 JSON Schema，请按要求重写。"
            continue
        broken = violations(copy.subject, copy.paragraphs, facts)
        if not broken:
            return copy
        code = UNSUPPORTED
        feedback = "上次的邮件不能用：" + "；".join(RULE_HINTS[rule] for rule in broken) + "。"
    raise EmailWriteFailed(code)


def _assemble(
    copy: EmailCopyV1, lead: LeadFieldsV1, facts: EmailFacts, sender: Sender
) -> FollowupEmail:
    """拼成整封信。用全名称呼，不猜 Mr./Ms.；没有姓名时用中性的 Hello。"""
    to = first_email(lead.contact_details) or CUSTOMER_EMAIL
    contact = " ".join((lead.contact_name or "").split())
    sign_off = (
        sender.name.strip() or YOUR_NAME,
        sender.company.strip() or YOUR_COMPANY,
        sender.signature.strip() or YOUR_SIGNATURE,
    )
    body = "\n\n".join(
        [
            f"Dear {contact}," if contact else "Hello,",
            *copy.paragraphs,
            "\n".join(["Best regards,", *sign_off]),
        ]
    )
    used = {name for name in copy.used_fields if getattr(facts, name) is not None}
    return FollowupEmail(
        to=to,
        subject=copy.subject,
        body=body,
        placeholders=tuple(
            value
            for value, placeholder in zip(
                (to, *sign_off),
                (CUSTOMER_EMAIL, YOUR_NAME, YOUR_COMPANY, YOUR_SIGNATURE),
                strict=True,
            )
            if value == placeholder
        ),
        used_fields=(
            *(("contact_name",) if contact else ()),
            *(field.name for field in fields(facts) if field.name in used),
        ),
    )


def first_email(contact_details: str | None) -> str | None:
    """联系方式里的第一个邮箱；字符范围不含 ``?``、``&``，拼 mailto 时不会带出额外参数。"""
    match = re.search(
        r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}",
        unicodedata.normalize("NFKC", contact_details or ""),
    )
    return match.group() if match else None
