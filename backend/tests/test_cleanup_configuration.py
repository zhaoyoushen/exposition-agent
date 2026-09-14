"""生产维护连接的驱动转换，避免把 psycopg 的 TLS 参数传给 asyncpg。"""

import importlib.util
from pathlib import Path


def test_cleanup_url_preserves_credentials_and_converts_tls():
    spec = importlib.util.spec_from_file_location(
        "cleanup_cli", Path(__file__).parents[1] / "scripts/cleanup_audio.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    url = module.cleanup_database_url(
        "postgresql+psycopg://admin:a%40b%2Fc@db.example.test:5432/postgres?sslmode=require"
    )
    assert url.drivername == "postgresql+asyncpg"
    assert url.password == "a@b/c"
    assert url.query == {"ssl": "require"}
    assert url.host == "db.example.test"
    assert module.cleanup_database_url("postgresql+psycopg://u:p@localhost/db").query == {}
