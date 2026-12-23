"""仅限本机：删除 app schema 后按团队基线（tb0001–tb0003）及其后的增量迁移重新迁移（ADR 0014 第 11 节）。

何时使用：本机开发库的 revision 不在当前迁移链上时——停在团队化之前的旧链（0001–0009），
或者用 PR #9 审查期间的第一版团队基线（t0001–t0003）建过——``alembic upgrade head`` 会由
``backend/alembic/env.py`` 报错并提示运行本脚本。运行后数据库从空的团队基线开始。

用法（仓库根目录，开发栈已由 ``npm run infra:start`` 启动）::

    uv run --project backend python scripts/reset-app-schema.py --yes

做什么：``DROP SCHEMA app CASCADE``、``DROP TABLE IF EXISTS public.alembic_version``，
再执行 ``python -m alembic upgrade head``。

不做什么：不删 Docker 卷，不动 ``auth`` schema（本机账号保留，下次打开应用时
``GET /api/v1/me`` 自动建个人团队），不连接云端。

保护：只接受 ``supabase status`` 报告的 127.0.0.1:54322 开发库（字面回环地址，不接受 localhost）；
不带 ``--yes`` 时只打印将要执行的操作并退出。连接经 ``local_stack.connect_pinned``，迁移经
``apply_migrations``（子进程去掉全部 PG* 变量、显式传入同一个连接串），所以 PGHOSTADDR 等环境变量
改不了目标；设置了 PGSERVICE/PGSERVICEFILE 时拒绝运行（EA-SEC-05）。
失败语义：任何一步失败都抛异常并以非零退出码结束；DROP 在一个事务内完成。
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from local_stack import LOOPBACK_HOSTS, connect_pinned, require_local_dsn  # noqa: E402
from local_supabase import apply_migrations, supabase_status  # noqa: E402

DEV_DB_PORT = 54322


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--yes", action="store_true", help="确认删除本机 app schema 中的全部数据")
    args = parser.parse_args()

    status = supabase_status()
    db_url = status["DB_URL"]
    target = require_local_dsn(db_url)
    if target["host"] not in LOOPBACK_HOSTS or target["port"] != DEV_DB_PORT:
        raise RuntimeError("Only the local development database on port 54322 can be reset")
    if not args.yes:
        print("Would drop schema app and public.alembic_version on 127.0.0.1:54322, then")
        print("run alembic upgrade head. Re-run with --yes to proceed.")
        return 1
    with connect_pinned(db_url) as connection:
        connection.execute("DROP SCHEMA IF EXISTS app CASCADE")
        connection.execute("DROP TABLE IF EXISTS public.alembic_version")
    # 迁移用刚才删过的同一个库（supabase status 的 DB_URL），不依赖 backend/.env 里写的是什么。
    apply_migrations(
        {"MIGRATION_DATABASE_URL": db_url.replace("postgresql://", "postgresql+psycopg://", 1)}
    )
    print("app schema reset to the team baseline; accounts in auth are unchanged.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
