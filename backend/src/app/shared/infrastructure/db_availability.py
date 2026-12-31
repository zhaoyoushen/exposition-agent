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

3. **数据库不回应**（EA-CLOUD-01，QA EA-QA-39 F1）。连接没有断，对端只是不说话（云上经过负载均衡
   或防火墙时的“半开连接”）。没有上限时请求会一直等，等的人把连接池占满，后来的请求再等 30 秒
   后变成 500。所以每一步都有上限（``DatabaseTimeouts``），超过上限同样是 503：

   ==================  ==========================  =====================================
   哪一步              上限由谁执行                 抛出的异常 → 日志里的 exception_type
   ==================  ==========================  =====================================
   建立连接            asyncpg ``timeout``          ``TimeoutError`` → 第 1 条的入口
   取出池里的连接      ``install_liveness_ping``    探测没有回应就丢掉这条连接、另建一条
   等连接池的空位      连接池 ``pool_timeout``      SQLAlchemy 的 ``TimeoutError`` → ``PoolTimeout``
   一条语句（服务器）  ``statement_timeout``        SQLSTATE 57014 → ``QueryCanceledError``
   一条语句（客户端）  asyncpg ``command_timeout``  ``TimeoutError``
   两条语句之间        ``idle_in_transaction_…``    服务器断开连接 → ``InterfaceError``、``Error``
   ==================  ==========================  =====================================

   语句为什么有两道：``statement_timeout`` 由 PostgreSQL 自己执行，到时间取消语句、事务回滚，连接
   还能接着用，这是正常情况下生效的那一道。但数据库不回应时取消的消息也到不了，所以客户端等到
   ``client_seconds`` 就自己放弃，并把这条连接直接丢掉（它的状态已经不可知）：不在上面
   ``ROLLBACK``（那要再等一次超时），也不放回连接池。

   等的人自己被取消时（``/ready`` 的 3 秒到点、后台任务被取消）也一样直接丢掉。取消是
   ``CancelledError``，不是 ``Exception``，``except Exception`` 接不住，所以统一在连接池的
   ``invalidate`` 事件里断开（``install_unreachable_guard``），不靠每一处自己记得接。

不在这里处理的：运行角色不安全、库结构版本不对（``role_check.DatabaseNotServable``，同样是 503）。
它们发生在连接建立之后的 ``connect`` 事件里，不经过这里的 ``do_connect``。

.NET 类比：类似把 ``SqlException``（网络类错误号）和 ``SocketException`` 统一映射成 503 的
异常过滤器；区别是这里在建立连接的地方换异常类型，而不是在过滤器里对所有异常按类型猜。
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import event
from sqlalchemy.exc import DBAPIError, DisconnectionError
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

# 08xxx：连接异常；57P01/57P02/57P03：管理员关闭、崩溃关闭、暂不接受连接；53300：连接数已满；
# 25P03：事务空闲超过 idle_in_transaction_session_timeout，服务器断开了连接。
_CONNECTION_STATES = frozenset({"57P01", "57P02", "57P03", "53300", "25P03"})
# 57014 query_canceled：语句超过 statement_timeout 被服务器取消（管理员手工取消也是这个码）。
_STATEMENT_TIMEOUT_STATE = "57014"
#: 等连接池空位超时在日志里的 exception_type。SQLAlchemy 的异常类也叫 TimeoutError，
#: 和语句超时、建连超时的内置 TimeoutError 同名，原样写进日志就分不清是哪一种。
POOL_TIMEOUT_LOG_NAME = "PoolTimeout"


@dataclass(frozen=True)
class DatabaseTimeouts:
    """运行连接各处等待的上限（秒）。默认值就是生产用的值，架构师 2026-12-31 定（EA-CLOUD-01）。

    - ``connect_seconds``：建立一条连接；
    - ``pool_seconds``：等连接池的空位；
    - ``statement_seconds``：一条语句，由 PostgreSQL 执行。依据：3 万客户的团队导出 1 万位（单次
      导出的上限）时最慢的一条语句本机实测最长 522 ms，5 秒约是它的十倍。上限按语句算，不按请求算：
      那次导出整个请求 6.8 秒，大部分是 Python 校验和生成表格，不是数据库；
    - ``client_seconds``：客户端等一条语句（包括取连接时的探测）的上限，比服务器的多 3 秒，
      正常情况下让服务器先取消；
    - ``idle_transaction_seconds``：一个事务开着、却没有语句在执行的时间，由 PostgreSQL 执行。
      到时间服务器断开这条连接、回滚事务、放开它拿着的锁。防的是客户端已经放弃（超时、断网），
      而服务器不知道，锁一直留着挡住别人（QA EA-QA-43 2-D）。比语句上限宽，因为正常请求在两条
      语句之间也要算东西：1 万位客户的导出整个请求约 7 秒，30 秒约是它的四倍。

    为什么是 8 而不是更宽：数据库不回应时，拿着池里旧连接的请求先等满 ``client_seconds``，再等
    ``connect_seconds`` 建新连接，8 + 5 = 13 秒，在“15 秒内得到 503”的验收之内。例外：登录能过、
    之后才不回应时，新连接上的角色检查还要再等一次 ``client_seconds``，8 + 8 = 16 秒，并发时实测
    约 16–18 秒（EA-QA-43；Product Owner 接受）。

    这些值不是环境变量：只在这里一处，云端数据库更慢时实测后改这里。测试用 ``create_app`` 的
    ``database_timeouts`` 参数换成更短的值。只用于 API 的运行连接；迁移（alembic，
    ``MIGRATION_DATABASE_URL``）自己建连接，不经过这里，长时间的迁移语句不会被取消。
    """

    connect_seconds: float = 5.0
    pool_seconds: float = 5.0
    statement_seconds: float = 5.0
    client_seconds: float = 8.0
    idle_transaction_seconds: float = 30.0


def create_runtime_engine(url: str, timeouts: DatabaseTimeouts | None = None) -> AsyncEngine:
    """创建 API 的运行引擎：带各处超时、连不上时的异常转换和取连接时的探测。

    输入：``DATABASE_URL`` 的原文（asyncpg）和超时。返回的引擎还没有连接数据库（连接池是懒的）。
    ``connect_args`` 原样传给 ``asyncpg.connect``：

    - ``timeout``：建立一条连接（含 TLS 和登录）的上限；
    - ``command_timeout``：客户端等一条语句的上限；
    - ``server_settings``：连接的启动参数，这里让 PostgreSQL 给这条连接设 ``statement_timeout``
      和 ``idle_in_transaction_session_timeout``（都是毫秒）。
      用启动参数而不是连上之后再执行 ``SET``，是因为少一次往返，也不会被事务回滚撤销。
      只对这个引擎的连接生效，不改角色或数据库的默认值。云端经连接池代理时这个参数可能被丢掉
      （未验证，deploy/README.md 的清单要求用 ``SHOW statement_timeout`` 核对）；丢掉时还有
      客户端的 ``command_timeout`` 限制请求。

    ``pool_timeout`` 是等连接池空位的上限（SQLAlchemy 默认 30 秒）。连接池大小沿用默认
    （5 条常驻 + 10 条临时）。
    ``pool_pre_ping`` 换成了 ``install_liveness_ping``：自带的探测没有超时。

    .NET 类比：相当于连接字符串里的 ``Connect Timeout``、``Command Timeout`` 和连接池的等待上限；
    区别是 Npgsql 的 ``Command Timeout`` 只在客户端，这里服务器和客户端各有一道。
    """
    timeouts = timeouts or DatabaseTimeouts()
    engine = create_async_engine(
        url,
        hide_parameters=True,
        pool_timeout=timeouts.pool_seconds,
        connect_args={
            "timeout": timeouts.connect_seconds,
            "command_timeout": timeouts.client_seconds,
            "server_settings": {
                "statement_timeout": str(round(timeouts.statement_seconds * 1000)),
                "idle_in_transaction_session_timeout": str(
                    round(timeouts.idle_transaction_seconds * 1000)
                ),
            },
        },
    )
    install_unreachable_guard(engine)
    install_liveness_ping(engine, timeouts.client_seconds)
    return engine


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

    @event.listens_for(engine.sync_engine, "handle_error")
    def client_timeout_is_unreachable(context):
        """客户端等语句超时（asyncpg ``command_timeout``）：作废连接，换成 ``DatabaseUnreachable``。

        asyncpg 超时抛的是内置 ``TimeoutError``，不是驱动的异常类型，SQLAlchemy 不包装、也不认为
        连接坏了。不处理的话：(1) 它冒到最外层是 500；(2) 会话收尾时还要在这条没人回应的连接上
        ``ROLLBACK``，再等一次超时；(3) 后台整理把它误认成“模型超时”（service.execute 里
        ``except TimeoutError``）。``is_disconnect = True`` 让 SQLAlchemy 作废这条连接、跳过
        ROLLBACK、不放回连接池；返回值替换掉原来的异常。先 ``abort_connection``：SQLAlchemy
        作废连接时会先礼貌地关闭（等对端确认，最多 2 秒），对一条没有回应的连接这 2 秒是白等。

        外层的 ``asyncio.timeout``（例如 /ready 的 3 秒）不会走到这个分支：它在语句里注入的是
        ``CancelledError``，到 ``async with`` 的边界才变成 ``TimeoutError``。
        """
        if isinstance(context.original_exception, TimeoutError):
            context.is_disconnect = True
            if context.connection is not None and not context.connection.closed:
                abort_connection(context.connection.connection.dbapi_connection)
            return DatabaseUnreachable("TimeoutError")
        return None

    @event.listens_for(engine.sync_engine, "invalidate")
    def abort_before_graceful_close(dbapi_connection, _record, _exception):
        """连接池作废任何一条连接之前，先直接断开它。

        为什么需要：等数据库的人被取消时（``CancelledError``），SQLAlchemy 自己会作废这条连接，但
        接着要礼貌地关闭它；asyncpg 的 ``close(timeout=2)`` 先等“请服务器取消这条语句”的消息送达，
        这一步不受 2 秒限制，数据库不回应时永远等不到。结果是请求挂住、连接池的位置不还
        （EA-QA-43：``/ready`` 每次漏一个，15 个漏完后所有请求都是 503，直到重启）。
        已经断开的连接再关一次什么也不等，所以位置立刻还回去。

        放在这个事件里是因为所有路径都经过它：探测、语句、COMMIT 时被取消，``/ready`` 和业务
        请求都一样。被作废的连接本来就不再使用，没有“礼貌关闭”的必要；未提交的事务由服务器回滚。
        """
        abort_connection(dbapi_connection)


def install_liveness_ping(engine: AsyncEngine, seconds: float) -> None:
    """每次从连接池取出连接时先发一条空语句，``seconds`` 秒内没有回应就丢掉它、另建一条。

    作用和 ``pool_pre_ping=True`` 相同（数据库重启后池里的旧连接不会让下一个请求失败），区别是
    带上限：SQLAlchemy 自带的探测只受 ``command_timeout`` 限制，而那个值是按最慢的正常语句定的，
    对“连接还在不在”来说太长——数据库不回应时每个请求都要等满它。

    ``checkout`` 事件里抛 ``DisconnectionError`` 是 SQLAlchemy 约定的写法：连接池作废这条连接并
    重新建连；重建失败时抛的是 ``do_connect`` 那里的 ``DatabaseUnreachable``。所以数据库不回应时
    一个请求最多等：探测 ``seconds`` + 建连超时。
    """

    async def ping(connection) -> None:
        await connection.fetchrow(";", timeout=seconds)

    @event.listens_for(engine.sync_engine, "checkout")
    def ping_or_replace(dbapi_connection, _record, _proxy) -> None:
        try:
            dbapi_connection.run_async(ping)
        except Exception as exc:
            abort_connection(dbapi_connection)
            raise DisconnectionError() from exc


def abort_connection(dbapi_connection) -> None:
    """立刻关掉一条没有回应的连接，不等对端确认。

    ``dbapi_connection`` 是 SQLAlchemy 给 asyncpg 连接套的适配器，``driver_connection`` 是 asyncpg
    自己的连接。asyncpg 的 ``terminate()`` 直接关套接字，并取消它为“请服务器取消这条语句”而另开的
    后台连接（否则数据库不回应期间每次超时都会留下一个）。它是同步方法、中途不会让出，所以不会
    在这里又被取消一次；对已经关掉的连接再调用没有效果。
    """
    dbapi_connection.driver_connection.terminate()


def lost_connection(error: DBAPIError) -> bool:
    """已经拿到的连接在执行语句时断了，或数据库在关闭、不接受连接。"""
    if error.connection_invalidated:
        return True
    orig = error.orig
    state = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None) or ""
    return state.startswith("08") or state in _CONNECTION_STATES


def statement_timed_out(error: DBAPIError) -> bool:
    """语句被服务器取消（超过 ``statement_timeout``）。事务已回滚，连接还能用，可以重试。"""
    orig = error.orig
    state = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None)
    return state == _STATEMENT_TIMEOUT_STATE
