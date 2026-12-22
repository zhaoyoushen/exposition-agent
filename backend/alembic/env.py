"""数据库迁移使用独立管理员连接，业务进程不得复用此凭证。

迁移前先核对库里记录的 revision：如果它不在当前迁移链上（团队化之前的 0001–0009，或 PR #9
审查期间的第一版团队基线 t0001–t0003），说明库结构来自更早的基线，不能就地升级——
直接报错并给出重置命令，而不是让 alembic 只报“找不到 revision”或者静默成功。
"""

from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, pool
from sqlalchemy.engine import Connection

from alembic import context
from app.shared.infrastructure.config import Settings

RESET_COMMAND = "uv run --project backend python scripts/reset-app-schema.py --yes"


class StaleSchemaError(RuntimeError):
    """库的 revision 不属于当前迁移链；只能重置，不能升级。"""


def assert_known_revision(connection: Connection) -> None:
    """库里没有 revision（空库）或 revision 属于当前链时通过；否则抛 StaleSchemaError。"""
    current = MigrationContext.configure(connection).get_current_heads()
    known = {script.revision for script in context.script.walk_revisions()}
    stale = [revision for revision in current if revision not in known]
    if stale:
        raise StaleSchemaError(
            f"Database schema revision {', '.join(stale)!s} is not part of the current migration "
            f"chain ({', '.join(sorted(known))}). The schema was built from an earlier baseline "
            "(pre-team 0001-0009, or the first PR #9 team baseline t0001-t0003) and cannot be "
            "upgraded in place. Reset the local database from the repository root with: "
            f"{RESET_COMMAND} (drops all app data, keeps Auth accounts). For a non-local "
            "database, create an empty database and run the migrations. "
            "数据库结构来自更早的基线，不能就地升级，请运行上面的重置命令。"
        )


def run_migrations() -> None:
    settings = Settings()
    url = settings.migration_database_url.get_secret_value()
    if not url:
        raise RuntimeError("MIGRATION_DATABASE_URL is required")
    engine = create_engine(url, poolclass=pool.NullPool)
    try:
        with engine.connect() as connection:
            assert_known_revision(connection)
            # 读取 revision 会自动开启一个事务；先结束它，否则 alembic 认为事务由调用方管理，
            # 不提交迁移，连接关闭时整批迁移被回滚（而且退出码仍为 0）。
            connection.rollback()
            context.configure(connection=connection)
            with context.begin_transaction():
                context.run_migrations()
    finally:
        engine.dispose()


run_migrations()
