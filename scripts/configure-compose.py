"""从现有本机配置生成 Compose 连接参数，不修改源配置或数据库。

浏览器仍访问宿主机 Supabase，API 容器通过 host.docker.internal 访问。
只接受本机服务，避免误将云端配置转换为本机；错误不输出连接密码。
生成文件位于被 Git 忽略的 .tools，不能分享其内容。
"""

from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

from dotenv import dotenv_values, set_key
from sqlalchemy.engine import make_url

ROOT = Path(__file__).resolve().parents[1]


def container_ollama_url(value: str) -> str:
    """只转换宿主机回环地址；远程受信 Ollama 地址保持原值。"""
    parsed = urlsplit(value)
    if parsed.hostname in {"127.0.0.1", "localhost", "::1"}:
        return urlunsplit(
            parsed._replace(netloc=f"host.docker.internal:{parsed.port or 11434}")
        )
    return value


def main() -> None:
    """验证本机地址并写入派生配置；缺配置时失败，不启动容器。"""
    backend = dotenv_values(ROOT / "backend/.env")
    frontend = dotenv_values(ROOT / "apps/web/.env.local")
    database = make_url(backend.get("DATABASE_URL") or "")
    auth = urlsplit(backend.get("SUPABASE_URL") or "")
    public = frontend.get("NEXT_PUBLIC_SUPABASE_URL") or ""
    if any(
        host not in {"127.0.0.1", "localhost"}
        for host in (database.host, auth.hostname, urlsplit(public).hostname)
    ):
        raise RuntimeError("Local Compose requires local database and Supabase config")
    key = frontend.get("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY") or ""
    if not key:
        raise RuntimeError("Missing public Supabase key; run start-infra.ps1 first")
    values = {
        "COMPOSE_OLLAMA_BASE_URL": container_ollama_url(
            backend.get("OLLAMA_BASE_URL") or "http://127.0.0.1:11434"
        ),
        "COMPOSE_DATABASE_URL": database.set(
            host="host.docker.internal"
        ).render_as_string(hide_password=False),
        "COMPOSE_SUPABASE_URL": urlunsplit(
            auth._replace(netloc=f"host.docker.internal:{auth.port or 80}")
        ),
        "NEXT_PUBLIC_SUPABASE_URL": public,
        "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY": key,
    }
    target = ROOT / ".tools/compose.env"
    target.parent.mkdir(exist_ok=True)
    for name, value in values.items():
        set_key(target, name, value, quote_mode="always")
    print("Local Compose configuration prepared (credentials not displayed).")


if __name__ == "__main__":
    main()
