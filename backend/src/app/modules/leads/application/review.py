"""核对确认页的规则（EA-18 + EA-12，ADR 0014 增补 B.1、C）：冲突原因、草稿响应、多位客户提示。

这里只有读取和判定，不写库；写库的用例（编辑、确认、选择、拆分）在 ``service.py``，
它们在客户行锁之下调用这里的函数，所以判定和写入看到的是同一份数据。

冲突（409）统一为 ``code = "DRAFT_STATE_CHANGED"``，``details = {reason, by_name, at, by_me}``：

判定顺序是先看状态，再比 revision 和 base_version：

- ``LEAD_CONFIRMED``：草稿已确认；或草稿待确认但 base_version 不是客户当前版本。
  谁 / 何时 = 客户的确认人 / 确认时间。
- ``DRAFT_SUPERSEDED``：草稿已被替代，客户有之后的草稿。谁 / 何时 = 新草稿触发记录的
  录入人 / 接收时间（手工草稿：创建人 / 创建时间）。
- ``RECORD_DELETED``：草稿已被替代，客户没有之后的草稿。不带谁和何时。
- ``DRAFT_EDITED``：草稿待确认但 revision 不同。谁 / 何时 = 触发器写的
  ``updated_by`` / ``updated_at``。

为什么先看状态：已确认或已替代的草稿 revision 也可能不同，先比 revision 会把“已被别人确认”
说成“被编辑了”，冲突面板就会给出错误的人和时间。``by_me`` 让界面区分“是你自己引起的”
（Designer：本人引起时不写括号里的名字和时间），不靠比较显示名（两个成员可以同名）。
“改了哪几项”由前端比较：它留着进入编辑时的值，重新读取后逐字段比；服务器不存字段级历史。
"""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

from app.modules.identity.domain.actor import Actor
from app.modules.leads.application.card_contracts import (
    dump_conflicts,
    load_card_facts,
    load_conflicts,
)
from app.modules.leads.application.card_merge import omitted_notes
from app.modules.leads.domain.entities import Conflict

CONFLICT_CODE = "DRAFT_STATE_CHANGED"

#: 补充记录（有基线）时用的提示词版本：提示标题写“这条补充里好像提到了另一位客户”。
SUPPLEMENT_PROMPTS = frozenset({"lead-update-v2", "lead-update-summary-v3"})

_MESSAGES = {
    "LEAD_CONFIRMED": "这位客户已经被确认了，你的修改不能再存进这份草稿。",
    "DRAFT_SUPERSEDED": "这份草稿已有更新的整理结果，你的输入仍保留在页面。",
    "RECORD_DELETED": "这份草稿已作废，正在按剩下的记录重新整理；你的输入仍保留在页面。",
    "DRAFT_EDITED": "这份资料刚被别人改过，请在最新的资料上重新修改。",
}


def _conflict(
    actor: Actor,
    names: dict[UUID, str],
    reason: str,
    by: UUID | None = None,
    at: datetime | None = None,
) -> Conflict:
    details: dict = {"reason": reason, "by_name": None, "at": None, "by_me": False}
    if by is not None:
        # 被移除的成员也在名单里（team_member_names 包含软删除的成员），照常显示。
        details.update(by_name=names.get(by), by_me=by == actor.user_id)
    if at is not None:
        details["at"] = at.isoformat()
    return Conflict(_MESSAGES[reason], CONFLICT_CODE, details)


async def draft_conflict(
    repo,
    draft: dict,
    lead: dict,
    *,
    revision: int,
    base_version: int | None = None,
) -> Conflict | None:
    """在客户行锁之下判定这次编辑/确认能不能进行；能进行返回 None，否则返回要抛出的 409。

    ``base_version`` 只有确认时给：客户版本只在确认时 +1，所以待确认草稿的 base_version
    和客户版本不同，就是这段时间里客户被确认过（``LEAD_CONFIRMED``）。
    """
    if (
        draft["status"] == "pending"
        and draft["revision"] == revision
        and (
            base_version is None
            or (draft["base_version"] == base_version and lead["version"] == base_version)
        )
    ):
        return None
    names = await repo.member_names()
    if draft["status"] == "confirmed":
        return _conflict(
            repo.actor, names, "LEAD_CONFIRMED", lead["confirmed_by"], lead["confirmed_at"]
        )
    if draft["status"] == "superseded":
        newer = await repo.newer_draft(draft)
        if newer is None:
            return _conflict(repo.actor, names, "RECORD_DELETED")
        return _conflict(repo.actor, names, "DRAFT_SUPERSEDED", newer["by_user"], newer["at"])
    if draft["revision"] != revision:
        return _conflict(
            repo.actor, names, "DRAFT_EDITED", draft["updated_by"], draft["updated_at"]
        )
    return _conflict(
        repo.actor, names, "LEAD_CONFIRMED", lead["confirmed_by"], lead["confirmed_at"]
    )


def draft_view(actor: Actor, draft: dict | None, names: dict[UUID, str]) -> dict | None:
    """草稿响应：权限标记、确认人和最后编辑人的当前显示名（Q1、Q2、Q12，增补 B.1）。

    ``ai_candidate_data``（增补 A.5）原样带出，前端据此标“你改过”；手工草稿为 null。
    ``split_prompt`` 由 ``attach_split_prompt`` 另外加上（要查库）。

    名片（EA-09）：``source_conflicts`` 总是数组；``omitted_notes`` 是名片上因为备注放不下而没写的
    项，由 AI 原值推出，不另存。``card_facts`` 只供服务器比较，不带给前端。
    """
    if draft is None:
        return None
    allowed = draft["status"] == "pending" and actor.can_act_for(draft["confirmer_id"])
    card = load_card_facts(draft.get("card_facts"))
    notes = (draft.get("ai_candidate_data") or {}).get("notes")
    return {
        **{key: value for key, value in draft.items() if key != "card_facts"},
        "source_conflicts": dump_conflicts(load_conflicts(draft.get("source_conflicts"))) or [],
        "omitted_notes": omitted_notes(notes, card) if draft.get("ai_candidate_data") else [],
        "can_edit": allowed,
        "can_confirm": allowed,
        "confirmer_name": names.get(draft["confirmer_id"]),
        "updated_by_name": names.get(draft["updated_by"]) if draft.get("updated_by") else None,
    }


async def open_prompt(repo, draft: dict | None) -> dict | None:
    """这份待确认草稿上最新的未决定提示；没有时 None。确认把关和响应用同一个函数。"""
    if draft is None or draft["status"] != "pending":
        return None
    prompts = await repo.open_split_prompts(
        draft["lead_id"], [str(i) for i in draft["included_message_ids"] or []]
    )
    return prompts[0] if prompts else None


PROMPT_DECIDED_CODE = "SPLIT_PROMPT_DECIDED"


async def prompt_decided(repo, prompt: dict) -> Conflict:
    """提示已经有人决定过（拆分或“不是，只有 1 位客户”）时，拆分和选择返回的 409。

    EA-12 v2 打开前必须修好的第 5 条（两人同时拆分）。

    ``details = {decision, by_name, at, by_me, record_count}``：决定和谁、何时都来自提示行
    （触发器写的 ``decided_by`` / ``decided_at``），客户被拆分一起删掉之后这一行仍在（没有外键），
    所以第二个人拿到的是“已经被拆分了”，而不是 404。副本条数这里给不出：写入选择时触发器清空了
    ``mentions``（客户人数），副本在拆分人自己的随手记里、别人看不到；界面用它正显示的提示里的
    ``copy_count``。``record_count`` 是这批记录的条数。
    """
    names = await repo.member_names()
    by = prompt["decided_by"]
    at = prompt["decided_at"]
    return Conflict(
        "这条提示已经处理过了，请重新加载。",
        PROMPT_DECIDED_CODE,
        {
            "decision": prompt["decision"],
            "by_name": names.get(by) if by is not None else None,
            "at": at.isoformat() if at is not None else None,
            "by_me": by is not None and by == repo.actor.user_id,
            "record_count": len(prompt["message_ids"] or []),
        },
    )


def empties_customer(lead: dict, remaining_records: int, pending_left: bool) -> bool:
    """拆分之后要不要删除这位客户（打开 v2 前必须修好的第 3 条）。

    PO 2026-12-24 决定 (b)，架构师接受。

    三个条件同时满足才删，和谁拆分无关（拆分的权限仍然是 ``can_split``）：

    - 客户会话里一条记录都不剩（``remaining_records == 0``）；
    - 客户从没确认过：``confirmed_data`` 为 NULL、``version`` 为 0、``confirmed_draft_id`` 为 NULL；
    - 没有待确认草稿（``pending_left``）。被替代的草稿不挡，随客户一起删。

    有过确认资料的客户永远不会被自动删除。``split_plan``（给 ``deletes_customer``）和
    ``split``（真正的决定）都用这一个函数，所以确认面板上的“会删除客户”和实际结果一致。
    数据库的 ``leads_delete`` 策略（tb0010）用同样的条件放行非创建人的删除。
    """
    return (
        remaining_records == 0
        and lead["confirmed_data"] is None
        and lead["version"] == 0
        and lead["confirmed_draft_id"] is None
        and not pending_left
    )


async def split_plan(repo, lead: dict, draft: dict, prompt: dict) -> dict:
    """拆分这条提示会发生什么、谁能做（读库，不写）。

    - ``records``：这一批里还存在的记录（拆分会复制、删除它们），按序号；
    - ``can_decide``：能确认这份草稿的人（确认人或管理员）才能选择（触发器同样检查）；
    - ``can_split``：还要能删除这一批的每条记录——全部是自己录的，或是管理员（架构师 Q6）；
    - ``deletes_customer``：拆走后客户会被删除（``empties_customer``，和谁拆分无关）；
    - ``other_recorders``：这一批里别人的名字（拆开后录入人会显示成拆分人）。
    """
    actor = repo.actor
    records = await repo.messages_by_ids(
        lead["conversation_id"], [str(i) for i in prompt["message_ids"]]
    )
    can_decide = draft["status"] == "pending" and actor.can_act_for(draft["confirmer_id"])
    can_split = (
        can_decide
        and bool(records)
        and all(actor.can_act_for(record["created_by"]) for record in records)
    )
    remaining = await repo.count_records(lead["conversation_id"]) - len(records)
    # 拆分前看“拆分后”：一条记录都不剩时，待确认草稿（只包含这个会话里的记录）一定会被作废，
    # 所以 pending_left=False；手工草稿只在客户确认过之后才有，那时第二个条件已经不成立。
    deletes_customer = empties_customer(lead, remaining, pending_left=False)
    return {
        "records": records,
        "can_decide": can_decide,
        "can_split": can_split,
        "deletes_customer": deletes_customer,
        "other_recorders": sorted(
            {record["created_by"] for record in records if record["created_by"] != actor.user_id},
            key=str,
        ),
    }


async def split_prompt_view(repo, lead: dict, draft: dict | None, names: dict) -> dict | None:
    """响应里的 ``split_prompt``：界面需要的全部信息由服务器算好，前端不推算权限。"""
    prompt = await open_prompt(repo, draft)
    if prompt is None:
        return None
    plan = await split_plan(repo, lead, draft, prompt)
    mentions = prompt["mentions"] or []
    customers = max(2, len(mentions))
    return {
        "id": prompt["id"],
        "kind": "supplement" if prompt["prompt_version"] in SUPPLEMENT_PROMPTS else "record",
        "mentions": mentions,
        "customer_count": customers,
        "record_count": len(plan["records"]),
        # 一批 k 条记录、N 位客户 → k × N 条副本（架构师 Q7：整批复制）。
        "copy_count": customers * len(plan["records"]),
        "can_decide": plan["can_decide"],
        "can_split": plan["can_split"],
        "deletes_customer": plan["deletes_customer"],
        "other_recorder_names": [names.get(user, "") for user in plan["other_recorders"]],
        "decider_name": names.get(draft["confirmer_id"]),
    }


async def attach_split_prompt(repo, lead: dict, view: dict | None, names: dict) -> dict | None:
    """给草稿响应加上 ``split_prompt``（没有提示时为 null）。"""
    if view is None:
        return None
    return {**view, "split_prompt": await split_prompt_view(repo, lead, view, names)}
