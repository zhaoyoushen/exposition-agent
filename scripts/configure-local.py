"""仅配置本机 Supabase：生成运行角色密码、环境文件并应用 Alembic 迁移。

运行前执行 npm run infra:start。只连接 127.0.0.1 的 CLI 开发数据库，
不连接云端、不重置数据库、不删除现有业务记录。已有环境文件保留其他配置。

只连本机（EA-SEC-05）：已有配置的数据库主机只接受字面回环地址 127.0.0.1/::1（不接受 localhost）；
建角色经 ``ensure_runtime_role``（``local_stack.connect_pinned``），迁移经 ``apply_migrations``
（子进程去掉全部 PG* 变量，显式传入刚写好的迁移连接串）；设置了 PGSERVICE/PGSERVICEFILE 时拒绝运行。
"""

import json
import os
import secrets
from pathlib import Path
from urllib.parse import urlparse

from dotenv import dotenv_values
from local_stack import LOOPBACK_HOSTS
from local_supabase import (
    ROOT,
    apply_migrations,
    backend_env,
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
    if configured and urlparse(configured).hostname not in LOOPBACK_HOSTS:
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
    apply_migrations(values)
    print(
        "Local Auth/database configured; private env files written; migrations applied."
    )


if __name__ == "__main__":
    main()
