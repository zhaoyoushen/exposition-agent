"""运行数据库角色自检（ADR 0014 第 1 节）：防止把迁移账号误配成 API 的运行账号。

RLS 对超级用户、带 BYPASSRLS 的角色和（未 FORCE 的）表 owner 不生效。
API 只要用了这样的角色，所有团队隔离都会静默失效，所以启动时和 ``/ready`` 都要检查，
不满足就拒绝提供服务。

另外四项不直接绕过 RLS，但运行角色不该有（EA-CLOUD-01，QA EA-QA-39 F6），同样拒绝：

- ``CREATEROLE``：能新建角色、改别的角色的属性和成员关系，等于能给自己找到一条提权的路；
- ``CREATEDB``：能建库，在里面随意建对象；
- ``REPLICATION``：能发起流复制，绕开表上的一切权限把整个库读走；
- 是任何角色的成员：成员关系会带来那个角色的权限（``SET ROLE`` 或继承），而上面几项只看
  当前角色自己的属性，查不到通过成员关系得到的东西。部署说明建出的 ``app_runtime`` 不是
  任何角色的成员，所以这里不分是哪个角色，一律拒绝。只查直接成员关系就够了：间接成员必然
  先是某个角色的直接成员。

同一处还核对数据库的迁移 revision 等于代码期望的 ``EXPECTED_SCHEMA_REVISION``：
用更早的基线建过的库（PR #9 审查期间的 t0001–t0003，或团队化之前的 0001–0009）结构不同，
不能让它看起来健康（QA EA-QA-06 复核）。新增迁移时必须同步修改这个常量，
``tests/test_team_structure.py`` 断言它等于 alembic 的 head。

.NET 类比：类似在 ``Program.cs`` 启动时校验连接字符串用的不是 ``sa``，
区别是这里查询的是数据库实际授予的属性，而不是配置文本。
"""

from __future__ import annotations

from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, AsyncSession

from app.shared.infrastructure.db_availability import DatabaseUnreachable, abort_connection

ROLE_CHECK_QUERY = """
    SELECT r.rolsuper, r.rolbypassrls,
           EXISTS (
               SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'app' AND c.relkind = 'r'
                 AND pg_has_role(current_user, c.relowner, 'MEMBER')
           ) AS owns_app_tables,
           r.rolcreaterole, r.rolcreatedb, r.rolreplication,
           EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid) AS member_of_a_role,
           r.rolname
    FROM pg_roles r WHERE r.rolname = current_user
"""
ROLE_CHECK_SQL = text(ROLE_CHECK_QUERY)
# 顺序和 ROLE_CHECK_QUERY 的列一一对应；日志的 flags 用这些名字（空格换成下划线）。
ROLE_FLAGS = (
    "superuser",
    "bypassrls",
    "table owner",
    "createrole",
    "createdb",
    "replication",
    "role member",
)

EXPECTED_SCHEMA_REVISION = "tb0014"
# 先判断版本表存在且可读，再读取：直接 SELECT 不存在或无权限的表会让整个连接报错。
REVISION_READABLE_QUERY = """
    SELECT CASE WHEN to_regclass('public.alembic_version') IS NULL THEN false
                ELSE has_table_privilege('public.alembic_version', 'SELECT') END
"""
REVISION_QUERY = "SELECT version_num FROM public.alembic_version"
RESET_HINT = "uv run --project backend python scripts/reset-app-schema.py --yes"


class DatabaseNotServable(RuntimeError):
    """数据库连接可用但不能提供服务（角色不安全或结构不是期望的版本）；映射为 503。"""


class UnsafeDatabaseRole(DatabaseNotServable):
    """运行账号能绕过 RLS，或带着不该有的属性、成员关系；消息只含属性名，不含连接串或密码。

    ``problems`` 是命中的属性（``ROLE_FLAGS`` 里的名字），``role`` 是数据库报告的当前角色名。
    两者只写进服务日志（``describe_for_log``），不进 HTTP 响应：角色名不是秘密，
    但也没必要告诉浏览器。
    """

    def __init__(self, problems: list[str], role: str):
        super().__init__(
            "DATABASE_URL role is not safe to serve with (it bypasses row level security "
            "or carries privileges the runtime role must not have): " + ", ".join(problems)
        )
        self.problems, self.role = problems, role


class StaleSchema(DatabaseNotServable):
    """数据库 revision 不是代码期望的 head：旧基线建的库必须重置，未迁移的库必须先迁移。

    ``reason_zh`` 是给用户看的具体原因（版本表不可读、为空、多行或修订号不对），不含连接信息。
    """

    def __init__(self, message: str, reason_zh: str):
        super().__init__(message)
        self.reason_zh = reason_zh


async def assert_runtime_role(connection: AsyncConnection | AsyncSession) -> None:
    """角色不安全（``ROLE_FLAGS`` 里任何一项命中）或库 revision 不是期望值时抛出。"""
    row = (await connection.execute(ROLE_CHECK_SQL)).one()
    _raise_if_unsafe(tuple(row))
    readable = (await connection.execute(text(REVISION_READABLE_QUERY))).scalar_one()
    revisions = (
        [row[0] for row in await connection.execute(text(REVISION_QUERY))] if readable else None
    )
    _raise_if_stale(revisions)


def _raise_if_stale(revisions: list[str] | None) -> None:
    """``revisions`` 为 None 表示版本表不存在或不可读。只有“恰好一行且等于期望值”才通过；
    连接检查、启动自检和 /ready 共用这一个判断，所以对多行、空表的结论一致。"""
    if revisions is None:
        reason = "public.alembic_version is missing or not readable by this role (not migrated)"
        reason_zh = "数据库版本表不存在或不可读（尚未迁移）"
    elif not revisions:
        reason = "public.alembic_version is empty (not migrated)"
        reason_zh = "数据库版本表为空（尚未迁移）"
    elif len(revisions) > 1:
        reason = f"public.alembic_version has {len(revisions)} rows {sorted(revisions)!r}"
        reason_zh = f"数据库版本表有 {len(revisions)} 行，应只有 1 行"
    elif revisions[0] != EXPECTED_SCHEMA_REVISION:
        reason = f"database revision is {revisions[0]!r}"
        reason_zh = f"数据库修订号为 {revisions[0]}，程序需要 {EXPECTED_SCHEMA_REVISION}"
    else:
        return
    raise StaleSchema(
        f"Database schema is not at the expected revision {EXPECTED_SCHEMA_REVISION!r}: {reason}. "
        "Run the migrations; if the schema was built from an earlier baseline, reset it with: "
        + RESET_HINT,
        reason_zh,
    )


def _raise_if_unsafe(row: tuple) -> None:
    """``row`` 是 ROLE_CHECK_QUERY 的一行：``ROLE_FLAGS`` 对应的各项，最后一列是角色名。"""
    *flags, role = row
    problems = [name for name, flag in zip(ROLE_FLAGS, flags, strict=True) if flag]
    if problems:
        raise UnsafeDatabaseRole(problems, role)


def describe_for_log(exc: DatabaseNotServable) -> str:
    """503 时写进服务日志的原因（QA 对 PR #9 的意见）：值班的人不用连数据库就知道为什么拒绝服务。

    - 角色不安全：命中的属性和角色名，例如
      ``reason=unsafe_role flags=bypassrls+table_owner role='postgres'``；
    - 结构版本不对：异常消息（只有修订号和修复命令）。
    都不含连接串、密码或业务数据。角色名来自数据库，用 ``%r`` 输出，名字里的换行不会伪造日志行。
    """
    if isinstance(exc, UnsafeDatabaseRole):
        flags = "+".join(exc.problems).replace(" ", "_")
        return f"reason=unsafe_role flags={flags} role={exc.role!r}"
    return f"reason=stale_schema detail={str(exc)!r}"


def install_role_guard(engine: AsyncEngine) -> None:
    """连接池每建立一个新的物理连接就检查一次角色；不安全时这个连接直接失败。

    这样启动时数据库暂时连不上、自检被跳过的情况也被覆盖（QA EA-QA-06 D2）：
    之后任何入口（请求依赖、整理用的 UnitOfWork、回执查询）拿到的都是检查过的连接，
    一条业务语句都不会在不安全的角色上执行。只在建连时查一次，开销可忽略。

    已知限制（PR #9 的后续，有意不改）：**池里已有的连接不会重新检查**。连接建立之后数据库被
    迁移、或角色属性被改，这个连接照常被复用，直到被回收或进程重启；这期间只有 ``/ready``
    （每次请求都重新查）和新建的连接能发现。为什么不在每次取连接（``checkout`` 事件）时复查：
    每个请求多两到三条查询，而它要防的情况——API 运行期间改库——由部署顺序“先迁移、再重启 API”
    解决（deploy/README.md）；``pool_pre_ping`` 只探测连接是否还活着，不做这项检查。

    实现：SQLAlchemy 连接池的 ``connect`` 事件是同步回调，异步驱动通过
    ``run_async`` 在同一个连接上执行查询（asyncpg 的 ``fetchrow``）。
    失败时先断开这个原始连接（事件里抛错时连接池不会替我们关闭），再抛 UnsafeDatabaseRole
    或 StaleSchema（库 revision 不是期望的 head），presentation/errors.py 把它们映射为 503。

    检查用的查询本身失败（超时、连接刚建好就断了）时抛 ``DatabaseUnreachable``，同样是 503：
    这里拿到的是驱动的原始连接，异常不经过 SQLAlchemy 的包装，不换掉就会原样冒到最外层变成 500
    （QA EA-QA-39 F7）。这时用 ``abort_connection`` 直接关掉：连接可能已经没有回应，不再等它。
    等的人被取消时（``CancelledError``）同样先关掉，异常原样往外抛，不换成 503。
    """

    @event.listens_for(engine.sync_engine, "connect")
    def on_connect(dbapi_connection, _record) -> None:
        check_new_connection(dbapi_connection)


async def _probe(conn) -> tuple[tuple, list[str] | None]:
    """在 asyncpg 的原始连接上取角色属性和库的 revision。"""
    flags = tuple(await conn.fetchrow(ROLE_CHECK_QUERY))
    readable = await conn.fetchval(REVISION_READABLE_QUERY)
    rows = await conn.fetch(REVISION_QUERY) if readable else None
    return flags, ([row[0] for row in rows] if rows is not None else None)


def check_new_connection(dbapi_connection) -> None:
    """``install_role_guard`` 的事件体；单独成函数是为了不连数据库也能测失败的分支。"""
    try:
        flags, revisions = dbapi_connection.run_async(_probe)
    except BaseException as exc:
        abort_connection(dbapi_connection)
        if not isinstance(exc, Exception):
            raise  # 取消不是“连不上”，不能吞掉
        raise DatabaseUnreachable(type(exc).__name__) from exc
    try:
        _raise_if_unsafe(flags)
        _raise_if_stale(revisions)
    except DatabaseNotServable:
        abort_connection(dbapi_connection)  # 不用 close()：它等对端确认，没有时限
        raise
