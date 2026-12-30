"""一次整理里的名片（EA-09）：口述和名片分开提取，再用固定规则合并成一份草稿。

一次运行的记录里有名片时，最多两次模型调用，顺序固定：

1. 口述（录音、打字）走现有提取，得到完整字段；这一批只有名片时跳过，直接用客户已有的资料；
2. 名片文字走单独的名片提取（``card_contracts``），再由 ``card_merge`` 决定听谁的。

任何一次失败，整次运行按现有错误码失败，不留半份草稿；调用次数和用量两次相加。
这一批没有名片、但客户以前拍过时，不多调用模型，只用 ``keep_card`` 保护名片的值。

本模块不读写数据库：输入在客户锁内由 ``processing.prepare_input`` 准备好。
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field, replace

from app.modules.leads.application.card_contracts import (
    CardExtractionInput,
    load_card_facts,
    load_conflicts,
)
from app.modules.leads.application.card_merge import (
    IDENTITY_FIELDS,
    NOTE_LABELS,
    CardFacts,
    SourceConflict,
    carry_conflicts,
    keep_card,
    merge_card,
)
from app.modules.leads.application.context import merge_changes
from app.modules.leads.application.contracts import (
    ExtractionFailed,
    ExtractionInput,
    LeadFieldsV1,
)


def is_card(record: dict) -> bool:
    return record.get("capture_kind") == "card"


@dataclass(frozen=True)
class CardPlan:
    """这次运行里和名片有关的输入。

    ``known``：客户以前从名片得到的值（基线草稿的 ``card_facts``）；
    ``open_conflicts``：待确认草稿上的冲突项。已确认的资料不带旧冲突。
    """

    card_text: str = ""
    spoken_text: str = ""
    known: CardFacts | None = None
    open_conflicts: tuple[SourceConflict, ...] = ()

    @property
    def card_only(self) -> bool:
        return bool(self.card_text) and not self.spoken_text


def plan_card(inputs: list[dict], base: dict | None, pending: dict | None) -> CardPlan:
    """``base`` 是基线草稿（待确认的，没有时是已确认的）。存的内容不合规时抛 409。"""

    def text(records: list[dict]) -> str:
        return "\n\n".join(record["content"] for record in records)

    return CardPlan(
        text([record for record in inputs if is_card(record)]),
        text([record for record in inputs if not is_card(record)]),
        load_card_facts((base or {}).get("card_facts")),
        load_conflicts((pending or {}).get("source_conflicts")),
    )


@dataclass(frozen=True)
class Extracted:
    """一次运行的结果，字段已经合并好，可以直接存成草稿。"""

    fields: dict
    model_id: str
    calls: int
    token_usage: dict = field(default_factory=dict)
    customers: tuple[dict, ...] | None = None
    card_facts: CardFacts | None = None
    conflicts: tuple[SourceConflict, ...] = ()


def _add_usage(a: Mapping[str, int], b: Mapping[str, int]) -> dict:
    return {key: a.get(key, 0) + b.get(key, 0) for key in (*a, *(k for k in b if k not in a))}


def _missing_from(card: CardFacts, known: CardFacts) -> CardFacts:
    """``known`` 里新名片没有写的部分。"""
    names = (*IDENTITY_FIELDS, *NOTE_LABELS)
    return replace(
        known,
        **{name: None if getattr(card, name) else getattr(known, name) for name in names},
        emails=() if card.emails else known.emails,
        phones=() if card.phones else known.phones,
        needs={k: v for k, v in known.needs.items() if k not in card.needs},
    )


def _with_known(card: CardFacts, rest: CardFacts) -> CardFacts:
    """新名片的值，加上旧名片里新名片没写的。"""
    names = (*IDENTITY_FIELDS, *NOTE_LABELS)
    return replace(
        card,
        **{name: getattr(card, name) or getattr(rest, name) for name in names},
        emails=card.emails or rest.emails,
        phones=card.phones or rest.phones,
        needs={**rest.needs, **card.needs},
    )


async def run_extraction(extractor, source: ExtractionInput, plan: CardPlan) -> Extracted:
    """执行一次运行的全部提取和合并；失败抛 ``ExtractionFailed``（带两次调用的合计）。"""
    baseline = source.baseline
    if plan.card_only:
        # 只有名片：没有口述可整理，不花口述那次调用。
        fields = dict(baseline) if baseline else dict.fromkeys(LeadFieldsV1.model_fields)
        done = Extracted(fields, extractor.model_id, 0)
    else:
        result = await extractor.extract(source)
        try:
            fields = merge_changes(baseline, result.fields, result.changed_fields)
        except ValueError:
            raise ExtractionFailed(
                "INVALID_MODEL_OUTPUT", calls=result.calls, token_usage=result.token_usage
            ) from None
        done = Extracted(
            fields, result.model_id, result.calls, result.token_usage, result.customers
        )

    if plan.card_text:
        try:
            card = await extractor.extract_card(
                CardExtractionInput.build(plan.card_text, plan.spoken_text, fields)
            )
        except ExtractionFailed as exc:
            raise ExtractionFailed(
                exc.code,
                calls=done.calls + exc.calls,
                token_usage=_add_usage(done.token_usage, exc.token_usage),
            ) from None
        facts, conflicts = card.card, ()
        if plan.known:
            # 先保护旧名片里、新名片没写的值，再并入新名片。
            rest = _missing_from(card.card, plan.known)
            facts = _with_known(card.card, rest)
            if baseline:
                kept = keep_card(baseline, fields, rest)
                fields, conflicts = kept.fields, kept.conflicts
        merged = merge_card(fields, card.card, spoken=card.spoken, same_fields=card.same_fields)
        replaced = {item.field for item in merged.conflicts}
        conflicts = (*(c for c in conflicts if c.field not in replaced), *merged.conflicts)
        done = replace(
            done,
            fields=merged.fields,
            model_id=card.model_id if plan.card_only else done.model_id,
            calls=done.calls + card.calls,
            token_usage=_add_usage(done.token_usage, card.token_usage),
            card_facts=facts,
            conflicts=conflicts,
        )
    elif plan.known and baseline:
        kept = keep_card(baseline, fields, plan.known)
        done = replace(done, fields=kept.fields, card_facts=plan.known, conflicts=kept.conflicts)
    return replace(
        done, conflicts=carry_conflicts(plan.open_conflicts, done.fields, done.conflicts)
    )
