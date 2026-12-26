"""按账号限制调用次数：一个可复用的 FastAPI 依赖（上云批次，第 92 项）。

用法：``dependencies=[Depends(RateLimit("invites", limit=10, window=60))]``。
同一个 bucket 名的接口共用一个次数：每个用户任意 ``window`` 秒内最多 ``limit`` 次。
写在路由的 ``dependencies`` 里，FastAPI 会先于函数参数里的依赖执行它，所以顺序是：
401 → 次数 → 其他（包括打开数据库事务）。被限制的请求没有开过事务、没有拿过锁，
429 因此总是表示“什么都没发生”。

.NET 类比：像 ``AddRateLimiter`` 里按用户分区的滑动窗口策略加 ``[EnableRateLimiting]``；
差别是这里没有排队，超过就直接拒绝，而且只有一张本进程的表。

只在“API 恰好一个进程、一个实例”时成立（ADR 0017 的执行器本来就要求这样）：次数在内存里，
重启清零，第二个进程各算各的。要加进程或实例，先把计数移到数据库。

键是已验证的用户 ID：不用 IP（后端看到的是代理地址或对方自称的 ``X-Forwarded-For``），
也不用邀请令牌（内容由调用方决定，表会无限变大）。
"""

import math
import time
from collections import OrderedDict, deque
from collections.abc import Callable
from typing import Annotated
from uuid import UUID

from fastapi import Depends, Request

from app.modules.capture.application.card_recognition import MAX_CARD_IMAGE_BYTES
from app.modules.capture.application.contracts import MAX_AUDIO_BYTES
from app.modules.identity.application.ports import Principal
from app.presentation.dependencies import current_user


class RateLimited(Exception):
    """次数用完；``retry_after`` 是至少要等的整秒数。不带用户 ID，避免进日志。"""

    def __init__(self, retry_after: int):
        super().__init__("rate limited")
        self.retry_after = retry_after


class RateLimiter:
    """滑动窗口计数，每个应用实例一份（``app.state.rate_limiter``）。

    ``hit`` 是同步函数，中间没有 await，事件循环不会在检查和记录之间切走，所以不需要锁。
    ``clock`` 用单调时钟（不受改系统时间影响），测试可以注入假的。
    """

    def __init__(self, clock: Callable[[], float] = time.monotonic):
        self._clock = clock
        # bucket → 用户 → 窗口内每次放行的时刻；用户按最近一次放行排序，最久没来的在最前。
        self._buckets: dict[str, OrderedDict[UUID, deque[float]]] = {}

    def hit(self, bucket: str, user_id: UUID, limit: int, window: float) -> int | None:
        """记一次调用。返回 None 表示放行；否则返回还要等的整秒数。

        放行的每一次都算，不管后来成功还是失败。被拒绝的不算：否则按 ``Retry-After``
        准时重试的人也永远过不去，而且记录会无限变长。
        """
        now = self._clock()
        users = self._buckets.setdefault(bucket, OrderedDict())
        self._drop_empty(users, now - window)
        calls = users.setdefault(user_id, deque())
        while calls and calls[0] <= now - window:
            calls.popleft()
        if len(calls) >= limit:
            return max(1, math.ceil(calls[0] + window - now))
        calls.append(now)
        users.move_to_end(user_id)
        return None

    @staticmethod
    def _drop_empty(users: OrderedDict[UUID, deque[float]], cutoff: float) -> None:
        """删掉窗口已经空了的用户。最久没来的在最前，遇到第一个还有效的就可以停。"""
        while users:
            user_id, calls = next(iter(users.items()))
            if calls[-1] > cutoff:
                return
            del users[user_id]


class RateLimit:
    """依赖本身：可调用对象，FastAPI 按 ``__call__`` 的参数解析它自己的依赖。

    ``current_user`` 在同一请求里只执行一次（FastAPI 缓存依赖结果），不会多一次认证请求。

    ``discard_body_up_to`` 只给原始上传的路由用，填这条路由自己的大小上限：拒绝之前先把请求体读完
    丢掉（不缓存），超过上限就停。不读就回答的话，网关会在上传中途断开 HTTP/1.1 连接，
    上行慢的浏览器只看到网络错误，看不到 429 和 ``Retry-After``。
    """

    def __init__(self, bucket: str, *, limit: int, window: float, discard_body_up_to: int = 0):
        self.bucket, self.limit, self.window = bucket, limit, window
        self.discard_body_up_to = discard_body_up_to

    async def __call__(
        self, request: Request, principal: Annotated[Principal, Depends(current_user)]
    ) -> None:
        retry_after = request.app.state.rate_limiter.hit(
            self.bucket, principal.user_id, self.limit, self.window
        )
        if retry_after is None:
            return
        if self.discard_body_up_to:
            received = 0
            async for chunk in request.stream():
                received += len(chunk)
                if received > self.discard_body_up_to:
                    break
        raise RateLimited(retry_after)


# 会调用模型的接口（架构师和 PO 2026-12-26）。每个接口一个次数，只有 60 秒这一个窗口，
# 所以 Retry-After 不会超过 60。手机的本机队列一条一条上传，正常补传碰不到 20 次。
TRANSCRIPTION_LIMIT = RateLimit(
    "transcription", limit=20, window=60, discard_body_up_to=MAX_AUDIO_BYTES
)
CARD_RECOGNITION_LIMIT = RateLimit(
    "card_recognition", limit=10, window=60, discard_body_up_to=MAX_CARD_IMAGE_BYTES
)
FOLLOWUP_EMAIL_LIMIT = RateLimit("followup_email", limit=10, window=60)
