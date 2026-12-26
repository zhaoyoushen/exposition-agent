"""后台整理执行器的空位分配（上云批次，第 92 项）：全在内存里，不需要数据库。

``runner`` 是替身，每个运行停在自己的事件上，由测试决定谁先结束；``time_scale = 0`` 去掉等待。
"""

import asyncio
from uuid import uuid4

from app.modules.leads.infrastructure.executor import ProcessingExecutor

A, B, C = uuid4(), uuid4(), uuid4()


class Bench:
    """记录开始的顺序和同时执行的最大个数。"""

    def __init__(self, concurrency: int):
        self.started: list[str] = []
        self.active = self.peak = 0
        self._names: dict = {}
        self._gates: dict[str, asyncio.Event] = {}
        self.executor = ProcessingExecutor(self._run, concurrency=concurrency)
        self.executor.time_scale = 0

    async def _run(self, run_id, _user_id) -> None:
        name = self._names[run_id]
        self.started.append(name)
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            await self._gates[name].wait()
        finally:
            self.active -= 1

    def schedule(self, user, *names: str) -> None:
        for name in names:
            run_id = uuid4()
            self._names[run_id], self._gates[name] = name, asyncio.Event()
            self.executor.schedule(run_id, user, 3)

    def id(self, name: str):
        return next(run_id for run_id, value in self._names.items() if value == name)

    def finish(self, *names: str) -> None:
        for name in names:
            self._gates[name].set()

    def finish_all(self) -> None:
        self.finish(*self._gates)

    def assert_idle(self, concurrency: int) -> None:
        assert self.active == 0
        assert self.executor._running == {} and self.executor._waiting == []
        assert self.executor._free == concurrency


async def settle() -> None:
    """让已经就绪的任务都跑到下一个等待点。"""
    for _ in range(20):
        await asyncio.sleep(0)


def test_second_user_gets_the_first_free_slot():
    async def run():
        bench = Bench(2)
        bench.schedule(A, "a1", "a2", "a3", "a4", "a5")
        bench.schedule(B, "b1")
        await settle()
        assert bench.started == ["a1", "a2"]
        bench.finish("a1")
        await settle()
        assert bench.started == ["a1", "a2", "b1"]
        bench.finish_all()
        await bench.executor.drain()
        assert bench.started == ["a1", "a2", "b1", "a3", "a4", "a5"]
        assert bench.peak == 2
        bench.assert_idle(2)

    asyncio.run(run())


def test_ties_go_to_the_oldest():
    async def run():
        bench = Bench(1)
        bench.schedule(A, "a1", "a2")
        bench.schedule(C, "c1")
        bench.schedule(B, "b1")
        bench.finish_all()
        await bench.executor.drain()
        assert bench.started == ["a1", "a2", "c1", "b1"]

    asyncio.run(run())


def test_one_user_alone_uses_every_slot_and_the_total_is_never_exceeded():
    async def run():
        bench = Bench(4)
        bench.schedule(A, *(f"a{i}" for i in range(9)))
        await settle()
        assert bench.active == 4
        bench.schedule(B, *(f"b{i}" for i in range(5)))
        bench.finish("a0")
        await settle()
        assert bench.active == 4
        bench.finish_all()
        await bench.executor.drain()
        assert len(bench.started) == 14 and bench.peak == 4
        bench.assert_idle(4)

    asyncio.run(run())


def test_cancelled_waiter_never_runs_and_leaks_no_slot():
    async def run():
        bench = Bench(1)
        bench.schedule(A, "a1", "a2", "a3")
        await settle()
        # 取消和空出位置在同一拍：a2 的任务还没醒来，位置不能给它。
        bench.executor.cancel(bench.id("a2"))
        bench.finish("a1")
        await settle()
        assert bench.started == ["a1", "a3"]
        assert not bench.executor.holds(bench.id("a2"))
        bench.finish_all()
        await bench.executor.drain()
        bench.assert_idle(1)

    asyncio.run(run())


def test_cancel_after_the_grant_hands_the_slot_on():
    async def run():
        bench = Bench(1)
        bench.schedule(A, "a1", "a2", "a3")
        await settle()
        bench.finish("a1")
        # 一步一步走到“a2 分到了位置、还没开始”的那一刻再取消。
        while len(bench.executor._waiting) == 2:
            await asyncio.sleep(0)
        assert bench.started == ["a1"]
        bench.executor.cancel(bench.id("a2"))
        await settle()
        assert bench.started == ["a1", "a3"]
        bench.finish_all()
        await bench.executor.drain()
        bench.assert_idle(1)

    asyncio.run(run())


def test_cancelling_a_running_run_and_a_failing_run_free_their_slots():
    async def run():
        bench = Bench(1)
        bench.schedule(A, "a1", "a2", "a3")
        await settle()
        bench.executor.cancel(bench.id("a1"))
        await settle()
        assert bench.started == ["a1", "a2"]

        async def fail(_run_id, _user_id):
            raise RuntimeError("private text")

        bench.executor.runner = fail  # a3 开始时抛异常
        bench.finish("a2")
        await bench.executor.drain()
        bench.assert_idle(1)

    asyncio.run(run())


def test_close_while_running_and_waiting_leaves_nothing_running():
    async def run():
        bench = Bench(2)
        bench.schedule(A, "a1", "a2", "a3")
        bench.schedule(B, "b1")
        await settle()
        await bench.executor.close()
        assert bench.started == ["a1", "a2"]  # 等着的没有因为关闭而开始
        bench.assert_idle(2)
        bench.schedule(B, "b2")
        await settle()
        assert bench.started == ["a1", "a2"]

    asyncio.run(run())
