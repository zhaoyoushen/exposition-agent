"""把本地 Supabase 里某个账号的邮箱标记为“已确认”，不用点确认邮件里的链接（M1 真机测试用）。

用法（仓库根目录，本地 Supabase 已启动）::

    uv run --project backend python scripts/confirm-local-user.py --email someone@example.test

为什么需要：本地确认邮件只能在开发电脑的 Mailpit 里打开，而且谁点了链接，谁的浏览器就以
这个同事的身份登录了。这个命令只改“邮箱已确认”这一个状态：

- 经本地 Auth 服务（GoTrue）的管理接口 ``PUT /auth/v1/admin/users/{id}``
  发送 ``{"email_confirm": true}``；不创建会话、不登录、不发邮件。
- 直接连本机 Supabase API（``supabase status`` 的 ``API_URL``，默认 http://127.0.0.1:54321），
  不经过局域网 HTTPS 网关（Caddy），网关的放行列表也不需要这个接口。
- 只允许本机回环地址 127.0.0.1 和 ::1（URL 里写作 ``[::1]``），否则拒绝运行，避免误改云端项目。
  ``localhost`` 也拒绝：它要经过名称解析（hosts 文件、DNS），不能保证一定指向本机；
  ``scripts/local_supabase.py`` 的 ``LOCAL_HOSTS`` 是迁移调用点的一部分，不在本命令范围内，没有改。
- service role 密钥和 ``scripts/local_supabase.py`` 一样从 ``supabase status`` 读取，只放在内存里，
  不打印、不写文件、不放进异常信息。

输出（只有一行，只含结果和邮箱）与退出码：
- ``confirmed: <email>``：本次标记为已确认，退出码 0；
- ``already confirmed: <email>``：之前已确认，没有修改，退出码 0；
- ``email not found: <email>``：没有这个邮箱的账号，退出码 1；
- 退出码 2：命令没能完成工作（邮箱参数不合格、目标不是本机、Supabase 未启动、
  管理接口出错或返回了看不懂的内容等）。stderr 只写一行 ``error: ...``（不含密钥、用户 ID、
  令牌、响应体），从不打印 Python 堆栈；这时不能对账号状态做任何假设。
  命令行参数写错（缺 ``--email``、多了不认识的参数）和按 Ctrl+C 中断也是这样的一行、退出码 2。
  以 ``-`` 开头的邮箱要写成 ``--email=-x@example.test``（argparse 的规则）。

邮箱参数在发出任何请求之前检查：不能为空、不能有控制字符（换行、回车、ESC 等）和看不见的
格式字符（零宽空格、BOM、从右到左覆盖符等，Unicode Cf 类）、首尾不能有空白、必须含 ``@``；
不做更多格式校验。不合格时报错信息里不回显邮箱，避免这些字符伪造或打乱输出行。
输出按 UTF-8 写出，编码不了的字符转成 ``\\uXXXX`` 形式，打印时不会因为控制台编码（例如 GBK）崩溃。
已知现象（QA EA-QA-13 N-1）：中文 Windows 的 PowerShell 把输出收进变量或管道时按控制台代码页
（GBK）解读，回显的非 ASCII 邮箱会显示成乱码；退出码不受影响，直接显示在控制台窗口里也正常。
真实账号的邮箱只可能是 ASCII（Auth 服务拒绝非 ASCII 邮箱），所以只影响打错的邮箱的回显。

查找账号：管理接口 ``GET /admin/users`` 是分页的，这里逐页读到最后一页（某页少于 per_page 条），
邮箱按忽略大小写比较，因此账号再多也不会漏掉。SSO 账号可能与密码账号同邮箱，所以只看非 SSO 账号；
仍有多个匹配时拒绝修改（退出码 2）。

.NET 类比：相当于一个调用 Identity 管理 API 的小控制台程序（类似 ``UserManager.ConfirmEmailAsync``
但不需要令牌）；区别是这里通过 HTTP 调用独立的 GoTrue 服务，而不是进程内的 UserManager。
"""

from __future__ import annotations

import argparse
import sys
import unicodedata
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, TextIO
from urllib.parse import urlparse

import httpx

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1"})
ALLOWED_SCHEMES = ("http", "https")
PER_PAGE = 200

EXIT_OK = 0
EXIT_NOT_FOUND = 1
EXIT_ERROR = 2


class ConfirmError(RuntimeError):
    """命令没能完成工作（退出码 2）。信息里不含密钥、用户 ID、令牌或响应体。"""


def is_control(char: str) -> bool:
    """控制字符（Unicode Cc，含换行、回车、ESC、制表符）以及行/段分隔符 U+2028、U+2029。"""
    return unicodedata.category(char) in ("Cc", "Zl", "Zp")


def is_invisible(char: str) -> bool:
    """控制字符，加上看不见的格式字符（Unicode Cf：零宽空格 U+200B、零宽连接符 U+200D、
    BOM U+FEFF、从右到左覆盖符 U+202E 等）。它们不占位置或会改变终端上的显示顺序，
    回显出来的邮箱看上去和实际查的不是同一个（QA EA-QA-13 N-3）。"""
    return is_control(char) or unicodedata.category(char) == "Cf"


def one_line(text: str) -> str:
    """把错误信息压成一行：换行变成 `` | ``，其余控制字符转义成 ``\\xNN`` 等可见形式。"""
    lines = [line.strip() for line in str(text).splitlines() if line.strip()]
    joined = " | ".join(lines)
    return "".join(
        char.encode("unicode_escape").decode("ascii") if is_control(char) else char
        for char in joined
    )


def validate_email(email: str) -> None:
    """发请求前检查邮箱参数；不合格抛 ConfirmError，信息里不回显邮箱（可能含控制字符）。

    只做四项检查：非空、无控制字符和看不见的格式字符、首尾无空白、含 ``@``。不做更多格式校验——
    查不到的邮箱交给 ``email not found``（退出码 1）。
    """
    if not email:
        raise ConfirmError("invalid --email: it is empty")
    if any(is_control(char) for char in email):
        raise ConfirmError("invalid --email: it contains control characters (not shown)")
    if any(is_invisible(char) for char in email):
        raise ConfirmError(
            "invalid --email: it contains invisible characters such as zero-width or "
            "right-to-left marks (not shown)"
        )
    if email != email.strip():
        raise ConfirmError("invalid --email: it has leading or trailing whitespace")
    if "@" not in email:
        raise ConfirmError("invalid --email: it has no '@'")


def require_loopback(url: str) -> None:
    """目标必须是 http(s)://127.0.0.1 或 http(s)://[::1]，否则抛 ConfirmError（不发请求）。

    按 urlparse 解析出的主机判断，所以 ``http://127.0.0.1.evil.test``、``http://user@evil.test``
    之类都会被拒绝。地址里有空白或控制字符时直接拒绝（httpx 构造请求时也会失败）。
    """
    if not url:
        raise ConfirmError("refusing to run: Supabase API URL is missing or empty")
    if any(is_control(char) or char.isspace() for char in url):
        raise ConfirmError("Supabase API URL contains whitespace or control characters")
    try:
        parsed = urlparse(url)
        host = parsed.hostname
    except ValueError as error:
        raise ConfirmError(f"cannot parse Supabase API URL: {error}") from None
    if "://" not in url or not parsed.scheme:
        # ``127.0.0.1:54321`` 会被 urlparse 当成 scheme “127.0.0.1”，``//127.0.0.1`` 的 scheme
        # 为空；两种都是“没写协议”，单独说明（QA EA-QA-13 N-4）。
        raise ConfirmError(
            "refusing to run: Supabase API URL has no scheme (expected http://127.0.0.1:<port>)"
        )
    if parsed.scheme not in ALLOWED_SCHEMES:
        raise ConfirmError(
            f"refusing to run: unsupported URL scheme {parsed.scheme!r} (only http or https)"
        )
    if host is not None and host.rstrip(".") == "localhost":
        raise ConfirmError(
            "refusing to run: Supabase API host 'localhost' is not accepted; use 127.0.0.1 or [::1]"
        )
    if host not in LOOPBACK_HOSTS:
        raise ConfirmError(f"refusing to run: Supabase API host {host!r} is not loopback")


def load_local_target(workdir: Path | None) -> tuple[str, str]:
    """读取本地 Supabase 状态，返回 ``(auth_url, service_key)``。

    复用 ``scripts/local_supabase.py`` 的 ``supabase_status``（同一个 CLI、同样只在内存中解析，
    且它会拒绝非本机数据库）。这里再检查 ``API_URL`` 是本机回环地址。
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
    api_url = status.get("API_URL")
    if not api_url or not isinstance(api_url, str):
        raise ConfirmError("local Supabase status has no usable API_URL")
    require_loopback(api_url)
    key = status.get("SERVICE_ROLE_KEY")
    if not key or not isinstance(key, str):
        raise ConfirmError("local Supabase status has no service role key")
    return api_url.rstrip("/") + "/auth/v1", key


def check(response: httpx.Response, action: str) -> None:
    """非 2xx 时抛 ConfirmError，只带操作名和状态码（不带响应体和请求头）。"""
    if not response.is_success:
        raise ConfirmError(f"auth admin API failed to {action}: HTTP {response.status_code}")


def read_object(response: httpx.Response, action: str) -> dict[str, Any]:
    """把响应体读成 JSON 对象；不是 JSON 或不是对象时抛 ConfirmError（不带响应体）。"""
    try:
        data = response.json()
    except ValueError:  # 含 JSONDecodeError、UnicodeDecodeError
        raise ConfirmError(f"auth admin API returned unreadable data to {action}") from None
    if not isinstance(data, dict):
        raise ConfirmError(f"auth admin API returned unexpected data to {action}")
    return data


def iter_users(client: httpx.Client) -> Iterator[dict[str, Any]]:
    """逐页读取全部账号（管理接口按 page/per_page 分页），某页不足 per_page 条时结束。

    每页必须是 ``{"users": [对象, ...]}``，否则抛 ConfirmError——宁可报错，也不能把
    “读不懂”当成“没找到”。
    """
    page = 1
    while True:
        response = client.get("/admin/users", params={"page": page, "per_page": PER_PAGE})
        check(response, "list users")
        users = read_object(response, "list users").get("users")
        if not isinstance(users, list) or not all(isinstance(user, dict) for user in users):
            raise ConfirmError("auth admin API returned unexpected data to list users")
        yield from users
        if len(users) < PER_PAGE:
            return
        page += 1


def find_user(client: httpx.Client, email: str) -> dict[str, Any] | None:
    """按邮箱（忽略大小写）找非 SSO 账号。

    找不到返回 None；多个匹配、匹配的账号没有 id 时抛 ConfirmError。
    """
    wanted = email.lower()
    matches = [
        user
        for user in iter_users(client)
        if isinstance(user.get("email"), str)
        and user["email"].lower() == wanted
        and not user.get("is_sso_user")
    ]
    if len(matches) > 1:
        raise ConfirmError("more than one account has this email; refusing to change any")
    if not matches:
        return None
    user_id = matches[0].get("id")
    if not isinstance(user_id, str) or not user_id or "/" in user_id:
        raise ConfirmError("auth admin API returned an account without a usable id")
    return matches[0]


def confirm_email(client: httpx.Client, email: str) -> str:
    """把邮箱标记为已确认，返回 ``confirmed``/``already confirmed``/``email not found``。

    副作用：只有 ``confirmed`` 这一种结果会写数据（GoTrue 设置 email_confirmed_at）；
    重复执行是幂等的。PUT 成功但响应体读不懂（或没写确认时间）时，再读一次这个账号，
    按真实状态报告——写入可能已经成功，不能直接报错让人以为没确认。
    """
    user = find_user(client, email)
    if user is None:
        return "email not found"
    if user.get("email_confirmed_at"):
        return "already confirmed"
    path = f"/admin/users/{user['id']}"
    response = client.put(path, json={"email_confirm": True})
    check(response, "confirm email")
    try:
        if read_object(response, "confirm email").get("email_confirmed_at"):
            return "confirmed"
    except ConfirmError:
        pass  # 写入结果不明，下面再读一次
    reread = client.get(path)
    check(reread, "re-read the account")
    if read_object(reread, "re-read the account").get("email_confirmed_at"):
        return "confirmed"
    raise ConfirmError("auth admin API did not mark the email as confirmed")


def use_utf8(*streams: TextIO) -> None:
    """把输出流改成 UTF-8、编码不了的字符转义（backslashreplace），打印时不会抛 UnicodeEncodeError。

    Windows 上 stdout 重定向到管道/文件时默认用系统代码页（如 GBK），emoji 等字符会让 print 崩溃。
    不支持 reconfigure 的流（例如测试里的 StringIO）原样保留。
    """
    for stream in streams:
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="backslashreplace")


def run(
    email: str,
    load_target: Callable[[], tuple[str, str]],
    out: TextIO,
    err: TextIO,
    transport: httpx.BaseTransport | None = None,
) -> int:
    """执行一次确认并写一行结果，返回退出码。``load_target``/``transport`` 供单元测试替换。

    所有失败都变成 stderr 上的一行 ``error: ...`` 和退出码 2，从不让异常堆栈漏出去：
    退出码 1 只表示“邮箱不存在”，调用方据此判断，不能和“出错”混在一起。
    """
    try:
        validate_email(email)
        auth_url, key = load_target()
        require_loopback(auth_url)
        headers = {"apikey": key, "Authorization": "Bearer " + key}
        # trust_env=False：不使用 HTTP(S)_PROXY 等环境变量，请求只发往本机。
        with httpx.Client(
            base_url=auth_url, headers=headers, transport=transport, trust_env=False, timeout=30
        ) as client:
            result = confirm_email(client, email)
    except ConfirmError as error:
        print(f"error: {one_line(str(error))}", file=err)
        return EXIT_ERROR
    except httpx.HTTPError as error:
        # httpx 异常信息含 URL 但不含请求头；仍只报类型，保持输出最少。
        print(f"error: cannot reach local auth service ({type(error).__name__})", file=err)
        return EXIT_ERROR
    except Exception as error:  # 兜底：例如 httpx.InvalidURL（不是 HTTPError 的子类）
        print(f"error: unexpected failure ({type(error).__name__})", file=err)
        return EXIT_ERROR
    print(f"{result}: {email}", file=out)
    return EXIT_NOT_FOUND if result == "email not found" else EXIT_OK


class OneLineParser(argparse.ArgumentParser):
    """命令行参数出错时只在 stderr 写一行 ``error: ...``、退出码 2，和其他失败的格式一致。

    argparse 默认写两行（一行 usage、一行 ``<程序名>: error: ...``，QA EA-QA-13 N-2）。
    错误信息可能带着用户敲的参数，所以同样经过 ``one_line`` 转义控制字符。
    """

    def error(self, message: str) -> None:  # type: ignore[override]  基类标注为 NoReturn
        print(f"error: {one_line(message)} (see --help)", file=sys.stderr)
        raise SystemExit(EXIT_ERROR)


def main(argv: list[str] | None = None) -> int:
    use_utf8(sys.stdout, sys.stderr)
    try:
        return run_command(argv)
    except KeyboardInterrupt:
        # Ctrl+C：不打印堆栈。请求可能已经发出，所以和其他错误一样是退出码 2——不能假设账号状态。
        print("error: interrupted; the account may or may not have been changed", file=sys.stderr)
        return EXIT_ERROR


def run_command(argv: list[str] | None) -> int:
    """解析参数并执行；``main`` 只在外面包一层 Ctrl+C 处理。"""
    parser = OneLineParser(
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
