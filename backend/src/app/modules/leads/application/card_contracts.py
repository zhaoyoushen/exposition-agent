"""名片提取的数据边界（EA-09）：模型输入输出，以及草稿上两列 jsonb 的校验。

名片用单独的一次模型调用提取，不改现有的提取提示词和输出格式（v1、v2）。模型只回答
“名片上写了什么”；和口述不同时听谁的，由 ``card_merge`` 决定。

``CardFactsV1`` 同时是模型输出的一部分和 ``lead_drafts.card_facts`` 的存储格式；字段必须出现，
null 表示名片上没有（和 ``LeadFieldsV1`` 相同的约定，默认值会掩盖模型漏掉的字段）。
"""

from collections.abc import Mapping
from dataclasses import asdict, dataclass
from typing import Annotated, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

from app.modules.leads.application.card_merge import (
    IDENTITY_FIELDS,
    CardFacts,
    SourceConflict,
    SpokenExtras,
)
from app.shared.domain.errors import Conflict

CARD_PROMPT_VERSION = "card-extraction-v1"
CARD_SCHEMA_VERSION = "card-facts-v1"

CardText = Annotated[str, Field(max_length=500)]
IdentityField = Literal["company", "contact_name", "country", "city"]


class CardFactsV1(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    company: CardText | None
    contact_name: CardText | None
    country: CardText | None
    city: CardText | None
    emails: list[CardText]
    phones: list[CardText]
    job_title: CardText | None
    address: CardText | None
    website: CardText | None
    business_type: CardText | None
    product: CardText | None

    def to_facts(self) -> CardFacts:
        needs = {
            name: value for name in ("business_type", "product") if (value := getattr(self, name))
        }
        return CardFacts(
            company=self.company or None,
            contact_name=self.contact_name or None,
            country=self.country or None,
            city=self.city or None,
            emails=tuple(value for value in self.emails if value),
            phones=tuple(value for value in self.phones if value),
            job_title=self.job_title or None,
            address=self.address or None,
            website=self.website or None,
            needs=needs,
        )


class CardExtractionV1(BaseModel):
    """名片提取的输出。``card`` 只能来自名片文字；其余三项来自口述或两边的比较。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    card: CardFactsV1
    spoken_job_title: CardText | None
    target_markets: list[CardText]
    same_fields: list[IdentityField]


@dataclass(frozen=True)
class CardExtractionInput:
    """``card_text`` 和口述的内容分开放：模型只能从 ``card_text`` 取名片的值。

    ``spoken_text``：这一批里的录音和打字；``spoken_values``：口述整理后的公司、姓名、城市、国家，
    只用来判断 ``same_fields``，所以不传联系方式。
    """

    card_text: str
    spoken_text: str
    spoken_values: Mapping[str, str | None]

    @classmethod
    def build(cls, card_text: str, spoken_text: str, fields: Mapping) -> "CardExtractionInput":
        return cls(card_text, spoken_text, {name: fields.get(name) for name in IDENTITY_FIELDS})


@dataclass(frozen=True)
class CardExtractionResult:
    """``dropped_contacts``：名片文字里找不到而去掉的邮箱、电话个数（只用于日志）。"""

    card: CardFacts
    spoken: SpokenExtras
    same_fields: frozenset[str]
    model_id: str
    token_usage: dict
    calls: int
    dropped_contacts: int = 0


class CardExtractor(Protocol):
    async def extract_card(self, source: CardExtractionInput) -> CardExtractionResult: ...


# ---- lead_drafts.card_facts / source_conflicts ----


class SourceConflictV1(BaseModel):
    model_config = ConfigDict(extra="forbid")
    field: Literal[
        "company",
        "contact_name",
        "country",
        "city",
        "email",
        "phone",
        "job_title",
        "address",
        "website",
        "business_type",
        "product",
    ]
    target: Literal[
        "company",
        "contact_name",
        "country",
        "city",
        "contact_details",
        "notes",
        "business_type",
        "product",
    ]
    card: str
    spoken: str
    default: Literal["card", "spoken"]


_CONFLICTS = TypeAdapter(list[SourceConflictV1])


def dump_card_facts(card: CardFacts | None) -> dict | None:
    if card is None:
        return None
    data = asdict(card)
    needs = data.pop("needs")
    return CardFactsV1.model_validate(
        {
            **data,
            "emails": list(card.emails),
            "phones": list(card.phones),
            "business_type": needs.get("business_type"),
            "product": needs.get("product"),
        }
    ).model_dump(mode="json")


def dump_conflicts(conflicts: tuple[SourceConflict, ...]) -> list[dict] | None:
    """没有冲突时存 NULL，不存空数组：一种状态只有一种写法。"""
    if not conflicts:
        return None
    return [SourceConflictV1(**asdict(item)).model_dump(mode="json") for item in conflicts]


def _invalid_stored() -> Conflict:
    # 和 contracts.stored_fields 同一个错误码和说明：409，不是 500；不带内容。
    return Conflict(
        "这个客户已保存的资料格式不正确，暂时无法整理或修改，请联系管理员处理。",
        "STORED_DATA_INVALID",
    )


def load_card_facts(data: object) -> CardFacts | None:
    if data is None:
        return None
    try:
        return CardFactsV1.model_validate(data).to_facts()
    except ValidationError:
        raise _invalid_stored() from None


def load_conflicts(data: object) -> tuple[SourceConflict, ...]:
    if data is None:
        return ()
    try:
        return tuple(
            SourceConflict(**item.model_dump()) for item in _CONFLICTS.validate_python(data)
        )
    except ValidationError:
        raise _invalid_stored() from None
