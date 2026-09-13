"""仅配置本机 Supabase：生成运行角色密码、环境文件并应用 Alembic 迁移。

运行前执行 npm run infra:start。只连接 127.0.0.1 的 CLI 开发数据库，
不连接云端、不重置数据库、不删除现有业务记录。已有环境文件保留其他配置。
"""

import json
import os
import secrets
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

import httpx
import psycopg
from dotenv import dotenv_values
from psycopg import sql

ROOT = Path(__file__).resolve().parents[1]


def update_env(path: Path, values: dict[str, str]) -> None:
    existing = dict(dotenv_values(path)) if path.exists() else {}
    existing.update(values)
    # JSON 双引号可被 dotenv 解析，避免密码中的特殊符号被解释。
    path.write_text(
        "\n".join(
            f"{key}={json.dumps(value)}"
            for key, value in existing.items()
            if value is not None
        )
        + "\n",
        encoding="utf-8",
    )


def main() -> None:
    local_node = ROOT / ".tools/node-v24.21.0-win-x64"
    if local_node.exists():
        os.environ["PATH"] = str(local_node) + os.pathsep + os.environ["PATH"]
    # CLI 输出包含本地密钥：只在内存中解析，不能打印完整结果。
    result = subprocess.run(
        [str(ROOT / "node_modules/.bin/supabase.cmd"), "status", "-o", "json"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    status = json.loads(result.stdout)
    db_url = status["DB_URL"]
    if urlparse(db_url).hostname not in ("127.0.0.1", "localhost"):
        raise RuntimeError("This setup script only supports a local database")
    env_path = ROOT / "backend/.env"
    previous = dotenv_values(env_path) if env_path.exists() else {}
    configured = previous.get("DATABASE_URL", "") or ""
    if configured and urlparse(configured).hostname not in ("127.0.0.1", "localhost"):
        raise RuntimeError(
            "Existing backend configuration is not local; refusing to overwrite it"
        )
    password = urlparse(configured).password if configured else None
    password = password or secrets.token_hex(24)
    with psycopg.connect(db_url, autocommit=True) as connection:
        role = connection.execute(
            "SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname='app_runtime'"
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
            else "CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD {}"
        )
        connection.execute(sql.SQL(command).format(sql.Literal(password)))
        connection.execute("GRANT CONNECT ON DATABASE postgres TO app_runtime")
    endpoint = urlparse(db_url)
    runtime_url = f"postgresql+asyncpg://app_runtime:{password}@{endpoint.hostname}:{endpoint.port}/postgres"
    key = status.get("PUBLISHABLE_KEY") or status["ANON_KEY"]
    update_env(
        env_path,
        {
            "APP_ENV": "development",
            "DATABASE_URL": runtime_url,
            "MIGRATION_DATABASE_URL": db_url.replace(
                "postgresql://", "postgresql+psycopg://", 1
            ),
            "SUPABASE_URL": status["API_URL"],
            "SUPABASE_PUBLISHABLE_KEY": key,
            "SUPABASE_STORAGE_KEY": status["SERVICE_ROLE_KEY"],
        },
    )
    update_env(
        ROOT / "apps/web/.env.local",
        {
            "BACKEND_ORIGIN": "http://127.0.0.1:8000",
            "NEXT_PUBLIC_SUPABASE_URL": status["API_URL"],
            "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY": key,
        },
    )
    subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=ROOT / "backend",
        check=True,
    )
    # 只创建固定的私有音频 bucket，不为浏览器角色增加 Storage 策略。
    storage_headers = {
        "apikey": status["SERVICE_ROLE_KEY"],
        "Authorization": "Bearer " + status["SERVICE_ROLE_KEY"],
    }
    bucket_url = status["API_URL"] + "/storage/v1/bucket"
    with httpx.Client(headers=storage_headers, timeout=30) as client:
        existing = client.get(bucket_url + "/exhibition-audio")
        if existing.status_code == 200:
            if existing.json().get("public") is not False:
                raise RuntimeError(
                    "Audio bucket is public; refusing unsafe configuration"
                )
        elif existing.status_code in (400, 404) and existing.json().get(
            "statusCode"
        ) in ("404", 404):
            created = client.post(
                bucket_url,
                json={
                    "id": "exhibition-audio",
                    "name": "exhibition-audio",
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
    print(
        "Local Auth/database configured; private env files written; migrations applied."
    )


if __name__ == "__main__":
    main()
