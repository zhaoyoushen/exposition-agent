"""模型与 HTTP 共用的数据边界；领域状态本身不依赖 LangChain。

Pydantic 类似带运行时验证的 DTO。字段必须出现，null 才表示未知；
默认值会掩盖模型遗漏字段，因此本 schema 不给字段设置默认值。
"""

from dataclasses import dataclass
from datetime import date, datetime
from typing import Annotated, Literal, Protocol

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    PrivateAttr,
    ValidationError,
    field_validator,
    model_validator,
)

from app.shared.domain.errors import Conflict

Text = Annotated[str, Field(max_length=2000)]

LeadFieldName = Literal[
    "company",
    "contact_name",
    "country",
    "city",
    "contact_details",
    "business_type",
    "product",
    "requirements",
    "quantity",
    "moq",
    "target_price",
    "delivery_requirement",
    "next_action",
    "owner_name",
    "follow_up_date",
    "follow_up_date_raw",
    "notes",
]


class LeadFieldsV1(BaseModel):
    """固定输出契约；数量与报价保留原单位，禁止模型写权限等系统属性。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    company: Text | None
    contact_name: Text | None
    country: Text | None
    city: Text | None
    contact_details: Text | None
    business_type: Text | None
    product: Text | None
    requirements: Text | None
    quantity: Text | None
    moq: Text | None
    target_price: Text | None
    delivery_requirement: Text | None
    next_action: Text | None
    owner_name: Text | None
    follow_up_date: date | None
    follow_up_date_raw: Text | None
    notes: Text | None


def stored_fields(data: object) -> dict:
    """校验并规范化数据库里已存的字段（确认资料或草稿），返回 ``model_dump`` 结果。

    数据库只检查“是 JSON 对象”，字段清单只在 LeadFieldsV1 维护（ADR 0014，QA EA-QA-06）。
    存量数据不合规（例如被绕过服务层写入）时返回 409 ``STORED_DATA_INVALID``，而不是 500；
    异常消息不包含字段内容。
    """
    try:
        return LeadFieldsV1.model_validate(data).model_dump(mode="json")
    except ValidationError:
        raise Conflict(
            "这个客户已保存的资料格式不正确，暂时无法整理或修改，请联系管理员处理。",
            "STORED_DATA_INVALID",
        ) from None


class LeadPatchV1(LeadFieldsV1):
    """增量模型边界：完整候选字段 + 明确变更名单。名单外的候选值不会生效。"""

    changed_fields: list[LeadFieldName] = Field(max_length=17)

    @field_validator("changed_fields")
    @classmethod
    def unique_changes(cls, value: list[LeadFieldName]) -> list[LeadFieldName]:
        if len(value) != len(set(value)):
            raise ValueError("changed_fields must be unique")
        return value


#: EA-12：每次识别最多保留几位客户。列表长度不写进 JSON Schema（部分供应商的严格模式不支持
#: ``maxItems``），超过时在这里截断而不是判为格式错误——多于 2 位已经足够触发提示，
#: 不值得为此多花一次格式修复调用。
MAX_CUSTOMER_MENTIONS = 5


class CustomerMention(BaseModel):
    """EA-12：模型识别到的一位买方客户，只用于提示里显示“AI 识别到：”。

    ``name`` 是原文里的称呼（可能只有名或职务），``detail`` 是一句区分说明（国家、公司类型等）。
    不是客户资料字段，不进入草稿、确认资料和导出。
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: Annotated[str, Field(max_length=100)] | None
    detail: Annotated[str, Field(max_length=200)] | None


def _same_customer(a: CustomerMention, b: CustomerMention) -> bool:
    """同一位客户：名字相同（忽略大小写和首尾空格），说明不冲突（相同，或有一边为空）。

    PO 2026-12-24 的规则写的是“公司不冲突”；提示里每位客户只有名字和一句区分说明
    （``detail``，国家、公司类型等），所以用说明代替公司。没有名字的不合并。
    """
    if not a.name or not b.name or a.name.casefold() != b.name.casefold():
        return False
    return not a.detail or not b.detail or a.detail.casefold() == b.detail.casefold()


def merge_mentions(mentions: list[CustomerMention]) -> list[CustomerMention]:
    """合并重复的客户（保留先出现的那一项和不为空的说明），顺序按第一次出现。"""
    merged: list[CustomerMention] = []
    for mention in mentions:
        same = next((kept for kept in merged if _same_customer(kept, mention)), None)
        if same is None:
            merged.append(mention)
        elif not same.detail and mention.detail:
            merged[merged.index(same)] = same.model_copy(update={"detail": mention.detail})
    return merged


def lenient_mentions(value: object) -> tuple[list[CustomerMention] | None, int]:
    """把模型给的 ``customers`` 整理成名单，返回 (名单, 丢掉的项数)。

    - 缺失或不是列表：(None, 0)，按“没有提示”处理（打开 v2 前必须修好的第 2 条）；
    - 是列表：逐项校验，不合格的项（多字段、名字超过 100 字、类型不对……）单独丢掉，
      不连累整张名单；再合并重复的客户（``merge_mentions``），最后只留前
      ``MAX_CUSTOMER_MENTIONS`` 位（PO 2026-12-24）。
    """
    if not isinstance(value, list):
        return None, 0
    kept: list[CustomerMention] = []
    dropped = 0
    for item in value:
        try:
            kept.append(CustomerMention.model_validate(item))
        except ValidationError:
            dropped += 1
    return merge_mentions(kept)[:MAX_CUSTOMER_MENTIONS], dropped


class _CustomersOptional:
    """v2 输出里 ``customers`` 不合格时不让整次运行失败（打开 v2 前必须修好的第 2 条）。

    为什么用 wrap 校验器、不把字段改成可选：发给模型的 JSON Schema 必须保持
    ``customers`` 必填（OpenRouter 严格模式要求所有字段必填），只有“收到之后怎么处理”放宽。
    缺字段、null、不是列表，都当作空名单（不出提示），并把 ``customers_invalid`` 置为 True；
    列表里某一项不合格只丢掉那一项（``customers_dropped``），重复的客户合并
    （``lenient_mentions``）。两种情况都由 ``invoke_extraction`` 记一条不含内容的警告。
    字段部分仍然严格：缺字段、多字段照旧走一次格式修复。

    .NET 类比：像自定义 ``JsonConverter`` 只接管一个属性的反序列化，失败时给默认值；
    不同的是这里在 Pydantic 校验管道里做，``handler`` 是“其余字段照常校验”的那一步。
    """

    _customers_invalid: bool = PrivateAttr(default=False)
    _customers_dropped: int = PrivateAttr(default=0)

    @model_validator(mode="wrap")
    @classmethod
    def lenient_customers(cls, data: object, handler):
        if not isinstance(data, dict):
            return handler(data)
        mentions, dropped = lenient_mentions(data.get("customers"))
        model = handler(
            {**data, "customers": [m.model_dump() for m in mentions] if mentions else []}
        )
        model._customers_invalid = mentions is None
        model._customers_dropped = dropped
        return model

    @property
    def customers_invalid(self) -> bool:
        """这次输出的 ``customers`` 缺失或不是列表（已按空名单处理）。"""
        return self._customers_invalid

    @property
    def customers_dropped(self) -> int:
        """名单里单独丢掉的不合格项数（只用于日志，不给用户看）。"""
        return self._customers_dropped


class LeadExtractionV2(_CustomersOptional, LeadFieldsV1):
    """输出 schema ``lead-fields-v2``：新客户的字段 + 本次输入里出现的买方客户（EA-12）。

    ``customers`` 只在模型边界存在；保存前剥掉，存储和导出仍按 ``LeadFieldsV1``。
    """

    customers: list[CustomerMention]


class LeadPatchV2(_CustomersOptional, LeadPatchV1):
    """输出 schema ``lead-patch-v2``：增量字段 + 本次新输入里出现的买方客户（EA-12）。"""

    customers: list[CustomerMention]


@dataclass(frozen=True)
class VersionFamily:
    """一组提示词和输出 schema 的版本号；运行行上如实记录（ADR 0017、技术方案）。

    ``detects_customers``：这一组的输出带 ``customers``（EA-12）。配置项 ``PROMPT_VERSION``
    选组：v1 不检测多位客户；v2 检测。默认 v1，真实模型语料验证通过、owner 批准后才改默认。
    """

    new: str
    update: str
    update_summary: str
    new_schema: str
    patch_schema: str
    detects_customers: bool


VERSION_FAMILIES: dict[str, VersionFamily] = {
    "lead-extraction-v1": VersionFamily(
        "lead-extraction-v1",
        "lead-update-v1",
        "lead-update-summary-v2",
        "lead-fields-v1",
        "lead-patch-v1",
        False,
    ),
    "lead-extraction-v2": VersionFamily(
        "lead-extraction-v2",
        "lead-update-v2",
        "lead-update-summary-v3",
        "lead-fields-v2",
        "lead-patch-v2",
        True,
    ),
}


#: 会检测多位客户的提示词版本（v2 组的新客户、补充、补充带摘要三个版本号）。运行行上记的
#: ``prompt_version`` 属于这里，就说明那次运行做过多位客户检测。由 ``VERSION_FAMILIES`` 推出，
#: 不另写一份版本列表。
DETECTING_PROMPT_VERSIONS: frozenset[str] = frozenset(
    version
    for family in VERSION_FAMILIES.values()
    if family.detects_customers
    for version in (family.new, family.update, family.update_summary)
)


def version_family(prompt_version: str) -> VersionFamily:
    """按提取器配置的 ``prompt_version`` 找版本组；未知版本按 v1（测试替身用自定义名字）。"""
    return VERSION_FAMILIES.get(prompt_version, VERSION_FAMILIES["lead-extraction-v1"])


def output_model(detect: bool, update: bool) -> type[BaseModel]:
    """结构化输出的 Pydantic 类型：三家适配器共用，避免各写一份选择逻辑。"""
    if detect:
        return LeadPatchV2 if update else LeadExtractionV2
    return LeadPatchV1 if update else LeadFieldsV1


@dataclass(frozen=True)
class ExportRow:
    """Excel 的一行（EA-02b）：已确认资料加三列。

    - ``record_time``：第一条记录的 ``captured_at``（带时区）；客户没有记录时为 None，单元格留空。
      换算到展会时区、截断到分钟由导出适配器做，这里保持原值；
    - ``exhibition_name``：展会当前名称；
    - ``recorder_name``：第一条记录录入人的当前显示名，没有记录时是客户创建人（与列表同一取法）。

    不含“时间已校正”标记（Q13，只在应用里显示）。
    """

    fields: dict
    record_time: datetime | None
    exhibition_name: str
    recorder_name: str


@dataclass(frozen=True)
class ExtractionInput:
    """一次提取的快照；baseline 优先取当前草稿，否则取已确认资料。

    ``inputs`` 是这次运行要整理的全部新记录（EA-05/06：一次运行可以覆盖多条，按序号从旧到新），
    每条带 ``sequence``、``content``、``recorded_at`` 和 ``captured_at``。``content`` /
    ``recorded_at`` 保持旧含义给现有提示词用：只有一条时就是这条记录本身；多条时 ``content``
    按顺序拼接并标出序号和采集时间，``recorded_at`` 是最后一条（触发记录）的**采集时间**
    （``captured_at``，EA-08：相对日期按采集时间解析；没有采集时间的旧数据退回接收时间）。
    字段名不改，提示词里“本条 recorded_at”说的就是这一刻。
    """

    content: str
    recorded_at: datetime
    timezone: str
    exhibition_name: str
    company_background: str
    product_glossary: str
    baseline: dict | None = None
    history: tuple[dict, ...] = ()
    omitted_history_count: int = 0
    history_summary: str | None = None
    summary_through_sequence: int = 0
    summary_version: int = 0
    unsummarized_history_count: int = 0
    inputs: tuple[dict, ...] = ()


@dataclass(frozen=True)
class ExtractionResult:
    fields: LeadFieldsV1
    model_id: str
    token_usage: dict
    calls: int
    changed_fields: tuple[str, ...] | None = None
    #: EA-12：v2 输出识别到的买方客户（``{"name", "detail"}``）；v1 输出为 None（没检测）。
    customers: tuple[dict, ...] | None = None


class ExtractionFailed(Exception):
    """安全的失败码，不包含供应商响应原文或客户输入。"""

    def __init__(
        self, code: str = "EXTRACTION_FAILED", *, calls: int = 0, token_usage: dict | None = None
    ):
        self.code = code
        self.calls = calls
        self.token_usage = token_usage or {}
        super().__init__(code)


class LeadExtractor(Protocol):
    model_id: str
    prompt_version: str

    async def extract(self, source: ExtractionInput) -> ExtractionResult: ...
