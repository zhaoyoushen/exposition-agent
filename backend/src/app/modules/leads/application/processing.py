"""后台 AI 整理的规则（EA-05 + EA-06，新 ADR 0017）：覆盖范围、登记运行、记录状态。

一句话：**每位客户，只要有记录没有进到基线草稿里，就恰好有一个未完成的运行（status='running'）
覆盖它们；没有这样的记录，就没有未完成的运行。** ``reconcile`` 是维持这条规则的唯一函数，
调用方必须已经锁住客户行（``repo.lead(id, lock=True)``），并在同一事务里调用。

覆盖范围（ADR 0014 增补 A.4 的修订，EA-06b）：
- 每份草稿记下它包含了哪些记录（``lead_drafts.included_message_ids``）；
- 客户的**基线草稿**：有待确认草稿就是它，否则是已确认的草稿
  （``leads.confirmed_draft_id``），都没有就是空；
- 一条记录“已整理” = 它的 ID 在基线草稿的集合里。按 ID 而不是序号：删除记录会留空号，
  新记录可能复用同一个序号，序号相同不能当作已整理。

为什么不建队列表或独立 worker（.NET 类比：没有用 Hangfire/Service Bus）：业务表都是
FORCE RLS，按“当前用户”隔离；跨团队找活的 worker 需要绕过 RLS 的身份，这正是 ADR 0014
刻意禁止的。所以运行状态就放在已有的 ``processing_runs`` 行里，执行者是 API 进程内的
内存执行器（``infrastructure/executor.py``），以登记运行的那位成员的身份执行。

失败语义：本模块只做数据库读写，不调用模型；``Conflict``/``NotFound`` 原样抛给调用方，
调用方的事务回滚，规则仍然成立。
"""

from __future__ import annotations

import logging
from dataclasses import asdict, dataclass, field
from typing import Literal
from uuid import UUID, uuid4

from app.modules.leads.application.card_contracts import CARD_PROMPT_VERSION, CARD_SCHEMA_VERSION
from app.modules.leads.application.card_run import CardPlan, is_card, plan_card
from app.modules.leads.application.context import ContextBuilder
from app.modules.leads.application.contracts import ExtractionInput, version_family
from app.modules.leads.application.ports import LeadRepository
from app.modules.leads.application.summaries import SummaryPlan, prepare_summary
from app.shared.domain.errors import Conflict

logger = logging.getLogger("uvicorn.error")

# ---- 常量：都在这里，PO/架构师改规则只改这一处 ----

#: 租约：``running`` 且 ``started_at`` 早于数据库 now() 减这么多秒，就算中断了（B.3 共用）。
LEASE_SECONDS = 120
#: 同一批记录最多尝试几次（attempt_no 1..3）。新记录或手动重试从 1 重新计。
MAX_ATTEMPTS = 3
#: 一次运行最多带几条新记录、多少字符（至少一条，单条超长也照样整理）。
BATCH_MAX_RECORDS = 10
BATCH_MAX_CHARS = 24_000
#: 新运行登记后等几秒再开始：让连续提交（离线同步、同组两半）合并成一次模型调用。
START_DELAY_SECONDS = 3.0
#: 自动重试前等待的秒数，键是要开始的 attempt_no。
RETRY_DELAY_SECONDS: dict[int, float] = {2: 5.0, 3: 30.0}
#: 一个进程里同时进行的模型调用上限（可由配置覆盖）。
DEFAULT_CONCURRENCY = 4

#: 自动重试的错误码（架构师 EA-05/06 第 7 节；PO 2026-12-23 同意供应商临时失败也自动重试）。
#: 中断和基线变化：
RETRY_INTERRUPTED = frozenset({"RUN_EXPIRED", "CONTEXT_CHANGED"})
#: 供应商临时失败：最多多花两次模型调用。
RETRY_TRANSIENT_PROVIDER = frozenset(
    {"EXTRACTION_TIMEOUT", "PROVIDER_RETRY_LATER", "PROVIDER_UNAVAILABLE", "MODEL_HTTP_ERROR"}
)
AUTO_RETRY_CODES = RETRY_INTERRUPTED | RETRY_TRANSIENT_PROVIDER
#: 基线变化时立即重试（新基线已经在库里，等待没有意义）。
IMMEDIATE_RETRY_CODES = frozenset({"CONTEXT_CHANGED"})
#: 失败类型（架构师 2026-12-23）：服务器把错误码映射成三种，前端只按类型显示文案，不认错误码。
#: 手动“重新整理”总是提供，包括 data_invalid（数据没修好时重试会在建输入时再次失败，不花模型调用）。
FAILURE_KINDS: dict[str, str] = {
    "MODEL_NOT_CONFIGURED": "not_configured",
    "STORED_DATA_INVALID": "data_invalid",
}
#: 其余错误码（含未知或缺失，以及供应商拒绝 PROVIDER_REJECTED）都是 temporary；它们都不自动重试。
DEFAULT_FAILURE_KIND = "temporary"
#: 被新运行替代。它不是失败的最终状态：替代时总有新的运行或已经没有要整理的记录。
SUPERSEDED = "SUPERSEDED"

RecordState = Literal["processed", "processing", "failed"]
FailureKind = Literal["temporary", "not_configured", "data_invalid"]
DeleteEffect = Literal["none", "rebuild", "discard"]


def failure_kind(error_code: str | None) -> FailureKind:
    return FAILURE_KINDS.get(error_code or "", DEFAULT_FAILURE_KIND)  # type: ignore[return-value]


def auto_retry_delay(error_code: str | None, next_attempt: int) -> float | None:
    """失败后是否自动重试：返回等待秒数；None 表示不自动重试（未知错误码也不重试）。"""
    if error_code not in AUTO_RETRY_CODES or next_attempt > MAX_ATTEMPTS:
        return None
    if error_code in IMMEDIATE_RETRY_CODES:
        return 0.0
    return RETRY_DELAY_SECONDS[next_attempt]


def fingerprint(lead: dict, pending: dict | None) -> dict:
    """基线指纹：客户版本 + 待确认草稿的 ID 和修订号。任一变化，登记时建的输入就过时了。"""
    return {
        "base_version": lead["version"],
        "draft_id": str(pending["id"]) if pending else None,
        "draft_revision": pending["revision"] if pending else None,
    }


def same_fingerprint(snapshot: dict | None, lead: dict, pending: dict | None) -> bool:
    current = fingerprint(lead, pending)
    snapshot = snapshot or {}
    return all(
        (str(snapshot.get(key)) if snapshot.get(key) is not None else None)
        == (str(value) if value is not None else None)
        for key, value in current.items()
    )


def input_ids(run: dict) -> list[str]:
    """运行的输入记录 ID（登记时写进 context_snapshot，之后不变）。"""
    return [str(item) for item in (run.get("context_snapshot") or {}).get("input_message_ids", [])]


def take_batch(uncovered: list[dict]) -> list[dict]:
    """从最早的未整理记录开始，取不超过条数/字符上限的一批（至少一条）。"""
    batch, chars = [], 0
    for record in uncovered[:BATCH_MAX_RECORDS]:
        if batch and chars + len(record["content"]) > BATCH_MAX_CHARS:
            break
        batch.append(record)
        chars += len(record["content"])
    return batch


@dataclass
class Baseline:
    """客户当前的基线：待确认草稿（可能没有）、已确认草稿的记录集合、基线草稿的记录集合。

    ``draft``：基线草稿本身（待确认的，没有时是已确认的）；名片的值从它带到新草稿（EA-09）。
    """

    pending: dict | None
    confirmed_ids: frozenset[str]
    included_ids: frozenset[str]
    draft: dict | None = None


async def load_baseline(repo: LeadRepository, lead: dict) -> Baseline:
    pending = await repo.pending(lead["id"])
    confirmed_ids: frozenset[str] = frozenset()
    confirmed = None
    if lead.get("confirmed_draft_id"):
        confirmed = await repo.draft(lead["confirmed_draft_id"])
        confirmed_ids = frozenset(str(i) for i in confirmed["included_message_ids"] or [])
    included = (
        frozenset(str(i) for i in pending["included_message_ids"] or [])
        if pending
        else confirmed_ids
    )
    return Baseline(pending, confirmed_ids, included, pending or confirmed)


@dataclass(frozen=True)
class Prepared:
    """登记或开始执行时在客户锁内准备好的输入：不调用模型，只读数据库。"""

    source: ExtractionInput
    plan: SummaryPlan
    prompt_version: str
    schema_version: str
    card: CardPlan = CardPlan()

    def card_versions(self) -> dict:
        """写进 ``context_snapshot``：这次运行用了哪一版名片提取；没有名片时不写。"""
        if not self.card.card_text:
            return {}
        return {
            "card_prompt_version": CARD_PROMPT_VERSION,
            "card_schema_version": CARD_SCHEMA_VERSION,
        }


async def prepare_input(
    repo: LeadRepository, lead: dict, inputs: list[dict], baseline: Baseline, extractor
) -> Prepared:
    """按现有规则建输入：基线、新记录、历史（第一条输入之前）、摘要计划。

    ``prompt_version``/``schema_version`` 与 EA-05 之前 ``process`` 的选择完全相同，
    所以运行行上的版本如实，也不用进 UPDATE 授权。基线资料不合规时抛
    ``Conflict(STORED_DATA_INVALID)``。

    名片（EA-09）：名片文字不进口述的 ``content``，单独放在 ``Prepared.card``。这一批只有名片时
    不调用口述提取，``source`` 只用来留下运行的快照，版本号就是名片提取自己的。
    """
    pending = baseline.pending
    card = plan_card(inputs, baseline.draft, pending) if repo.stores_card_facts else CardPlan()
    spoken = [item for item in inputs if not (card.card_text and is_card(item))]
    conversation_id = lead["conversation_id"]
    first = inputs[0]["sequence"]
    exhibition = await repo.exhibition(lead["exhibition_id"])
    team = await repo.team_context()
    previous = await repo.messages(conversation_id, before=first, limit=10)
    source = ContextBuilder().build(
        spoken or inputs,
        lead,
        pending,
        exhibition,
        team,
        previous,
        await repo.count_before(conversation_id, first),
    )
    source, plan = await prepare_summary(repo, conversation_id, source)
    family = version_family(extractor.prompt_version)
    if source.baseline is None:
        # v1 沿用 EA-05 之前的写法：新客户的版本号就是提取器配置的那个。
        prompt = extractor.prompt_version if not family.detects_customers else family.new
    elif source.omitted_history_count:
        prompt = family.update_summary
    else:
        prompt = family.update
    schema = family.patch_schema if source.baseline is not None else family.new_schema
    if card.card_only:
        prompt, schema = CARD_PROMPT_VERSION, CARD_SCHEMA_VERSION
    return Prepared(source, plan, prompt, schema, card)


@dataclass
class Reconciled:
    """``reconcile`` 的结果：新登记的运行（要在提交后交给执行器）和被替代的运行 ID。"""

    registered: dict | None = None
    kept: dict | None = None
    #: 建输入失败、登记时就写成 failed 的运行（不交给执行器）。
    failed: dict | None = None
    superseded: list[UUID] = field(default_factory=list)

    @property
    def unfinished(self) -> dict | None:
        return self.registered or self.kept


async def reconcile(
    repo: LeadRepository,
    lead: dict,
    extractor,
    *,
    attempt_no: int = 1,
    attempt_id: UUID | None = None,
    deleted: bool = False,
) -> Reconciled:
    """恢复本模块开头的规则。调用方已锁客户行；本函数不调用模型。

    1. 找出不在基线草稿集合里的记录，从最早的开始取一批，触发记录是这批的最后一条；
    2. 已有未完成运行的触发记录和输入完全相同、本事务又没有删除记录：保留它；
    3. 否则把未完成的运行标成 failed/SUPERSEDED，按现在的数据新登记一个运行（输入此刻就建好）。

    ``attempt_no``：新记录、手动重试为 1；自动重试为上次 +1；开始执行时发现基线变了，沿用原值。
    ``attempt_id``：手动重试用客户端给的编号（提交回执）；服务器登记的运行用新生成的编号。
    建输入失败（例如基线资料不合规，STORED_DATA_INVALID）时，在同一事务里把运行写成 failed，
    不调用模型，也不让登记它的请求（提交、分配、删除）失败；日志只记客户 ID 和错误类型。
    """
    result = Reconciled()
    baseline = await load_baseline(repo, lead)
    uncovered = await repo.uncovered_messages(
        lead["conversation_id"], sorted(baseline.included_ids), BATCH_MAX_RECORDS
    )
    batch = take_batch(uncovered)
    unfinished = await repo.unfinished_runs(lead["conversation_id"])
    wanted = [str(record["id"]) for record in batch]
    for run in unfinished:
        if (
            batch
            and not deleted
            and result.kept is None
            and str(run["message_id"]) == wanted[-1]
            and input_ids(run) == wanted
        ):
            result.kept = run
            continue
        await repo.finish_run(run["id"], {"status": "failed", "error_code": SUPERSEDED})
        result.superseded.append(run["id"])
    if not batch or result.kept is not None:
        return result
    trigger = batch[-1]
    snapshot = {
        **fingerprint(lead, baseline.pending),
        "input_message_ids": wanted,
        "attempt_no": attempt_no,
    }
    try:
        prepared = await prepare_input(repo, lead, batch, baseline, extractor)
    except Conflict as exc:
        # 建输入只读数据库；Conflict 表示存量数据有问题（不合规的资料、异常的序号）。
        logger.warning("processing_input_failed lead_id=%s error_type=%s", lead["id"], exc.code)
        run = await repo.start_run(
            trigger["id"],
            attempt_id or uuid4(),
            extractor.model_id,
            extractor.prompt_version,
            snapshot,
            attempt_no=attempt_no,
        )
        result.failed = await repo.finish_run(
            run["id"], {"status": "failed", "error_code": exc.code}
        )
        return result
    result.registered = await repo.start_run(
        trigger["id"],
        attempt_id or uuid4(),
        extractor.model_id,
        prepared.prompt_version,
        {**asdict(prepared.source), **prepared.card_versions(), **snapshot},
        attempt_no=attempt_no,
        schema_version=prepared.schema_version,
    )
    return result


@dataclass(frozen=True)
class CustomerProcessing:
    """一位客户的整理状态（读取时推导，不存库）。客户详情、列表和 EA-07“我的待处理”共用。

    ``uncovered_count``：不在基线草稿里的记录数；``outside_confirmed_count``：不在已确认草稿里的
    记录数（算删除后果用）。
    """

    included_ids: frozenset[str]
    pending_ids: frozenset[str]
    confirmed_ids: frozenset[str]
    has_pending: bool
    unfinished: dict | None
    last_finished: dict | None
    uncovered_count: int
    outside_confirmed_count: int

    def record_state(self, message_id) -> RecordState:
        if str(message_id) in self.included_ids:
            return "processed"
        return "processing" if self.unfinished else "failed"

    def delete_effect(self, message_id) -> DeleteEffect:
        """EA-06b：删除这条记录会怎样（读取时给的建议，真正结果由删除事务在客户锁内决定）。

        - ``none``：记录在已确认资料里，或不在任何草稿里，草稿不变；
        - ``rebuild``：在待确认草稿里、不在已确认资料里，删除后还有别的记录不在已确认资料里，
          草稿作废并按剩下的记录重新整理；
        - ``discard``：同上，但删除后没有记录要整理了，草稿作废、不重建。
        “删除后还有没整理的”按已确认草稿的集合算，因为那时待确认草稿已经作废。
        """
        key = str(message_id)
        if key not in self.pending_ids or key in self.confirmed_ids:
            return "none"
        return "rebuild" if self.outside_confirmed_count - 1 > 0 else "discard"

    def summary(self) -> dict:
        """客户级汇总：idle（全部已整理）/ processing / failed。

        ``count``：未整理的记录数（横幅“正在整理 N 条 / 有 N 条整理失败”）。
        失败时带 ``failure_kind``（前端据此选文案）和 ``error_code``（只给日志和支持人员看，
        界面不按它分支）。没有任何运行的未整理记录（本次改动之前的数据）错误码为 None。
        """
        if self.unfinished:
            state = "processing"
        elif self.uncovered_count:
            state = "failed"
        else:
            state = "idle"
        last = self.last_finished
        failed = state == "failed" and last is not None and last["status"] == "failed"
        error = last["error_code"] if failed and last else None
        return {
            "state": state,
            "count": self.uncovered_count,
            "run_id": self.unfinished["id"] if self.unfinished else None,
            "error_code": error,
            "failure_kind": failure_kind(error) if state == "failed" else None,
            "has_pending_draft": self.has_pending,
        }


async def customer_processing(repo: LeadRepository, lead: dict) -> CustomerProcessing:
    baseline = await load_baseline(repo, lead)
    unfinished = await repo.unfinished_runs(lead["conversation_id"])
    conversation = lead["conversation_id"]
    return CustomerProcessing(
        included_ids=baseline.included_ids,
        pending_ids=frozenset(str(i) for i in baseline.pending["included_message_ids"] or [])
        if baseline.pending
        else frozenset(),
        confirmed_ids=baseline.confirmed_ids,
        has_pending=baseline.pending is not None,
        unfinished=unfinished[0] if unfinished else None,
        last_finished=await repo.last_finished_run(conversation),
        uncovered_count=await repo.count_uncovered(conversation, sorted(baseline.included_ids)),
        outside_confirmed_count=await repo.count_uncovered(
            conversation, sorted(baseline.confirmed_ids)
        ),
    )
