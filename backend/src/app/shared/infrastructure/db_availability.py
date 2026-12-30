"""数据库连不上时给出明确的异常，让业务接口返回 503 而不是 500（QA 对 PR #9 的意见）。

为什么要区分：500 的意思是“程序出错了”，503 是“依赖的服务暂时不可用，稍后再试”。
数据库重启、网络断开、连接数用完都属于后者；监控和手机端的重试也按这个区别处理。

两种情况，两个入口：

1. **建立连接时失败**（``install_unreachable_guard``）。asyncpg 连不上时抛的是操作系统的异常
   （``ConnectionRefusedError`` 等 ``OSError``、``TimeoutError``），SQLAlchemy 只包装驱动自己的
   异常类型，所以它们会原样冒到最外层变成 500。在全局给 ``OSError`` 注册处理器不行：
   读文件、子进程等出的 ``OSError`` 也会被说成“数据库不可用”。所以在引擎的 ``do_connect``
   事件里拦：只有这一步出的错才换成 ``DatabaseUnreachable``。数据库明确拒绝连接（正在启动、
   连接数已满、密码不对）时驱动抛的是自己的异常，同样在这一步，同样换掉。
2. **连接用到一半断了**（``lost_connection``）。这时 SQLAlchemy 抛 ``DBAPIError``，
   ``connection_invalidated`` 为 True，或 SQLSTATE 属于连接类。由 presentation/errors.py 的
   ``DBAPIError`` 安全网判断。

不在这里处理的：运行角色不安全、库结构版本不对（``role_check.DatabaseNotServable``，同样是 503）。
它们发生在连接建立之后的 ``connect`` 事件里，不经过这里的 ``do_connect``。

.NET 类比：类似把 ``SqlException``（网络类错误号）和 ``SocketException`` 统一映射成 503 的
异常过滤器；区别是这里在建立连接的地方换异常类型，而不是在过滤器里对所有异常按类型猜。
"""

from __future__ import annotations

from sqlalchemy import event
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncEngine

# 08xxx：连接异常；57P01/57P02/57P03：管理员关闭、崩溃关闭、暂不接受连接；53300：连接数已满。
_CONNECTION_STATES = frozenset({"57P01", "57P02", "57P03", "53300"})


class DatabaseUnreachable(RuntimeError):
    """没能建立数据库连接；映射为 503、可重试。

    消息只有原始异常的类型名：原始异常的文字可能带主机名和端口，不写进日志和响应。
    原始异常保留在 ``__cause__``，调试器里看得到。
    """


def install_unreachable_guard(engine: AsyncEngine) -> None:
    """建立物理连接失败时抛 ``DatabaseUnreachable``。

    ``do_connect`` 事件的返回值会被当作新连接使用，所以这里自己调用方言的默认 ``connect``，
    成功就原样返回，行为与不装这个事件时相同。``CancelledError`` 是 ``BaseException``，不会被拦住，
    请求被取消时照常取消。
    """

    @event.listens_for(engine.sync_engine, "do_connect")
    def connect_or_unreachable(dialect, _record, cargs, cparams):
        try:
            return dialect.connect(*cargs, **cparams)
        except Exception as exc:
            raise DatabaseUnreachable(type(exc).__name__) from exc


def lost_connection(error: DBAPIError) -> bool:
    """已经拿到的连接在执行语句时断了，或数据库在关闭、不接受连接。"""
    if error.connection_invalidated:
        return True
    orig = error.orig
    state = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None) or ""
    return state.startswith("08") or state in _CONNECTION_STATES
