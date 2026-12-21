"""本机 Supabase CLI 栈的共享配置步骤，供开发启动和数据库集成测试复用。

职责：
- 定位仓库内锁定版本的 Supabase CLI（Windows 为 ``supabase.cmd``，Linux/macOS 为 ``supabase``）；
- 读取 ``supabase status`` 的连接信息（含本地密钥，只在内存里使用，不打印）；
- 创建/更新最小权限的 ``app_runtime`` 数据库角色；
- 生成后端运行所需的环境变量；
- 执行 Alembic 迁移并创建私有音频 bucket。

所有函数只接受 127.0.0.1/localhost 地址，拒绝云端连接，避免误改真实数据。
失败时抛出 ``RuntimeError`` 或 ``subprocess.CalledProcessError``，由调用脚本终止流程。

.NET 类比：相当于把 ``Program.cs`` 里的初始化步骤抽成一个静态帮助类，
两个入口（开发启动、集成测试）共用同一份逻辑，避免维护两套配置代码。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

import httpx
import psycopg
from psycopg import sql

ROOT = Path(__file__).resolve().parents[1]
LOCAL_HOSTS = ("127.0.0.1", "localhost")
AUDIO_BUCKET = "exhibition-audio"


def supabase_cli() -> str:
    """返回 Supabase CLI 可执行文件路径；优先使用 SUPABASE_CLI，其次仓库 node_modules。"""
    override = os.getenv("SUPABASE_CLI")
    if override:
        return override
    name = "supabase.cmd" if os.name == "nt" else "supabase"
    local = ROOT / "node_modules/.bin" / name
    if local.exists():
        return str(local)
    raise RuntimeError(
        "Supabase CLI not found; run `npm ci` in the repository root first"
    )


def supabase_status(workdir: Path | None = None) -> dict[str, str]:
    """读取 CLI 状态 JSON。workdir 为 None 时使用仓库根目录的开发栈。

    输出含本地 service_role 密钥：捕获到内存后解析，绝不回显到控制台。
    """
    command = [supabase_cli(), "status", "-o", "json"]
    if workdir is not None:
        command += ["--workdir", str(workdir)]
    result = subprocess.run(
        command, cwd=ROOT, capture_output=True, text=True, check=False
    )
    if result.returncode != 0:
        # 只输出 stderr；stdout 可能含密钥。
        raise RuntimeError("supabase status failed: " + result.stderr.strip()[-500:])
    # 新版 CLI 可能在 JSON 前输出提示行，因此从第一个 "{" 开始解析。
    status = json.loads(result.stdout[result.stdout.index("{") :])
    if urlparse(status["DB_URL"]).hostname not in LOCAL_HOSTS:
        raise RuntimeError("Only a local Supabase database is supported")
    return status


def ensure_runtime_role(db_url: str, password: str) -> None:
    """创建或更新无特权的 app_runtime 角色；已有角色若带特权则拒绝使用。

    业务代码通过该角色连接，RLS 才会真正生效（超级用户/BYPASSRLS 会绕过 RLS）。
    """
    with psycopg.connect(db_url, autocommit=True) as connection:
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
        "SUPABASE_STORAGE_KEY": status["SERVICE_ROLE_KEY"],
    }


def apply_migrations(
    env: dict[str, str] | None = None, python: str = sys.executable
) -> None:
    """在 backend/ 执行 ``alembic upgrade head``。env 中的变量覆盖 backend/.env。"""
    subprocess.run(
        [python, "-m", "alembic", "upgrade", "head"],
        cwd=ROOT / "backend",
        env={**os.environ, **(env or {})},
        check=True,
    )


def ensure_audio_bucket(api_url: str, service_key: str) -> None:
    """只创建固定的私有音频 bucket，不为浏览器角色增加 Storage 策略；已公开则拒绝。"""
    headers = {"apikey": service_key, "Authorization": "Bearer " + service_key}
    bucket_url = api_url + "/storage/v1/bucket"
    with httpx.Client(headers=headers, timeout=30) as client:
        existing = client.get(f"{bucket_url}/{AUDIO_BUCKET}")
        if existing.status_code == 200:
            if existing.json().get("public") is not False:
                raise RuntimeError(
                    "Audio bucket is public; refusing unsafe configuration"
                )
        elif existing.status_code in (400, 404) and existing.json().get(
            "statusCode"
        ) in (
            "404",
            404,
        ):
            created = client.post(
                bucket_url,
                json={
                    "id": AUDIO_BUCKET,
                    "name": AUDIO_BUCKET,
                    "public": False,
                    "file_size_limit": 10485760,
                    "allowed_mime_types": ["audio/webm", "audio/mp4", "audio/ogg"],
                },
            )
            if not created.is_success:
                raise RuntimeError("Cannot create private audio bucket")
        else:
            raise RuntimeError(
                "Storage unavailable; enable storage-api and postgrest first"
            )
