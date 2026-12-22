"""运行数据库角色自检（ADR 0014 第 1 节）：防止把迁移账号误配成 API 的运行账号。

RLS 对超级用户、带 BYPASSRLS 的角色和（未 FORCE 的）表 owner 不生效。
API 只要用了这样的角色，所有团队隔离都会静默失效，所以启动时和 ``/ready`` 都要检查，
不满足就拒绝提供服务。

.NET 类比：类似在 ``Program.cs`` 启动时校验连接字符串用的不是 ``sa``，
区别是这里查询的是数据库实际授予的属性，而不是配置文本。
"""

from __future__ import annotations

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

ROLE_CHECK_SQL = text("""
    SELECT r.rolsuper, r.rolbypassrls,
           EXISTS (
               SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'app' AND c.relkind = 'r'
                 AND pg_has_role(current_user, c.relowner, 'MEMBER')
           ) AS owns_app_tables
    FROM pg_roles r WHERE r.rolname = current_user
""")


class UnsafeDatabaseRole(RuntimeError):
    """运行账号能绕过 RLS；消息只含属性名，不含连接串或密码。"""


async def assert_runtime_role(connection: AsyncConnection | AsyncSession) -> None:
    """当前连接的角色是超级用户、有 BYPASSRLS 或是（或继承自）任一 app 表的 owner 时抛出。"""
    row = (await connection.execute(ROLE_CHECK_SQL)).one()
    problems = [
        name
        for name, flag in zip(("superuser", "bypassrls", "table owner"), row, strict=True)
        if flag
    ]
    if problems:
        raise UnsafeDatabaseRole(
            "DATABASE_URL role bypasses row level security: " + ", ".join(problems)
        )
