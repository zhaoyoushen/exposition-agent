"""仅配置本机 Supabase：生成运行角色密码、环境文件并应用 Alembic 迁移。

运行前执行 npm run infra:start。只连接 127.0.0.1 的 CLI 开发数据库，
不连接云端、不重置数据库、不删除现有业务记录。已有环境文件保留其他配置。
"""

import json
import os
import secrets
from pathlib import Path
from urllib.parse import urlparse

from dotenv import dotenv_values
from local_supabase import (
    LOCAL_HOSTS,
    ROOT,
    apply_migrations,
    backend_env,
    ensure_audio_bucket,
    ensure_runtime_role,
    supabase_status,
)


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
    status = supabase_status()
    env_path = ROOT / "backend/.env"
    previous = dotenv_values(env_path) if env_path.exists() else {}
    configured = previous.get("DATABASE_URL", "") or ""
    if configured and urlparse(configured).hostname not in LOCAL_HOSTS:
        raise RuntimeError(
            "Existing backend configuration is not local; refusing to overwrite it"
        )
    password = urlparse(configured).password if configured else None
    password = password or secrets.token_hex(24)
    ensure_runtime_role(status["DB_URL"], password)
    values = backend_env(status, password)
    update_env(env_path, values)
    update_env(
        ROOT / "apps/web/.env.local",
        {
            "BACKEND_ORIGIN": "http://127.0.0.1:8000",
            "NEXT_PUBLIC_SUPABASE_URL": status["API_URL"],
            "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY": values["SUPABASE_PUBLISHABLE_KEY"],
        },
    )
    apply_migrations()
    ensure_audio_bucket(status["API_URL"], status["SERVICE_ROLE_KEY"])
    print(
        "Local Auth/database configured; private env files written; migrations applied."
    )


if __name__ == "__main__":
    main()
