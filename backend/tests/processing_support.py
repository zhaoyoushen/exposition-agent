"""EA-05 后台整理的测试辅助：不用执行器，测试自己按顺序调用 ``LeadService.execute``。

服务层测试构造的 ``LeadService`` 没有 ``scheduler``：提交、分配、删除只登记运行，
不会自己执行。这样每一步什么时候调用模型由测试决定，没有计时和竞争。
"""

from __future__ import annotations

from uuid import UUID


async def unfinished(unit, lead_id) -> dict | None:
    """这位客户现在的未完成运行（规则保证最多一个）。"""
    async with unit() as repo:
        lead = await repo.lead(UUID(str(lead_id)))
        runs = await repo.unfinished_runs(lead["conversation_id"])
    return runs[0] if runs else None


async def run_all(service, unit, lead_id, limit: int = 10) -> dict | None:
    """依次执行这位客户的未完成运行（含执行中登记的下一批和自动重试），返回最后执行的运行。"""
    last = None
    for _ in range(limit):
        run = await unfinished(unit, lead_id)
        if run is None:
            return last
        await service.execute(run["id"])
        async with unit() as repo:
            last = await repo.run(run["id"])
    raise AssertionError("runs did not settle")
