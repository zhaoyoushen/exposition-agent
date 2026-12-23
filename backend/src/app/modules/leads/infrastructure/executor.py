"""进程内的后台整理执行器（EA-05，ADR 0017）：内存里的任务表 + 并发上限。

职责：收下“运行 ID + 执行人 + 等几秒”，到时间后在并发上限内调用 ``runner``
（由 ``app.main`` 装配成 ``LeadService(...).execute(run_id)``）。

为什么这么简单（.NET 类比：像一个 ``BackgroundService`` 里的 ``Channel`` + ``SemaphoreSlim``，
但不是持久队列）：任务状态的唯一来源是数据库里的 ``processing_runs`` 行，这里只记“本进程
打算什么时候执行哪个运行”。进程重启时内存清空，什么都不写；租约（120 秒）过期后，
同团队成员下一次读取整理状态时接手（``LeadService._resume_stale``）。

asyncio 概念：``create_task`` 把协程排进事件循环，不等待它完成（类似不 await 的 Task.Run，
但仍在同一个线程、同一个事件循环里）；``Task.cancel`` 会在协程下一个 await 处抛
``CancelledError``，数据库事务因此回滚。

失败语义：``runner`` 抛出的异常只记类型（异常文本可能含客户原文或供应商响应），不重试；
运行行保持 running，租约过期后被接手。
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from uuid import UUID

from app.modules.leads.application.processing import DEFAULT_CONCURRENCY

logger = logging.getLogger("uvicorn.error")

Runner = Callable[[UUID, UUID], Awaitable[None]]


class ProcessingExecutor:
    """实现 ``RunScheduler``：``schedule`` / ``cancel`` / ``holds``，另有测试和关闭用的方法。

    ``time_scale`` 只给测试用：设为 0 时所有等待都立即结束（不改变规则里的秒数）。
    """

    def __init__(self, runner: Runner, *, concurrency: int = DEFAULT_CONCURRENCY):
        self.runner = runner
        self.time_scale = 1.0
        self._slots = asyncio.Semaphore(concurrency)
        self._tasks: dict[UUID, asyncio.Task] = {}
        self._closed = False

    def schedule(self, run_id: UUID, user_id: UUID, delay: float) -> None:
        """登记事务提交之后调用。同一运行已在本进程里就不重复安排。"""
        if self._closed or run_id in self._tasks:
            return
        task = asyncio.get_running_loop().create_task(
            self._run(run_id, user_id, delay), name=f"processing-run-{run_id}"
        )
        self._tasks[run_id] = task
        task.add_done_callback(lambda done: self._forget(run_id, done))

    def cancel(self, run_id: UUID) -> None:
        """运行被替代时取消它的任务，省下模型费用。不取消正在调用自己的任务。"""
        task = self._tasks.get(run_id)
        if task is not None and task is not asyncio.current_task():
            task.cancel()

    def holds(self, run_id: UUID) -> bool:
        """本进程还持有这个运行（在等待、在等空位或在执行）：状态读取不把它当作中断。"""
        return run_id in self._tasks

    async def drain(self) -> None:
        """等到没有任务（包括执行中新登记的下一批或重试）。测试用。"""
        while self._tasks:
            await asyncio.gather(*list(self._tasks.values()), return_exceptions=True)

    async def close(self) -> None:
        """应用关闭：取消全部任务，不写数据库；租约负责剩下的。"""
        self._closed = True
        tasks = list(self._tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _forget(self, run_id: UUID, task: asyncio.Task) -> None:
        if self._tasks.get(run_id) is task:
            del self._tasks[run_id]

    async def _run(self, run_id: UUID, user_id: UUID, delay: float) -> None:
        if delay > 0 and self.time_scale > 0:
            await asyncio.sleep(delay * self.time_scale)
        async with self._slots:
            try:
                await self.runner(run_id, user_id)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - 后台任务的最外层，只记类型。
                logger.error(
                    "processing_job_failed run_id=%s exception_type=%s",
                    run_id,
                    type(exc).__name__,
                )
