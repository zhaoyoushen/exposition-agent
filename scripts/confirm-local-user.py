"""把本地 Supabase 里某个账号的邮箱标记为“已确认”，不用点确认邮件里的链接（M1 真机测试用）。

用法（仓库根目录，本地 Supabase 已启动）::

    uv run --project backend python scripts/confirm-local-user.py --email someone@example.test

为什么需要：本地确认邮件只能在开发电脑的 Mailpit 里打开，而且谁点了链接，谁的浏览器就以
这个同事的身份登录了。这个命令只改“邮箱已确认”这一个状态：

- 经本地 Auth 服务（GoTrue）的管理接口 ``PUT /auth/v1/admin/users/{id}``
  发送 ``{"email_confirm": true}``；不创建会话、不登录、不发邮件。
- 直接连本机 Supabase API（``supabase status`` 的 ``API_URL``，默认 http://127.0.0.1:54321），
  不经过局域网 HTTPS 网关（Caddy），网关的放行列表也不需要这个接口。
- 只允许本机地址（127.0.0.1、::1、localhost），否则拒绝运行，避免误改云端项目。
- service role 密钥和 ``scripts/local_supabase.py`` 一样从 ``supabase status`` 读取，只放在内存里，
  不打印、不写文件、不放进异常信息。

输出（只有一行，只含结果和邮箱）与退出码：
- ``confirmed: <email>``：本次标记为已确认，退出码 0；
- ``already confirmed: <email>``：之前已确认，没有修改，退出码 0；
- ``email not found: <email>``：没有这个邮箱的账号，退出码 1；
- 目标不是本机、Supabase 未启动、管理接口出错等：错误信息写到 stderr
  （不含密钥、用户 ID、令牌），退出码 2。

查找账号：管理接口 ``GET /admin/users`` 是分页的，这里逐页读到最后一页（某页少于 per_page 条），
邮箱按忽略大小写比较，因此账号再多也不会漏掉。SSO 账号可能与密码账号同邮箱，所以只看非 SSO 账号；
仍有多个匹配时拒绝修改（退出码 2）。

.NET 类比：相当于一个调用 Identity 管理 API 的小控制台程序（类似 ``UserManager.ConfirmEmailAsync``
但不需要令牌）；区别是这里通过 HTTP 调用独立的 GoTrue 服务，而不是进程内的 UserManager。
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import TextIO
from urllib.parse import urlparse

import httpx

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})
PER_PAGE = 200

EXIT_OK = 0
EXIT_NOT_FOUND = 1
EXIT_ERROR = 2


class ConfirmError(RuntimeError):
    """可预期的失败（非本机目标、状态读取失败、接口出错）。信息里不含密钥、用户 ID 或令牌。"""


def require_loopback(url: str) -> None:
    """目标必须是本机 http(s) 地址，否则抛 ConfirmError（在发出任何请求之前）。

    只认 127.0.0.1、::1、localhost 三个主机名，按 urlparse 解析出的主机判断，
    所以 ``http://127.0.0.1.evil.test``、``http://user@evil.test`` 之类都会被拒绝。
    """
    try:
        parsed = urlparse(url)
        host = parsed.hostname
    except ValueError as error:
        raise ConfirmError(f"cannot parse Supabase API URL: {error}") from None
    if parsed.scheme not in ("http", "https") or host not in LOOPBACK_HOSTS:
        raise ConfirmError(f"refusing to run: Supabase API host {host!r} is not loopback")


def load_local_target(workdir: Path | None) -> tuple[str, str]:
    """读取本地 Supabase 状态，返回 ``(auth_url, service_key)``。

    复用 ``scripts/local_supabase.py`` 的 ``supabase_status``（同一个 CLI、同样只在内存中解析，
    且它会拒绝非本机数据库）。这里再检查 ``API_URL`` 是本机地址。
    失败时抛 ConfirmError；只带 CLI 的 stderr 或异常类型名，不带 stdout（stdout 含密钥）。
    """
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from local_supabase import supabase_status

    try:
        status = supabase_status(workdir)
    except RuntimeError as error:
        raise ConfirmError(f"cannot read local Supabase status: {error}") from None
    except Exception as error:  # 解析错误等：只报类型，避免把含密钥的输出带出来
        raise ConfirmError(f"cannot read local Supabase status ({type(error).__name__})") from None
    api_url = status.get("API_URL", "")
    require_loopback(api_url)
    key = status.get("SERVICE_ROLE_KEY")
    if not key:
        raise ConfirmError("local Supabase status has no service role key")
    return api_url.rstrip("/") + "/auth/v1", key


def iter_users(client: httpx.Client) -> Iterator[dict]:
    """逐页读取全部账号（管理接口按 page/per_page 分页），某页不足 per_page 条时结束。"""
    page = 1
    while True:
        response = client.get("/admin/users", params={"page": page, "per_page": PER_PAGE})
        check(response, "list users")
        users = response.json().get("users") or []
        yield from users
        if len(users) < PER_PAGE:
            return
        page += 1


def find_user(client: httpx.Client, email: str) -> dict | None:
    """按邮箱（忽略大小写、去掉首尾空白）找非 SSO 账号。

    找不到返回 None；多个匹配抛 ConfirmError。
    """
    wanted = email.strip().lower()
    matches = [
        user
        for user in iter_users(client)
        if (user.get("email") or "").lower() == wanted and not user.get("is_sso_user")
    ]
    if len(matches) > 1:
        raise ConfirmError("more than one account has this email; refusing to change any")
    return matches[0] if matches else None


def check(response: httpx.Response, action: str) -> None:
    """非 2xx 时抛 ConfirmError，只带操作名和状态码（不带响应体和请求头）。"""
    if not response.is_success:
        raise ConfirmError(f"auth admin API failed to {action}: HTTP {response.status_code}")


def confirm_email(client: httpx.Client, email: str) -> str:
    """把邮箱标记为已确认，返回 ``confirmed``/``already confirmed``/``email not found``。

    副作用：只有 ``confirmed`` 这一种结果会写数据（GoTrue 设置 email_confirmed_at）；
    重复执行是幂等的。
    """
    user = find_user(client, email)
    if user is None:
        return "email not found"
    if user.get("email_confirmed_at"):
        return "already confirmed"
    response = client.put(f"/admin/users/{user['id']}", json={"email_confirm": True})
    check(response, "confirm email")
    if not response.json().get("email_confirmed_at"):
        raise ConfirmError("auth admin API did not mark the email as confirmed")
    return "confirmed"


def run(
    email: str,
    load_target: Callable[[], tuple[str, str]],
    out: TextIO,
    err: TextIO,
    transport: httpx.BaseTransport | None = None,
) -> int:
    """执行一次确认并写一行结果，返回退出码。``load_target``/``transport`` 供单元测试替换。"""
    try:
        auth_url, key = load_target()
        require_loopback(auth_url)
        headers = {"apikey": key, "Authorization": "Bearer " + key}
        # trust_env=False：不使用 HTTP(S)_PROXY 等环境变量，请求只发往本机。
        with httpx.Client(
            base_url=auth_url, headers=headers, transport=transport, trust_env=False, timeout=30
        ) as client:
            result = confirm_email(client, email)
    except ConfirmError as error:
        print(f"error: {error}", file=err)
        return EXIT_ERROR
    except httpx.HTTPError as error:
        # httpx 异常信息含 URL 但不含请求头；仍只报类型，保持输出最少。
        print(f"error: cannot reach local auth service ({type(error).__name__})", file=err)
        return EXIT_ERROR
    print(f"{result}: {email}", file=out)
    return EXIT_NOT_FOUND if result == "email not found" else EXIT_OK


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Mark a local Supabase account's email as confirmed (no email, no session)."
    )
    parser.add_argument("--email", required=True, help="account email (case-insensitive)")
    parser.add_argument(
        "--workdir",
        type=Path,
        default=None,
        help="Supabase CLI workdir (default: the repository's dev stack)",
    )
    args = parser.parse_args(argv)
    return run(args.email, lambda: load_local_target(args.workdir), sys.stdout, sys.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
