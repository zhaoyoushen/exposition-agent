"""运行数据库角色自检（ADR 0014 第 1 节）：防止把迁移账号误配成 API 的运行账号。

RLS 对超级用户、带 BYPASSRLS 的角色和（未 FORCE 的）表 owner 不生效。
API 只要用了这样的角色，所有团队隔离都会静默失效，所以启动时和 ``/ready`` 都要检查，
不满足就拒绝提供服务。

.NET 类比：类似在 ``Program.cs`` 启动时校验连接字符串用的不是 ``sa``，
区别是这里查询的是数据库实际授予的属性，而不是配置文本。
"""

from __future__ import annotations

from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, AsyncSession

ROLE_CHECK_QUERY = """
    SELECT r.rolsuper, r.rolbypassrls,
           EXISTS (
               SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'app' AND c.relkind = 'r'
                 AND pg_has_role(current_user, c.relowner, 'MEMBER')
           ) AS owns_app_tables
    FROM pg_roles r WHERE r.rolname = current_user
"""
ROLE_CHECK_SQL = text(ROLE_CHECK_QUERY)
ROLE_FLAGS = ("superuser", "bypassrls", "table owner")


class UnsafeDatabaseRole(RuntimeError):
    """运行账号能绕过 RLS；消息只含属性名，不含连接串或密码。"""


async def assert_runtime_role(connection: AsyncConnection | AsyncSession) -> None:
    """当前连接的角色是超级用户、有 BYPASSRLS 或是（或继承自）任一 app 表的 owner 时抛出。"""
    row = (await connection.execute(ROLE_CHECK_SQL)).one()
    _raise_if_unsafe(tuple(row))


def _raise_if_unsafe(flags: tuple) -> None:
    problems = [name for name, flag in zip(ROLE_FLAGS, flags, strict=True) if flag]
    if problems:
        raise UnsafeDatabaseRole(
            "DATABASE_URL role bypasses row level security: " + ", ".join(problems)
        )


def install_role_guard(engine: AsyncEngine) -> None:
    """连接池每建立一个新的物理连接就检查一次角色；不安全时这个连接直接失败。

    这样启动时数据库暂时连不上、自检被跳过的情况也被覆盖（QA EA-QA-06 D2）：
    之后任何入口（请求依赖、整理用的 UnitOfWork、回执查询）拿到的都是检查过的连接，
    一条业务语句都不会在不安全的角色上执行。只在建连时查一次，开销可忽略。

    实现：SQLAlchemy 连接池的 ``connect`` 事件是同步回调，异步驱动通过
    ``run_async`` 在同一个连接上执行查询（asyncpg 的 ``fetchrow``）。
    失败时先关闭这个原始连接（事件里抛错时连接池不会替我们关闭），再抛 UnsafeDatabaseRole，
    presentation/errors.py 把它映射为 503。
    """

    @event.listens_for(engine.sync_engine, "connect")
    def check_new_connection(dbapi_connection, _record) -> None:
        row = dbapi_connection.run_async(lambda conn: conn.fetchrow(ROLE_CHECK_QUERY))
        try:
            _raise_if_unsafe(tuple(row))
        except UnsafeDatabaseRole:
            dbapi_connection.close()
            raise
