"""提交回执的数据库操作：先占用回执，再决定“正常执行”还是“重放”（EA-22，ADR 0014 第 7 节）。

规则（架构师设计）：

1. 每次提交带一个前端生成的 UUID；同一次用户操作的重试复用它，新操作用新的。
2. 加载 Actor 之后，第一条业务语句就是
   ``INSERT ... ON CONFLICT DO NOTHING RETURNING``：插入成功 → 正常执行；没插入 → 重放。
3. 回执和业务修改在同一个数据库事务里：事务提交 ⇔ 回执存在。中途失败（校验、版本冲突、
   注入的异常）整个事务回滚，回执一起消失，同一个 ID 再发一次会正常执行。
4. 两个相同的请求同时到达：后到的那个在主键上等待先到的事务结束——先到的提交了，
   后到的 ``DO NOTHING`` 走重放；先到的回滚了，后到的插入成功、正常执行。所以只生效一次，
   也不会死锁：等待发生在任何业务行锁之前。

为什么不放在应用内存或 Redis：只有和业务修改在同一事务里，“有回执”才严格等于“已生效”。

回执按个人隔离（RLS ``user_id = 本人``），不按团队：被移除或换团队后仍能查到自己的回执。
"""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.shared.domain.errors import Conflict
from app.shared.domain.receipts import ReceiptKind

REUSED_MESSAGE = "这个提交标识已用于另一个操作，原操作保持不变。请重新操作。"


async def require_unused_by_other_kind(
    session: AsyncSession, user_id: UUID, client_id: UUID, kind: ReceiptKind
) -> None:
    """只读检查：这个编号已有别的种类的回执时抛 ``Conflict``（409）；没有回执或种类相同时不做事。

    AI 整理用它代替开头的 ``claim_receipt``（ADR 0014 第 7 节 EA-22 第 5 条）：整理的回执
    要等真的新建运行时才写，但“编号已用于另一种操作”仍要在最前面拒绝。
    """
    existing = await session.execute(
        text("SELECT kind FROM app.sync_receipts WHERE user_id=:me AND client_id=:client"),
        {"me": user_id, "client": client_id},
    )
    found = existing.scalar_one_or_none()
    if found is not None and found != kind.value:
        raise Conflict(REUSED_MESSAGE)


async def claim_receipt(
    session: AsyncSession, user_id: UUID, client_id: UUID, kind: ReceiptKind
) -> bool:
    """占用回执。返回 True 表示本次是第一次提交，调用方继续正常流程；False 表示重放。

    重放时回执的种类必须与本次请求一致，否则抛 ``Conflict``（409，与 attempt_id
    “处理标识已用于另一条消息”的处理相同）。种类一致时调用方只读取目标资源的当前状态
    并返回成功：不检查版本、不做修改；目标已删除或不可见时由调用方返回 404。

    副作用：在当前事务里插入一行 ``app.sync_receipts``；事务回滚时一起消失。
    并发：与同一个 ID 的另一个未结束事务冲突时，本语句等待它结束（见模块说明第 4 条）。
    """
    params = {"me": user_id, "client": client_id, "kind": kind.value}
    inserted = await session.execute(
        text(
            """INSERT INTO app.sync_receipts(user_id,client_id,kind) VALUES(:me,:client,:kind)
               ON CONFLICT(user_id,client_id) DO NOTHING RETURNING client_id"""
        ),
        params,
    )
    if inserted.first() is not None:
        return True
    # READ COMMITTED：这是新语句，能看到刚才等待的那个事务已提交的回执。
    existing = await session.execute(
        text("SELECT kind FROM app.sync_receipts WHERE user_id=:me AND client_id=:client"),
        params,
    )
    if existing.scalar_one() != kind.value:
        raise Conflict(REUSED_MESSAGE)
    return False
