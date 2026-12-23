"""本机 Supabase CLI 栈的共享配置步骤，供开发启动和数据库集成测试复用。

职责：
- 定位仓库内锁定版本的 Supabase CLI（Windows 为 ``supabase.cmd``，Linux/macOS 为 ``supabase``）；
- 读取 ``supabase status`` 的连接信息（含本地密钥，只在内存里使用，不打印）；
- 创建/更新最小权限的 ``app_runtime`` 数据库角色；
- 生成后端运行所需的环境变量；
- 执行 Alembic 迁移（服务端不保存录音，因此不再创建音频 bucket）。

只连本机（EA-SEC-05，规则在 ``scripts/local_stack.py``）：数据库地址只接受字面回环地址
127.0.0.1/::1（不接受 localhost，不做名称解析）；``ensure_runtime_role`` 经 ``connect_pinned``
显式传 host/hostaddr/port，PG* 环境变量改不了目标；``apply_migrations`` 的 alembic 子进程去掉
全部 PG* 变量并显式写入检查过的迁移连接串；Supabase CLI 不带代理变量、关闭遥测。
失败时抛出 ``RuntimeError``（含 ``CleanupRefused``）或 ``subprocess.CalledProcessError``，
由调用脚本终止流程。

.NET 类比：相当于把 ``Program.cs`` 里的初始化步骤抽成一个静态帮助类，
两个入口（开发启动、集成测试）共用同一份逻辑，避免维护两套配置代码。
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

from dotenv import dotenv_values
from local_stack import (
    MIGRATION_URL_ENV,
    alembic_child_env,
    connect_pinned,
    supabase_cli,
    supabase_cli_env,
    supabase_status,
)
from psycopg import sql

ROOT = Path(__file__).resolve().parents[1]

# supabase_cli、supabase_cli_env、supabase_status 的实现在 local_stack（只有一份），这里导出给
# configure-local.py、reset-app-schema.py、test-integration.py、confirm-local-user.py 用。
__all__ = ["supabase_cli", "supabase_cli_env", "supabase_status"]


def ensure_runtime_role(db_url: str, password: str) -> None:
    """创建或更新无特权的 app_runtime 角色；已有角色若带特权则拒绝使用。

    业务代码通过该角色连接，RLS 才会真正生效（超级用户/BYPASSRLS 会绕过 RLS）。
    ``db_url`` 来自 ``supabase status``；经 ``connect_pinned`` 只连本机（规则见 local_stack）。
    """
    with connect_pinned(db_url, autocommit=True) as connection:
        role = connection.execute(
            "SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole "
            "FROM pg_roles WHERE rolname='app_runtime'"
        ).fetchone()
        if role and any(role):
            raise RuntimeError(
                "Existing app_runtime has elevated permissions; refusing to use it"
            )
        # Supabase 的 postgres 管理角色不一定是超级用户。已有角色只更新密码，
        # 不重复 ALTER SUPERUSER/BYPASSRLS 属性，避免无意义的特权操作。
        command = (
            "ALTER ROLE app_runtime PASSWORD {}"
            if role
            else "CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE "
            "NOINHERIT NOBYPASSRLS PASSWORD {}"
        )
        connection.execute(sql.SQL(command).format(sql.Literal(password)))
        connection.execute("GRANT CONNECT ON DATABASE postgres TO app_runtime")


def backend_env(status: dict[str, str], password: str) -> dict[str, str]:
    """根据 CLI 状态生成后端环境变量（运行连接用 app_runtime，迁移连接用管理角色）。"""
    db_url = status["DB_URL"]
    endpoint = urlparse(db_url)
    return {
        "APP_ENV": "development",
        "DATABASE_URL": (
            f"postgresql+asyncpg://app_runtime:{password}@{endpoint.hostname}:{endpoint.port}"
            "/postgres"
        ),
        "MIGRATION_DATABASE_URL": db_url.replace(
            "postgresql://", "postgresql+psycopg://", 1
        ),
        "SUPABASE_URL": status["API_URL"],
        "SUPABASE_PUBLISHABLE_KEY": status.get("PUBLISHABLE_KEY") or status["ANON_KEY"],
    }


def migration_url(env: dict[str, str] | None = None) -> str:
    """alembic 将要用的迁移连接串。

    按 env 参数、当前进程环境（不分大小写）、backend/.env 的顺序取第一个。

    与 pydantic 设置的优先级一致（环境变量优先于 .env 文件）。都没有时抛 RuntimeError。
    """
    for source in (env or {}, os.environ):
        for key, value in source.items():
            if key.upper() == MIGRATION_URL_ENV and value:
                return value
    value = dotenv_values(ROOT / "backend/.env").get(MIGRATION_URL_ENV)
    if not value:
        raise RuntimeError(f"{MIGRATION_URL_ENV} is not configured (env or backend/.env)")
    return value


def apply_migrations(
    env: dict[str, str] | None = None, python: str = sys.executable
) -> None:
    """在 backend/ 执行 ``alembic upgrade head``。env 中的变量覆盖 backend/.env。

    子进程环境由 ``local_stack.alembic_child_env`` 生成：迁移连接串必须是字面回环地址，
    去掉全部 PG* 变量（EA-SEC-05），连接串作为环境变量显式传入。
    """
    child_env = alembic_child_env(migration_url(env), env)
    subprocess.run(
        [python, "-m", "alembic", "upgrade", "head"],
        cwd=ROOT / "backend",
        env=child_env,
        check=True,
    )
