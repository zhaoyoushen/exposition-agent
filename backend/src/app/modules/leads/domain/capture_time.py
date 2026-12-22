"""手机采集时间的采用规则（ADR 0014 第 3 节、PO P3）；纯函数，便于边界值单元测试。

手机上报的 ``client_captured_at`` 只在 ``[接收时间 - 7 天, 接收时间 + 5 分钟]`` 内采用，
两端都包含。超出范围时改用接收时间并标记“已校正”；请求不会被拒绝，手机时钟错乱也不丢数据。

NULL 语义：没有上报（在线直接提交）时 ``captured_at = 接收时间``、``corrected = False``，
表示“没有手机时间”，与“上报了但被校正”区分开。接收时间由调用方取数据库事务的 ``now()``，
不用应用服务器时钟，避免两台机器时钟不一致。
"""

from __future__ import annotations

from datetime import datetime, timedelta

MAX_PAST = timedelta(days=7)
MAX_FUTURE = timedelta(minutes=5)


def resolve_captured_at(
    client_captured_at: datetime | None, received_at: datetime
) -> tuple[datetime, bool]:
    """返回 (实际采用的记录时间, 是否已校正)。两个时间都必须带时区。"""
    if received_at.tzinfo is None or (
        client_captured_at is not None and client_captured_at.tzinfo is None
    ):
        raise ValueError("captured_at timestamps must be timezone-aware")
    if client_captured_at is None:
        return received_at, False
    if received_at - MAX_PAST <= client_captured_at <= received_at + MAX_FUTURE:
        return client_captured_at, False
    return received_at, True
