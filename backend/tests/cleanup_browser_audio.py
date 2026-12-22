"""仅清理浏览器测试创建的本地 audio-upload-* 临时账号的音频清单与对象。"""

import sys
from pathlib import Path
from urllib.parse import urlparse
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import httpx  # noqa: E402
import psycopg  # noqa: E402

from app.modules.capture.application.contracts import object_key  # noqa: E402
from app.modules.capture.infrastructure.storage import BUCKET  # noqa: E402
from app.shared.infrastructure.config import Settings  # noqa: E402


def main() -> None:
    owner = UUID(sys.argv[1])
    settings = Settings()
    assert urlparse(settings.supabase_url).hostname in ("127.0.0.1", "localhost")
    key = settings.supabase_storage_key.get_secret_value()
    headers = {"apikey": key, "Authorization": "Bearer " + key}
    user = httpx.get(f"{settings.supabase_url}/auth/v1/admin/users/{owner}", headers=headers)
    user.raise_for_status()
    email = user.json().get("email", "")
    assert email.startswith("audio-upload-") and email.endswith("@example.test")
    runtime_url = settings.database_url.get_secret_value().replace(
        "postgresql+asyncpg://", "postgresql://"
    )
    with psycopg.connect(runtime_url, row_factory=psycopg.rows.dict_row) as db:
        db.execute("SELECT set_config('app.user_id',%s,true)", (str(owner),))
        rows = db.execute("SELECT * FROM app.audio_assets WHERE owner_id=%s", (owner,)).fetchall()
        if rows:
            deleted = httpx.request(
                "DELETE",
                f"{settings.supabase_url}/storage/v1/object/{BUCKET}",
                headers=headers,
                json={"prefixes": [object_key(row) for row in rows]},
            )
            deleted.raise_for_status()
        db.execute("DELETE FROM app.audio_transcriptions WHERE owner_id=%s", (owner,))
        db.execute("DELETE FROM app.audio_assets WHERE owner_id=%s", (owner,))


if __name__ == "__main__":
    main()
