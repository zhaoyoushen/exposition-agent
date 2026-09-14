"""一次性管理命令，可交给系统定时器；默认每批 100 条，只输出结果计数。

使用 MIGRATION_DATABASE_URL 的管理权限，必须在受控运维终端运行，
HTTP 应用不会调用此入口。--dry-run 只预览；--owner 可收窄到一个账号。
"""

import argparse
import asyncio
import json
import sys
from pathlib import Path
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import httpx  # noqa: E402
from sqlalchemy.engine import URL, make_url  # noqa: E402
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine  # noqa: E402

from app.modules.capture.infrastructure.cleanup import cleanup_audio  # noqa: E402
from app.modules.capture.infrastructure.storage import SupabaseAudioStorage  # noqa: E402
from app.shared.infrastructure.config import Settings  # noqa: E402


def cleanup_database_url(value: str) -> URL:
    """管理连接转 asyncpg URL；两种驱动的 TLS 参数名不同，不能只替换驱动名。

    类似 DbConnectionStringBuilder 的结构化修改，保留 URL 编码密码而不拼接或输出秘密。
    这里只转换已说明的 sslmode 参数，自定义证书/其他供应商参数仍需独立验证。
    """
    url = make_url(value).set(drivername="postgresql+asyncpg")
    mode = url.query.get("sslmode")
    if mode is not None:
        url = url.difference_update_query(["sslmode"]).update_query_dict({"ssl": mode})
    return url


async def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--owner", type=UUID)
    parser.add_argument("--limit", type=int, default=100, choices=range(1, 1001), metavar="1..1000")
    args = parser.parse_args()
    settings = Settings()
    url = settings.migration_database_url.get_secret_value()
    if not url or not settings.supabase_storage_key.get_secret_value():
        print("Cleanup requires database and storage management configuration.")
        return 1
    engine = create_async_engine(cleanup_database_url(url), hide_parameters=True)
    try:
        async with httpx.AsyncClient() as client:
            result = await cleanup_audio(
                async_sessionmaker(engine),
                SupabaseAudioStorage(
                    client, settings.supabase_url, settings.supabase_storage_key.get_secret_value()
                ),
                limit=args.limit,
                owner_id=args.owner,
                dry_run=args.dry_run,
            )
        print(json.dumps(result))
        return 1 if result["failed"] else 0
    except Exception:
        print("Cleanup unavailable; retry after checking local management configuration.")
        return 1
    finally:
        await engine.dispose()


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
