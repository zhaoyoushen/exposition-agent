"""手机采集时间的采用规则（ADR 0014 第 3 节、PO P3 及其 2026-12-23 修订）。

纯函数，便于边界值单元测试。

手机上报的 ``client_captured_at`` 只在 ``[接收时间 - 90 天, 接收时间 + 5 分钟]`` 内采用，
两端都包含。超出范围时改用接收时间并标记“已校正”；请求不会被拒绝，手机时钟错乱也不丢数据。

NULL 语义：没有上报（在线直接提交）时 ``captured_at = 接收时间``、``corrected = False``，
表示“没有手机时间”，与“上报了但被校正”区分开。接收时间由调用方取数据库事务的 ``now()``，
不用应用服务器时钟，避免两台机器时钟不一致。

为什么是 90 天（EA-02b，PO 规则，架构师确认）：EA-08 的本地队列里，没上传的内容到期后会先补传
（docs/ux/states.md §1.1），补传成功要保留原来的记录时间；最初的 7 天太短。EA-08 之前前端不上报
这个字段，所以记录时间就是服务器接收时间。
"""

from __future__ import annotations

from datetime import datetime, timedelta

MAX_PAST = timedelta(days=90)
MAX_FUTURE = timedelta(minutes=5)


def capture_max_future(settings) -> timedelta:
    """未来上限：正常 5 分钟；测试环境可用 ``CAPTURE_MAX_FUTURE_DAYS`` 放宽（架构师 Q15）。

    只放宽“手机上报的时间可以比收到时间晚多少”，不平移收到时间：没有上报手机时间的记录
    仍然存服务器收到的时间，“今天”、排序和显示都不受影响。生产环境非 0 时 API 不启动。
    """
    days = getattr(settings, "capture_max_future_days", 0) or 0
    return timedelta(days=days) if days else MAX_FUTURE


def resolve_captured_at(
    client_captured_at: datetime | None,
    received_at: datetime,
    max_future: timedelta = MAX_FUTURE,
) -> tuple[datetime, bool]:
    """返回 (实际采用的记录时间, 是否已校正)。两个时间都必须带时区。"""
    if received_at.tzinfo is None or (
        client_captured_at is not None and client_captured_at.tzinfo is None
    ):
        raise ValueError("captured_at timestamps must be timezone-aware")
    if client_captured_at is None:
        return received_at, False
    if received_at - MAX_PAST <= client_captured_at <= received_at + max_future:
        return client_captured_at, False
    return received_at, True
