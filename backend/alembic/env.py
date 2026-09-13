"""数据库迁移使用独立管理员连接，业务进程不得复用此凭证。"""

from sqlalchemy import create_engine, pool

from alembic import context
from app.shared.infrastructure.config import Settings


def run_migrations() -> None:
    settings = Settings()
    url = settings.migration_database_url.get_secret_value()
    if not url:
        raise RuntimeError("MIGRATION_DATABASE_URL is required")
    engine = create_engine(url, poolclass=pool.NullPool)
    with engine.connect() as connection:
        context.configure(connection=connection)
        with context.begin_transaction():
            context.run_migrations()
    engine.dispose()


run_migrations()
