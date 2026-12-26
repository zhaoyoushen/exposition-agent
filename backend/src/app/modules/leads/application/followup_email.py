"""英文跟进邮件草稿用例（EA-10）：已确认资料 → 模型写主题和正文 → 守卫检查 → 程序拼成整封信。

模型只写主题和正文段落。称呼、落款、收件人和占位符都由这里拼，所以模型没有机会写错客户姓名、
猜性别或编造发件人；发件人资料和客户联系方式也因此不需要发给模型。

副作用：只有 ``writer.write`` 会联网（最多两次）。不读写数据库，不发邮件，不改客户资料；
调用方先在短事务里读好资料、结束事务，再调用这里。

.NET 类比：``EmailWriter`` 相当于注入的接口。差别是 Protocol 按结构匹配，实现类不用声明继承它。
"""

from __future__ import annotations

import asyncio
import logging
import re
import unicodedata
from dataclasses import dataclass, field
from time import perf_counter
from typing import Annotated, Literal, Protocol
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.modules.leads.application.contracts import LeadFieldsV1, stored_fields
from app.modules.leads.application.email_guard import (
    SHOW_TOKEN,
    EmailFacts,
    rewrite_hints,
    violations,
)
from app.shared.domain.errors import Conflict, Unavailable

logger = logging.getLogger("uvicorn.error")

YOUR_NAME = "[Your Name]"
COMPANY_NAME = "[Company Name]"
YOUR_SIGNATURE = "[Your Signature]"

#: 第一次加重写一次。
MAX_ATTEMPTS = 2
#: 整个请求的上限（秒），排队等名额的时间也算在内。
TOTAL_TIMEOUT = 45.0
#: 一个进程里同时写几封；和后台整理的 PROCESSING_CONCURRENCY 分开。
MAX_CONCURRENT = 2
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
#: 给模型的客户字段，只在这里维护。备注、负责人、目标价等可能是内部信息，不给（QA V5、TC-MAIL-03）。
EMAIL_FIELDS = (
    "company",
    "product",
    "requirements",
    "quantity",
    "delivery_requirement",
    "next_action",
    "follow_up_date",
)
Subject = Annotated[str, Field(min_length=1, max_length=150)]
Paragraph = Annotated[str, Field(min_length=1, max_length=1200)]


class EmailCopyV1(BaseModel):
    """模型的输出契约：主题、正文段落，以及自己用了哪些字段。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    subject: Subject
    paragraphs: list[Paragraph]
    used_fields: list[UsableField]

    # 下面两条不写进 JSON Schema：部分供应商的严格模式不支持 pattern 和 maxItems。
    @field_validator("subject")
    @classmethod
    def one_line(cls, value: str) -> str:
        """主题不许换行，避免写进 mailto 时多出一行。"""
        if len(value.splitlines()) != 1:
            raise ValueError("subject must be one line")
        return value

    @field_validator("paragraphs")
    @classmethod
    def paragraph_count(cls, value: list[str]) -> list[str]:
        if not 1 <= len(value) <= 6:
            raise ValueError("1 to 6 paragraphs")
        return value


@dataclass(frozen=True)
class WrittenCopy:
    copy: EmailCopyV1
    model_id: str
    token_usage: dict


class EmailWriteFailed(Exception):
    """安全的失败码，不包含供应商响应或客户资料。"""

    def __init__(self, code: str, token_usage: dict | None = None):
        self.code, self.token_usage = code, token_usage or {}
        super().__init__(code)


class EmailWriter(Protocol):
    """模型边界。``feedback`` 第一次为空，重写时说明上次违反了哪些规则。

    输出不符合 ``EmailCopyV1`` 时抛 ``EmailWriteFailed("INVALID_MODEL_OUTPUT")``，会重写一次；
    没配置用 ``MODEL_NOT_CONFIGURED``，超时用 ``PROVIDER_TIMEOUT``；这些和其他供应商错误都不重试。
    """

    async def write(self, facts: EmailFacts, feedback: str) -> WrittenCopy: ...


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
    """``to`` 为 None 表示客户资料里没有邮箱；``placeholders`` 是正文里还要用户补的发件人资料；
    ``used_fields`` 是用到的已确认字段。
    """

    to: str | None
    subject: str
    body: str
    placeholders: tuple[str, ...]
    used_fields: tuple[str, ...]


@dataclass
class _Trace:
    """一次生成的诊断数据，只含规则代号、次数和用量，不含任何内容。"""

    calls: int = 0
    rules: list[str] = field(default_factory=list)
    model_id: str = "none"
    tokens: int = 0


#: 内部失败码 → (接口错误码, 说明, 能不能重试)。不在表里的都算生成失败。
_FAILURES = {
    "MODEL_NOT_CONFIGURED": (
        "EMAIL_MODEL_NOT_CONFIGURED",
        "AI 服务暂时用不了，请稍后再试。",
        False,
    ),
    "PROVIDER_TIMEOUT": ("EMAIL_GENERATION_TIMEOUT", "AI 服务暂时没响应。", True),
}
_FAILED = ("EMAIL_GENERATION_FAILED", "AI 服务暂时没响应。", True)


_STORED_DATA_INVALID = "这位客户已保存的资料格式不正确，暂时写不了邮件，请联系管理员处理。"


async def generate_followup_email(
    lead_id: UUID,
    confirmed_data: object,
    exhibition_name: str,
    sender: Sender,
    writer: EmailWriter,
    slots: asyncio.Semaphore,
) -> FollowupEmail:
    """写一封草稿；``confirmed_data`` 是客户已确认的资料，不接受待确认草稿。

    ``slots`` 是进程级名额（``MAX_CONCURRENT``）：没有名额时排队，排队也算在 ``TOTAL_TIMEOUT`` 里。

    失败：没确认过 → 409 ``LEAD_NOT_CONFIRMED``；已存资料不合规 → 409 ``STORED_DATA_INVALID``；
    模型没配置、超时、报错或两次都没通过检查 → 503 ``Unavailable``。没通过检查的草稿不会返回给用户。
    每次调用模型后记一行日志，只有编号、规则代号、次数、耗时、模型和用量。
    """
    if confirmed_data is None:
        raise Conflict("资料确认后才能写跟进邮件，因为邮件只用已确认的内容。", "LEAD_NOT_CONFIRMED")
    try:
        lead = LeadFieldsV1.model_validate(stored_fields(confirmed_data))
    except Conflict as exc:
        # 只换成写邮件的说法，错误码不变；整理和修改仍用 stored_fields 原来那句（Designer）。
        raise Conflict(_STORED_DATA_INVALID, exc.code) from None
    facts = email_facts(lead)
    trace, outcome, started = _Trace(), "cancelled", perf_counter()
    try:
        async with asyncio.timeout(TOTAL_TIMEOUT), slots:
            copy = await _checked_copy(facts, writer, trace)
        outcome = "ok"
    except (EmailWriteFailed, TimeoutError) as exc:
        outcome = exc.code if isinstance(exc, EmailWriteFailed) else "PROVIDER_TIMEOUT"
        code, message, retryable = _FAILURES.get(outcome, _FAILED)
        raise Unavailable(code, message, retryable=retryable) from None
    finally:
        logger.info(
            "followup_email lead_id=%s outcome=%s calls=%s rules=%s model=%s tokens=%s "
            "duration_ms=%.1f",
            lead_id,
            outcome,
            trace.calls,
            ",".join(trace.rules) or "none",
            trace.model_id,
            trace.tokens,
            (perf_counter() - started) * 1000,
        )
    return _assemble(copy, lead, facts, sender, exhibition_in_english(exhibition_name))


def email_facts(lead: LeadFieldsV1) -> EmailFacts:
    """挑出可以给模型的字段（``EMAIL_FIELDS``），空字符串当作没有；展会名称不给模型。"""
    values = {name: getattr(lead, name) or None for name in EMAIL_FIELDS}
    return EmailFacts(**values)


def exhibition_in_english(name: str) -> str | None:
    """展会名称里用户写的英文部分；没有就返回 None，邮件写泛称（PO Q6、2026-12-25 补充）。

    - 全是拉丁文字：原样返回。
    - 中英混写：只取英文那一段，一个字不加不改；挨着中文的数字（“第135届”“2027年”）跟着中文去掉。
      英文不止一段、只有单个字母或括号不成对时，拼不出用户写的名称，返回 None。
    - 只有中文：返回 None。

    译名（“广交会”译成什么）是记录里没有的事实。模型看不到展会名称，只写记号，由
    ``put_show_name`` 换成这里的结果；它自己写的展会由守卫的 ``show_name`` 规则拦下。
    """
    foreign = "".join({c for c in name if c.isalpha() and not _is_latin(c)})
    if not foreign:
        return name.strip() if any(c.isalpha() for c in name) else None
    other = f"[{re.escape(foreign)}]"
    bare = re.sub(rf"(?<={other})\d+|\d+(?={other})", " ", name)
    parts = [part for part in re.split(f"{other}+", bare) if any(c.isalpha() for c in part)]
    if len(parts) != 1:
        return None
    part = parts[0].strip(_SEPARATORS)
    if part[:1] in "(（" and part[-1:] in ")）":
        part = part[1:-1]
    part = part.rstrip("(（").lstrip(")）").strip(_SEPARATORS)
    balanced = len(re.findall("[(（]", part)) == len(re.findall("[)）]", part))
    return part if balanced and re.search(r"[^\W\d_]{2}", part) else None


#: 中文和英文名称之间常见的分隔符，不属于英文名称。
_SEPARATORS = " \t\u3000-–—|/·,，、:：;；。《》【】“”"


def _is_latin(char: str) -> bool:
    return unicodedata.name(char, "").startswith("LATIN")


async def _checked_copy(facts: EmailFacts, writer: EmailWriter, trace: _Trace) -> EmailCopyV1:
    feedback, code = "", MALFORMED
    for _ in range(MAX_ATTEMPTS):
        trace.calls += 1
        try:
            written = await writer.write(facts, feedback)
        except EmailWriteFailed as exc:
            trace.tokens += exc.token_usage.get("total_tokens", 0)
            if exc.code != MALFORMED:
                raise
            code, feedback = MALFORMED, "上次的结果不符合 JSON Schema，请按要求重写。"
            continue
        trace.model_id = written.model_id
        trace.tokens += written.token_usage.get("total_tokens", 0)
        copy = written.copy
        broken = violations(copy.subject, copy.paragraphs, facts)
        if not broken:
            return copy
        trace.rules += broken
        code = UNSUPPORTED
        hints = rewrite_hints(broken, copy.subject, copy.paragraphs, facts)
        feedback = "上次的邮件不能用：" + "；".join(hints) + "。"
    raise EmailWriteFailed(code)


GENERIC_SHOW = "the recent trade show"
_SHOW = re.compile(
    rf"(?P<start>(?:^|[.!?])\s*)?(?:\b(?:the|an?)\s+)?{re.escape(SHOW_TOKEN)}", re.IGNORECASE
)


def put_show_name(text: str, name: str | None) -> str:
    """把展会记号换成用户写的英文名称，没有就写泛称；记号前的冠词去掉，泛称在句首时大写。

    在守卫之后执行：名称是用户写的，不查里面的数字和缩写。
    """

    def replacement(match: re.Match[str]) -> str:
        start = match["start"]
        generic = GENERIC_SHOW if start is None else "T" + GENERIC_SHOW[1:]
        return (start or "") + (name or generic)

    return _SHOW.sub(replacement, text)


def _assemble(
    copy: EmailCopyV1, lead: LeadFieldsV1, facts: EmailFacts, sender: Sender, show: str | None
) -> FollowupEmail:
    """拼成整封信。用全名称呼，不猜 Mr./Ms.；没有姓名时用中性的 Hello。"""
    contact = " ".join((lead.contact_name or "").split())
    details = (
        (sender.name, YOUR_NAME),
        (sender.company, COMPANY_NAME),
        (sender.signature, YOUR_SIGNATURE),
    )
    sign_off = [value.strip() or placeholder for value, placeholder in details]
    body = "\n\n".join(
        [
            f"Dear {contact}," if contact else "Hello,",
            *(put_show_name(paragraph, show) for paragraph in copy.paragraphs),
            "\n".join(["Best regards,", *sign_off]),
        ]
    )
    used = [
        name
        for name in EMAIL_FIELDS
        if name in copy.used_fields and getattr(facts, name) is not None
    ]
    return FollowupEmail(
        to=first_email(lead.contact_details),
        subject=put_show_name(copy.subject, show),
        body=body,
        placeholders=tuple(placeholder for value, placeholder in details if not value.strip()),
        used_fields=(*(("contact_name",) if contact else ()), *used),
    )


def first_email(contact_details: str | None) -> str | None:
    """联系方式里的第一个邮箱；字符范围不含 ``?``、``&``，拼 mailto 时不会带出额外参数。"""
    match = re.search(
        r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}",
        unicodedata.normalize("NFKC", contact_details or ""),
    )
    return match.group() if match else None
