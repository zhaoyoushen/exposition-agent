"""一次性清除旧版私有录音对象；默认只统计，不打印路径或账号。

先部署已关闭旧上传的 API，再运行 --apply。对象删除由 Storage API 完成，
确认 bucket 对象数为零后才将旧元数据标记 deleted；文字消息与转写文本保留。
"""

import argparse
import sys
from pathlib import Path

import httpx
import psycopg

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from app.modules.capture.infrastructure.storage import BUCKET  # noqa: E402
from app.shared.infrastructure.config import Settings  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description="清除旧版音频对象；默认只预览计数")
    parser.add_argument("--apply", action="store_true", help="执行 Storage 删除和元数据封锁")
    parser.add_argument("--allow-remote", action="store_true", help="明确允许非本地 Supabase")
    args = parser.parse_args()
    settings = Settings()
    if not args.allow_remote and settings.supabase_url != "http://127.0.0.1:54321":
        parser.error("默认只允许本地 Supabase；远程环境需显式 --allow-remote")
    url = settings.migration_database_url.get_secret_value().replace(
        "postgresql+psycopg://", "postgresql://"
    )
    with psycopg.connect(url) as db:
        names = [
            row[0]
            for row in db.execute(
                "SELECT name FROM storage.objects WHERE bucket_id=%s ORDER BY name", (BUCKET,)
            )
        ]
        active = db.execute(
            "SELECT count(*) FROM app.audio_assets WHERE status<>'deleted'"
        ).fetchone()[0]
    print({"storage_objects": len(names), "active_audio_rows": active, "applied": args.apply})
    if not args.apply:
        return 0
    if names:
        key = settings.supabase_storage_key.get_secret_value()
        if not key:
            raise RuntimeError("清除旧录音需要 SUPABASE_STORAGE_KEY")
        headers = {"apikey": key, "Authorization": "Bearer " + key}
        with httpx.Client(timeout=45) as client:
            for start in range(0, len(names), 100):
                response = client.request(
                    "DELETE",
                    f"{settings.supabase_url.rstrip('/')}/storage/v1/object/{BUCKET}",
                    headers=headers,
                    json={"prefixes": names[start : start + 100]},
                )
                response.raise_for_status()
    with psycopg.connect(url) as db:
        remaining = db.execute(
            "SELECT count(*) FROM storage.objects WHERE bucket_id=%s", (BUCKET,)
        ).fetchone()[0]
        if remaining:
            raise RuntimeError(f"Storage 中仍有 {remaining} 个对象，旧元数据未封锁")
        db.execute(
            """UPDATE app.audio_assets SET status='deleted',deleted_at=COALESCE(deleted_at,now()),
               cleanup_after=now()+interval '1 day' WHERE status<>'deleted'"""
        )
        active_after = db.execute(
            "SELECT count(*) FROM app.audio_assets WHERE status<>'deleted'"
        ).fetchone()[0]
    print({"remaining_storage_objects": remaining, "active_audio_rows": active_after})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
