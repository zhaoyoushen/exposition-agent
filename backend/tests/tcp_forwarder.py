"""测试用的本机 TCP 转发器：API → 这里 → 数据库，用来造出“数据库不回应也不断开”（EA-CLOUD-01）。

真实环境里这种情况来自负载均衡或防火墙丢掉了连接状态：TCP 连接看起来还在，发过去的数据没有
回应，也收不到断开。停掉数据库容器造不出来（那是连接被拒绝或被重置），所以在中间放一个转发器。

三种模式，随时可以改（``forwarder.mode = "freeze"``）：

- ``pass``：正常转发；
- ``blackhole``：接受新连接，但不转发、不回应、不关闭；
- ``freeze``：新连接同 ``blackhole``；已经在转发的连接从此不再转发任何方向的数据，也不关闭。
  被冻住的连接之后一直是冻住的（改回 ``pass`` 也不恢复，只有新连接正常），和半开连接一样。

只监听 127.0.0.1 的随机端口。在自己的线程里跑一个事件循环，测试代码用普通的同步写法控制它。
``target`` 为 None 时只能用 ``blackhole``（不需要真实数据库）。
"""

from __future__ import annotations

import asyncio
import threading


class Forwarder:
    def __init__(self, target: tuple[str, int] | None = None, mode: str = "pass"):
        self.target, self.mode = target, mode
        self.port = 0
        self._loop = asyncio.new_event_loop()
        self._writers: set[asyncio.StreamWriter] = set()
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def __enter__(self) -> Forwarder:
        self._thread.start()
        assert self._ready.wait(10), "forwarder did not start"
        return self

    def __exit__(self, *_exc) -> None:
        self._loop.call_soon_threadsafe(self._stop.set)
        self._thread.join(10)

    def _run(self) -> None:
        asyncio.set_event_loop(self._loop)
        self._loop.run_until_complete(self._serve())
        self._loop.close()

    async def _serve(self) -> None:
        self._stop = asyncio.Event()
        server = await asyncio.start_server(self._handle, "127.0.0.1", 0)
        self.port = server.sockets[0].getsockname()[1]
        self._ready.set()
        await self._stop.wait()
        server.close()
        for writer in list(self._writers):
            writer.transport.abort()

    async def _pump(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, state: dict):
        while data := await reader.read(65536):
            if state["frozen"] or self.mode == "freeze":
                state["frozen"] = True
                continue  # 读走但不转发：对端看到的是“发出去了，没有回应”。
            writer.write(data)
            await writer.drain()

    async def _handle(self, client_reader, client_writer) -> None:
        self._writers.add(client_writer)
        try:
            if self.mode != "pass" or self.target is None:
                await client_reader.read()  # 一直读到对端自己关闭；什么都不回。
                return
            upstream_reader, upstream_writer = await asyncio.open_connection(*self.target)
            self._writers.add(upstream_writer)
            state = {"frozen": False}
            pumps = [
                asyncio.ensure_future(self._pump(client_reader, upstream_writer, state)),
                asyncio.ensure_future(self._pump(upstream_reader, client_writer, state)),
            ]
            try:
                # 任一方向结束（对端关闭）就把两边都断开，不留下不是有意造出来的半开连接。
                await asyncio.wait(pumps, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for pump in pumps:
                    pump.cancel()
                upstream_writer.transport.abort()
                self._writers.discard(upstream_writer)
        except (OSError, asyncio.CancelledError):
            pass
        finally:
            client_writer.transport.abort()
            self._writers.discard(client_writer)
