"""本机工具连接本地 Supabase 的唯一入口：只连本机的数据库连接、HTTP 客户端、alembic 子进程环境，
以及关闭遥测的 Supabase CLI 调用（EA-SEC-05）。

谁用：
- 测试工具：``team_support``（``delete_test_users``、``LocalAuth``、``as_user``、``as_admin``）、
  ``cleanup_test_users.py``（浏览器 e2e 的清理入口）、需要直连本地栈的集成测试、
  ``test_team_structure.alembic_upgrade``；
- 本机脚本：``local_supabase.py``（``ensure_runtime_role``、``apply_migrations``、
  ``supabase_status``）、
  ``reset-app-schema.py``、``configure-local.py``、``test-integration.py``。
这些代码会删除团队、账号或整个 app schema，带着迁移角色密码或 service role key，
所以必须保证只到达本机。
它在 ``scripts/`` 下（测试经 pytest 的 pythonpath 导入），不进生产镜像
（backend/.dockerignore 只放行 src、alembic）。

为什么只检查连接串/URL 不够：决定连到哪里的是 libpq 和 httpx，它们还会读环境变量——
- libpq 对连接串里**没给**的参数读 ``PGHOST``/``PGHOSTADDR``/``PGPORT``；连接串写了
  ``host=127.0.0.1`` 但没写 hostaddr 时，``PGHOSTADDR=10.0.0.5`` 会让 libpq 直接连 10.0.0.5。
  ``PGSERVICE``/``PGSERVICEFILE`` 指向的服务文件也能补参数。
- httpx 默认 ``trust_env=True``：``HTTP_PROXY``/``ALL_PROXY`` 等会把发往 ``http://127.0.0.1``
  的请求交给代理，代理眼里的 127.0.0.1 是它自己那台机器（Windows 上还会读系统代理设置）。

规则（架构师决定，2026-12-23）。防的是遗留的环境变量和配置（为别的数据库准备的 shell、公司代理），
不防有人故意改这个工具、PATH 或 SUPABASE_CLI：

数据库（``connect_local``）：
1. 连接串用 ``conninfo_to_dict`` 解析；拒绝 ``service``、``hostaddr``、没写 host、多个 host、
   Unix 套接字路径、``localhost``（要经过名称解析）和其他非回环地址；必须写明端口。
2. host、端口必须与 ``supabase status`` 的 ``DB_URL`` 一致（与 Auth 地址核对 ``API_URL`` 一样）。
3. 环境里有 ``PGSERVICE``/``PGSERVICEFILE`` 时拒绝。
4. 只把 host、hostaddr（与 host 相同的回环地址）、port、dbname、user、password 显式传给 libpq，
   连接串里的其他参数一律不用。libpq 只对没给的参数读环境变量，所以 PGHOST/PGHOSTADDR/PGPORT
   不起作用——不拒绝，只在 stderr 提示一行（每个进程一次）。
5. 连上之后、执行第一条语句之前，核对驱动报告的对端（``conn.info.hostaddr``/``port``）
   是回环地址和预期端口，否则关闭连接并拒绝。

``connect_pinned`` 做 1、3、4、5，不做 2：给 ``ensure_runtime_role`` 这类连接串本身就来自
``supabase status``（可能是 ``--workdir`` 指定的测试栈）的调用方用。

alembic 子进程（``alembic_child_env``）：迁移在子进程里由 ``backend/alembic/env.py`` 按
``MIGRATION_DATABASE_URL`` 建引擎，子进程的 libpq 照样读 PG* 环境变量。所以：
1. 迁移连接串必须是单个字面回环地址（规则同上第 1 条），不接受 localhost，子进程不做名称解析；
2. 子进程环境去掉**所有**名字以 ``PG`` 开头的变量（按前缀，不是列一张表：PGOPTIONS、PGSSLMODE
   等也一并去掉），并显式写入检查过的 ``MIGRATION_DATABASE_URL``（环境变量优先于 backend/.env）。

Supabase CLI（``supabase_status``、``supabase_cli_env``）：子进程不带代理变量，并设
``SUPABASE_TELEMETRY_DISABLED=1``、``DO_NOT_TRACK=1``（CLI 2.117 每次运行都向 PostHog 发遥测）。

HTTP（``local_http_client``）：
1. 地址必须是 ``http(s)://127.0.0.1`` 或 ``http(s)://[::1]``；拒绝 localhost、URL 里的用户信息
   （``user@``）、其他主机，规则与 ``scripts/confirm-local-user.py`` 相同。发请求之前检查。
2. scheme、主机、端口必须与 ``supabase status`` 的 ``API_URL`` 一致。
3. ``trust_env=False``（不读代理环境变量、系统代理和 .netrc）、``follow_redirects=False``；
   收到 3xx 视为错误；每个响应再核对一次最终地址是回环地址。

失败语义：所有拒绝都抛 ``CleanupRefused``，抛出时什么都还没做（数据库检查失败时连接已关闭）。

.NET 类比：相当于给 ``NpgsqlConnection``/``HttpClient`` 套一个只接受本机地址的工厂；
区别是 libpq/httpx 会悄悄读环境变量，而 .NET 的这两个类型基本不会（HttpClient 的默认代理除外），
所以这里要显式关掉它们。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from functools import cache
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import urlparse, urlsplit

import httpx
import psycopg
from dotenv import dotenv_values
from psycopg.conninfo import conninfo_to_dict

ROOT = Path(__file__).resolve().parents[1]
LOOPBACK_HOSTS = ("127.0.0.1", "::1")
PG_IGNORED_ENV = ("PGHOST", "PGHOSTADDR", "PGPORT")
PG_REFUSED_ENV = ("PGSERVICE", "PGSERVICEFILE")
DEFAULT_PORTS = {"http": 80, "https": 443}
PROXY_ENV = ("http_proxy", "https_proxy", "all_proxy")
# connect_local 只接受这些 psycopg 选项（不是 libpq 连接参数）：除了固定的 host、hostaddr、port、
# dbname、user、password，没有别的东西能到达 libpq。
CONNECT_OPTIONS = frozenset({"row_factory", "autocommit", "prepare_threshold", "cursor_factory"})

MIGRATION_URL_ENV = "MIGRATION_DATABASE_URL"

# 已经提示过的被忽略变量组合：同一个进程里只提示一次（集成测试会开很多连接）。
_warned_env: set[tuple[str, ...]] = set()


class CleanupRefused(RuntimeError):
    """安全检查拒绝：目标不是本机，或要删的团队里有不是本次测试创建的成员。什么都没删。"""


# ---------------------------------------------------------------- 本机栈状态


def supabase_cli() -> str:
    """返回 Supabase CLI 可执行文件路径；优先使用 SUPABASE_CLI，其次仓库 node_modules。"""
    override = os.getenv("SUPABASE_CLI")
    if override:
        return override
    name = "supabase.cmd" if os.name == "nt" else "supabase"
    local = ROOT / "node_modules/.bin" / name
    if local.exists():
        return str(local)
    raise RuntimeError("Supabase CLI not found; run `npm ci` in the repository root first")


def supabase_cli_env() -> dict[str, str]:
    """Supabase CLI 子进程的环境：去掉代理变量，关闭遥测。

    CLI 2.117 每次运行都向 PostHog（eu.i.posthog.com）发遥测，设置了代理时会经代理发出
    （EA-SEC-05 实测：只设这两个变量、代理变量保留时，代理收到 0 个连接）。
    ``status``/``start``/``stop`` 只操作本机 Docker，不需要外网。
    """
    env = {key: value for key, value in os.environ.items() if key.lower() not in PROXY_ENV}
    env.update(SUPABASE_TELEMETRY_DISABLED="1", DO_NOT_TRACK="1")
    return env


# 真机测试专用的那一套（EA-DEVICE-01，scripts/device_stack.py）：配置目录和数据库端口。
DEVICE_WORKDIR = ROOT / ".tools/supabase-device"
DEVICE_DB_PORT = 57222


def is_device_directory() -> bool:
    """这个目录是不是已经给真机测试用了：有它的配置目录，或 ``backend/.env`` 指向它的数据库端口。"""
    if DEVICE_WORKDIR.exists():
        return True
    env_path = ROOT / "backend/.env"
    values = dotenv_values(env_path) if env_path.is_file() else {}
    for name in ("DATABASE_URL", MIGRATION_URL_ENV):
        try:
            if urlsplit(values.get(name) or "").port == DEVICE_DB_PORT:
                return True
        except ValueError:
            continue
    return False


def refuse_default_stack_in_device_directory() -> None:
    """真机测试的目录不能再用默认的开发栈（54321/54322），否则抛 CleanupRefused。

    漏写 ``-DeviceTest`` 时，默认项目名是日常开发的那一套：``configure-local.py`` 会把那个库的
    ``app_runtime`` 密码改成这个目录的密码并执行迁移，原来目录里的应用就连不上库了（QA EA-QA-94）。
    """
    if is_device_directory():
        raise CleanupRefused(
            "This directory is set up for the device test. Start it with "
            "scripts/start-lan-https.ps1 -DeviceTest. For other local commands set "
            "SUPABASE_WORKDIR to .tools/supabase-device first. Use another directory for normal "
            "development. Nothing was changed."
        )


def supabase_status(workdir: Path | str | None = None) -> dict[str, str]:
    """读取 CLI 状态 JSON（含本地密钥，只在内存中解析，绝不回显）。

    workdir 为 None 时用仓库根目录的开发栈（或环境变量 SUPABASE_WORKDIR 指定的）。两个都没有、
    而这个目录已经给真机测试用了，就在运行 CLI 之前拒绝（refuse_default_stack_in_device_directory）。

    ``DB_URL`` 必须是单个字面回环地址并写明端口（``require_local_dsn``），否则抛 CleanupRefused。
    CLI 失败时抛 RuntimeError，只带 stderr（stdout 可能含密钥）。

    Data API 关闭时（EA-SEC-03）CLI 2.117.0 连 ``API_URL`` 也不输出，但网关仍在同一地址提供
    ``/auth/v1``；这里从同一网关的 ``STORAGE_S3_URL`` 取出地址补上，调用方不用区分两种情况。
    """
    if workdir is None and not os.environ.get("SUPABASE_WORKDIR"):
        refuse_default_stack_in_device_directory()
    command = [supabase_cli(), "status", "-o", "json"]
    if workdir is not None:
        command += ["--workdir", str(workdir)]
    result = subprocess.run(
        command, cwd=ROOT, env=supabase_cli_env(), capture_output=True, text=True, check=False
    )
    if result.returncode != 0:
        raise RuntimeError("supabase status failed: " + result.stderr.strip()[-500:])
    # 新版 CLI 可能在 JSON 前输出提示行，因此从第一个 "{" 开始解析。
    status = json.loads(result.stdout[result.stdout.index("{") :])
    require_local_dsn(status["DB_URL"])
    if "API_URL" not in status:
        gateway = urlparse(status.get("STORAGE_S3_URL", ""))
        if not gateway.netloc:
            raise RuntimeError("supabase status has neither API_URL nor STORAGE_S3_URL")
        status["API_URL"] = f"{gateway.scheme}://{gateway.netloc}"
    return status


def local_supabase_status() -> dict[str, str]:
    """测试用的本机栈状态：TEST_SUPABASE_WORKDIR 指向 scripts/test-integration.py 生成的独立测试栈，
    未设置时沿用仓库根目录的开发栈。"""
    return supabase_status(os.getenv("TEST_SUPABASE_WORKDIR") or None)


@cache
def stack_status() -> dict[str, str]:
    """``local_supabase_status`` 的进程内缓存。

    集成测试每开一个连接都要核对本机栈地址，不能每次都起一个 CLI 子进程。
    """
    return local_supabase_status()


# ---------------------------------------------------------------- 数据库


def require_local_dsn(dsn: str) -> dict[str, str | int]:
    """只看连接串本身（不连接、不读 supabase status）：必须明确且只指向一个本机回环地址。

    返回 libpq 要用的显式参数：host、port，以及连接串里有的 dbname、user、password。
    为什么按 ``conninfo_to_dict`` 的结果判断：``postgresql://u@127.0.0.1/db?host=db.example.com``
    的 URL 主机是 127.0.0.1，但 libpq 用的是查询参数里的 host（QA EA-QA-10）。
    """
    try:
        params = conninfo_to_dict(dsn)
    except psycopg.ProgrammingError as error:
        raise CleanupRefused(f"数据库连接串无法解析，拒绝清理：{error}") from error
    if params.get("service"):
        raise CleanupRefused("数据库连接串使用了 service，无法确认是本机，拒绝清理。")
    if params.get("hostaddr"):
        raise CleanupRefused("数据库连接串带 hostaddr，拒绝清理（只接受单个本机 host）。")
    host = params.get("host")
    if not host:
        raise CleanupRefused("数据库连接串没有写明 host，无法确认是本机，拒绝清理。")
    if "," in host:
        raise CleanupRefused("数据库连接串有多个 host，拒绝清理（只接受单个本机 host）。")
    if host not in LOOPBACK_HOSTS:
        raise CleanupRefused(f"数据库不是本机回环地址（{host!r}），拒绝清理。")
    port = params.get("port")
    if not port or "," in str(port) or not str(port).isdigit():
        raise CleanupRefused(f"数据库连接串没有写明单个端口（{port!r}），拒绝清理。")
    explicit = {key: params[key] for key in ("dbname", "user", "password") if params.get(key)}
    return {"host": host, "port": int(port), **explicit}


def stack_db_endpoint() -> tuple[str, int]:
    """正在运行的本机栈的数据库地址（``supabase status`` 的 DB_URL），本身也必须是本机。"""
    target = require_local_dsn(stack_status()["DB_URL"])
    return str(target["host"]), int(target["port"])


def refuse_pg_service_env() -> None:
    """PGSERVICE/PGSERVICEFILE 会让 libpq 从服务文件补参数（看不到），设置了就拒绝。"""
    for name in PG_REFUSED_ENV:
        if os.environ.get(name):
            raise CleanupRefused(f"环境变量 {name} 已设置，无法确认数据库是本机，拒绝运行。")


def warn_ignored_pg_env() -> None:
    """PGHOST/PGHOSTADDR/PGPORT 不起作用（参数都显式给了），提示一行，免得使用者以为生效了。"""
    names = tuple(name for name in PG_IGNORED_ENV if os.environ.get(name))
    if names and names not in _warned_env:
        _warned_env.add(names)
        print(
            f"已忽略环境变量 {', '.join(names)}：测试工具只连 supabase status 报告的本机数据库。",
            file=sys.stderr,
        )


def verify_peer(conn: psycopg.Connection, port: int) -> None:
    """连上之后、第一条语句之前：驱动报告的对端必须是回环地址和预期端口，否则关闭连接并拒绝。"""
    try:
        addr, actual_port = conn.info.hostaddr, conn.info.port
        loopback = ip_address(addr).is_loopback
    except (ValueError, TypeError, AttributeError, psycopg.Error):
        addr, actual_port, loopback = None, None, False
    if not loopback or actual_port != port:
        conn.close()
        raise CleanupRefused(
            f"数据库连接的对端不是本机预期地址（{addr!r}:{actual_port!r}），已关闭连接，拒绝运行。"
        )


def _check_options(kwargs: dict) -> None:
    unknown = sorted(set(kwargs) - CONNECT_OPTIONS)
    if unknown:
        raise TypeError(f"connect_local 不接受这些参数：{', '.join(unknown)}")


def _open(target: dict[str, str | int], kwargs: dict) -> psycopg.Connection:
    warn_ignored_pg_env()
    # hostaddr 与 host 相同：两者都显式给出，libpq 不再读 PGHOST/PGHOSTADDR，也不做名称解析。
    conn = psycopg.connect(**target, hostaddr=target["host"], **kwargs)
    verify_peer(conn, int(target["port"]))
    return conn


def connect_pinned(dsn: str, **kwargs) -> psycopg.Connection:
    """与 ``connect_local`` 相同，只是不核对 ``supabase status`` 的 DB_URL。

    给连接串本身就取自 ``supabase status`` 的调用方用（例如 ``ensure_runtime_role``：
    测试栈由 ``--workdir`` 指定，进程里的 TEST_SUPABASE_WORKDIR 不一定指向它）。
    """
    _check_options(kwargs)
    refuse_pg_service_env()
    return _open(require_local_dsn(dsn), kwargs)


def connect_local(dsn: str, **kwargs) -> psycopg.Connection:
    """打开一个只到本机栈的 psycopg 连接（规则见模块说明）。

    ``kwargs`` 只能是 ``CONNECT_OPTIONS`` 里的 psycopg 选项（row_factory、autocommit、
    prepare_threshold、cursor_factory），其他关键字抛 TypeError，不会传给 libpq。

    返回的连接与 ``psycopg.connect`` 相同，可以用 ``with``，也可以手动 close。
    """
    _check_options(kwargs)
    refuse_pg_service_env()
    target = require_local_dsn(dsn)
    if (target["host"], target["port"]) != stack_db_endpoint():
        raise CleanupRefused(
            "数据库连接串与正在运行的本地 Supabase（supabase status 的 DB_URL）不一致，拒绝运行。"
        )
    return _open(target, kwargs)


# ---------------------------------------------------------------- alembic 子进程


def without_pg_env(env: dict[str, str]) -> dict[str, str]:
    """去掉所有名字以 PG 开头的变量（不分大小写）：libpq 会读的 PGHOST、PGHOSTADDR、PGPORT、
    PGSERVICE、PGOPTIONS 等全部不传给子进程。按前缀而不是列表，新出现的 PG* 变量也一样去掉。"""
    return {key: value for key, value in env.items() if not key.upper().startswith("PG")}


def alembic_child_env(migration_url: str, extra: dict[str, str] | None = None) -> dict[str, str]:
    """``python -m alembic`` 子进程的环境：当前环境 + ``extra``，去掉 PG*，写入检查过的迁移连接串。

    ``migration_url`` 是 alembic 要用的连接串（``postgresql+psycopg://`` 或 ``postgresql://``），
    必须是单个字面回环地址并写明端口，否则抛 CleanupRefused（子进程不启动）。它作为
    ``MIGRATION_DATABASE_URL`` 写进子进程环境——pydantic 设置里环境变量优先于 backend/.env，
    所以子进程用的正是这里检查过的连接串；同名的其他大小写形式先删掉，避免歧义。
    """
    require_local_dsn(migration_url.replace("postgresql+psycopg://", "postgresql://", 1))
    env = without_pg_env({**os.environ, **(extra or {})})
    env = {key: value for key, value in env.items() if key.upper() != MIGRATION_URL_ENV}
    env[MIGRATION_URL_ENV] = migration_url
    return env


# ---------------------------------------------------------------- HTTP


def _origin(url: str) -> tuple[str, str, int]:
    parsed = urlparse(url)
    port = parsed.port or DEFAULT_PORTS.get(parsed.scheme)
    return parsed.scheme, parsed.hostname or "", port or 0


def require_local_url(url: str) -> None:
    """只看地址本身：必须是 ``http(s)://127.0.0.1`` 或 ``http(s)://[::1]``，否则抛 CleanupRefused。

    按 urlparse 解析出的主机判断，所以 ``http://127.0.0.1.evil.test``、``http://user@evil.test``
    之类都会被拒绝；地址里带用户信息（``user@``）也拒绝，即使主机是本机。
    """
    if any(char.isspace() or not char.isprintable() for char in url):
        raise CleanupRefused("Auth 地址含空白或控制字符，拒绝运行。")
    try:
        parsed = urlparse(url)
        host, _ = parsed.hostname, parsed.port
    except ValueError as error:
        raise CleanupRefused(f"Auth 地址无法解析，拒绝运行：{error}") from None
    if parsed.scheme not in DEFAULT_PORTS:
        raise CleanupRefused(f"Auth 地址的 scheme {parsed.scheme!r} 不是 http/https，拒绝运行。")
    if "@" in parsed.netloc:
        raise CleanupRefused("Auth 地址带用户信息（user@），拒绝运行。")
    if host not in LOOPBACK_HOSTS:
        raise CleanupRefused(
            f"Auth 不是本机回环地址（{host!r}；只接受 127.0.0.1 或 [::1]），拒绝运行。"
        )


def _check_response(response: httpx.Response) -> None:
    """响应钩子：3xx 一律视为错误（不跟随，也不当成功）；最终地址再核对一次是回环地址。"""
    if response.is_redirect or 300 <= response.status_code < 400:
        response.close()
        raise CleanupRefused(f"本机 Auth 返回了重定向（HTTP {response.status_code}），拒绝继续。")
    if response.request.url.host not in LOOPBACK_HOSTS:
        response.close()
        raise CleanupRefused("响应来自非本机地址，拒绝继续。")


def local_http_client(base_url: str, headers: dict[str, str] | None = None) -> httpx.Client:
    """返回只发往本机栈的 httpx 客户端（规则见模块说明）；``base_url`` 例如 ``…:54321/auth/v1``。

    地址的 scheme/主机/端口必须与 ``supabase status`` 的 ``API_URL`` 相同。调用方负责关闭
    （``with local_http_client(...) as client``）。
    """
    require_local_url(base_url)
    api_url = stack_status()["API_URL"]
    require_local_url(api_url)
    if _origin(base_url) != _origin(api_url):
        raise CleanupRefused(
            "Auth 地址与正在运行的本地 Supabase（supabase status 的 API_URL）不一致，拒绝运行。"
        )
    return httpx.Client(
        base_url=base_url.rstrip("/"),
        headers=headers,
        trust_env=False,
        follow_redirects=False,
        timeout=30,
        event_hooks={"response": [_check_response]},
    )
