"""``scripts/confirm-local-user.py`` 的测试。

- 单元测试（不需要数据库）：本机地址检查、分页查找、忽略大小写、三种结果的输出与退出码、
  错误信息不含密钥。用 ``httpx.MockTransport`` 代替真实 Auth 服务
  （.NET 类比：给 HttpClient 注入一个假的 HttpMessageHandler）。
- 集成测试（``TEST_LOCAL_SUPABASE=1``，由 ``npm run test:integration`` 开启）：在真实本地
  Supabase 上注册一个未确认账号，确认前密码登录失败，运行命令后登录成功；再次运行提示已确认；
  不存在的邮箱返回非零退出码；命令不登录、不发邮件，输出里没有密钥。
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from local_stack import local_http_client

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/confirm-local-user.py"
_spec = importlib.util.spec_from_file_location("confirm_local_user", SCRIPT)
confirm = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(confirm)

FAKE_KEY = "fake-service-role-key-do-not-print"
AUTH_URL = "http://127.0.0.1:54321/auth/v1"


# ---------- 单元测试 ----------


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:54321",
        "http://127.0.0.1:54321/auth/v1",
        "http://[::1]:54321",
        "https://127.0.0.1:8443",
    ],
)
def test_loopback_urls_are_allowed(url):
    confirm.require_loopback(url)


@pytest.mark.parametrize(
    "url",
    [
        "http://192.168.1.20:8443",
        "https://abcd.supabase.co",
        "http://127.0.0.1.evil.test:54321",
        "http://localhost@evil.test:54321",
        "http://10.0.0.1:54321",
        "http://127.0.0.2:54321",
    ],
)
def test_non_loopback_urls_are_refused(url):
    with pytest.raises(confirm.ConfirmError, match="is not loopback"):
        confirm.require_loopback(url)


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:54321",
        "https://LOCALHOST:8443/auth/v1",
        "http://localhost.:54321",  # 带结尾点的写法是同一个名字（QA EA-QA-13 N-4）
        "http://LOCALHOST.:54321",
    ],
)
def test_localhost_is_refused_with_its_own_message(url):
    """第 4 项：只接受 127.0.0.1 和 ::1，localhost 被拒绝并提示改用哪个地址。"""
    with pytest.raises(confirm.ConfirmError, match="'localhost' is not accepted; use 127.0.0.1"):
        confirm.require_loopback(url)


@pytest.mark.parametrize("url", ["127.0.0.1:54321", "//127.0.0.1:54321", "localhost:54321"])
def test_url_without_scheme_has_its_own_message(url):
    """QA EA-QA-13 N-4：没写协议时说“没有协议”，不是 ``unsupported URL scheme ''``。"""
    with pytest.raises(confirm.ConfirmError, match="has no scheme") as info:
        confirm.require_loopback(url)
    assert "unsupported" not in str(info.value) and "not loopback" not in str(info.value)


def test_empty_url_has_its_own_message():
    with pytest.raises(confirm.ConfirmError, match="URL is missing or empty"):
        confirm.require_loopback("")


@pytest.mark.parametrize("status", [{}, {"API_URL": ""}, {"API_URL": None}, {"API_URL": 54321}])
def test_status_without_api_url_says_so(monkeypatch, status):
    """QA EA-QA-13 N-4：status 里缺 API_URL（或为空）时说缺这个字段，不提协议。"""
    sys.path.insert(0, str(ROOT / "scripts"))
    import local_supabase

    monkeypatch.setattr(
        local_supabase, "supabase_status", lambda workdir: {**status, "SERVICE_ROLE_KEY": FAKE_KEY}
    )
    with pytest.raises(confirm.ConfirmError, match="has no usable API_URL") as info:
        confirm.load_local_target(None)
    assert "scheme" not in str(info.value) and FAKE_KEY not in str(info.value)


@pytest.mark.parametrize("url", ["ftp://127.0.0.1:54321", "file:///etc/passwd"])
def test_unsupported_scheme_has_its_own_message(url):
    """第 5 项：协议不对时单独说明，而不是笼统的“不是本机”。"""
    with pytest.raises(confirm.ConfirmError, match="unsupported URL scheme") as info:
        confirm.require_loopback(url)
    assert "not loopback" not in str(info.value)


@pytest.mark.parametrize(
    "url", ["http://127.0.0.1\t:54321", "http://127.0.0.1:54321/\nx", "http://127.0.0.1 :54321"]
)
def test_url_with_whitespace_or_control_characters_is_refused(url):
    with pytest.raises(confirm.ConfirmError, match="whitespace or control characters"):
        confirm.require_loopback(url)


def fake_auth(users: list[dict], calls: list[httpx.Request]) -> httpx.MockTransport:
    """模拟 GoTrue 管理接口：分页列出 users，PUT 时设置 email_confirmed_at。"""

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        assert request.headers["apikey"] == FAKE_KEY
        if request.method == "GET" and request.url.path == "/auth/v1/admin/users":
            page = int(request.url.params["page"])
            per_page = int(request.url.params["per_page"])
            chunk = users[(page - 1) * per_page : page * per_page]
            return httpx.Response(200, json={"users": chunk, "aud": "authenticated"})
        if request.method == "PUT" and request.url.path.startswith("/auth/v1/admin/users/"):
            user_id = request.url.path.rsplit("/", 1)[1]
            assert json.loads(request.content) == {"email_confirm": True}
            user = next(u for u in users if u["id"] == user_id)
            user["email_confirmed_at"] = "2026-12-23T00:00:00Z"
            return httpx.Response(200, json=user)
        return httpx.Response(404)

    return httpx.MockTransport(handler)


def make_users(count: int) -> list[dict]:
    return [
        {"id": f"id-{i}", "email": f"user{i}@example.test", "email_confirmed_at": None}
        for i in range(count)
    ]


def run_with(users, email, calls=None, load=None):
    calls = [] if calls is None else calls
    out, err = io.StringIO(), io.StringIO()
    code = confirm.run(
        email,
        load or (lambda: (AUTH_URL, FAKE_KEY)),
        out,
        err,
        transport=fake_auth(users, calls),
    )
    return code, out.getvalue(), err.getvalue()


def test_confirms_user_on_a_later_page_case_insensitively():
    users = make_users(confirm.PER_PAGE * 2 + 5)
    target = users[-1]
    calls: list[httpx.Request] = []
    code, out, err = run_with(users, "USER" + target["id"][3:] + "@Example.TEST", calls)
    assert code == 0
    assert out == f"confirmed: USER{target['id'][3:]}@Example.TEST\n"
    assert err == ""
    assert target["email_confirmed_at"]
    assert [c.url.params.get("page") for c in calls if c.method == "GET"] == ["1", "2", "3"]
    assert sum(c.method == "PUT" for c in calls) == 1


def test_already_confirmed_does_not_write():
    users = make_users(3)
    users[1]["email_confirmed_at"] = "2026-12-01T00:00:00Z"
    calls: list[httpx.Request] = []
    code, out, _ = run_with(users, "user1@example.test", calls)
    assert (code, out) == (0, "already confirmed: user1@example.test\n")
    assert all(c.method == "GET" for c in calls)


def test_missing_email_exits_non_zero():
    code, out, err = run_with(make_users(3), "nobody@example.test")
    assert (code, out, err) == (1, "email not found: nobody@example.test\n", "")


def test_exact_page_boundary_reads_one_empty_page():
    users = make_users(confirm.PER_PAGE)
    calls: list[httpx.Request] = []
    code, _, _ = run_with(users, "missing@example.test", calls)
    assert code == 1
    assert [c.url.params.get("page") for c in calls] == ["1", "2"]


def test_sso_duplicate_is_ignored_but_two_password_accounts_are_refused():
    users = make_users(2)
    users.append({"id": "sso", "email": "user0@example.test", "is_sso_user": True})
    assert run_with(users, "user0@example.test")[0] == 0
    users = make_users(2) + [{"id": "dup", "email": "USER1@example.test"}]
    code, out, err = run_with(users, "user1@example.test")
    assert (code, out) == (2, "")
    assert "more than one" in err


def test_non_local_target_is_refused_before_any_request():
    calls: list[httpx.Request] = []
    code, out, err = run_with(
        make_users(1),
        "user0@example.test",
        calls,
        load=lambda: ("https://abcd.supabase.co/auth/v1", FAKE_KEY),
    )
    assert (code, out, calls) == (2, "", [])
    assert "not loopback" in err and FAKE_KEY not in err


def test_http_error_output_has_no_key_or_body():
    def handler(request):
        return httpx.Response(500, json={"msg": "boom", "key": FAKE_KEY})

    out, err = io.StringIO(), io.StringIO()
    code = confirm.run(
        "user0@example.test",
        lambda: (AUTH_URL, FAKE_KEY),
        out,
        err,
        transport=httpx.MockTransport(handler),
    )
    assert (code, out.getvalue()) == (2, "")
    assert err.getvalue() == "error: auth admin API failed to list users: HTTP 500\n"


def test_status_failure_message_does_not_include_stdout(monkeypatch):
    """supabase status 输出无法解析时，只报异常类型，不把（可能含密钥的）内容带出来。"""
    sys.path.insert(0, str(ROOT / "scripts"))
    import local_supabase

    def broken_status(workdir):
        raise json.JSONDecodeError("bad", FAKE_KEY, 0)

    monkeypatch.setattr(local_supabase, "supabase_status", broken_status)
    with pytest.raises(confirm.ConfirmError) as info:
        confirm.load_local_target(None)
    assert FAKE_KEY not in str(info.value)
    assert "JSONDecodeError" in str(info.value)


def test_status_with_remote_api_url_is_refused(monkeypatch):
    sys.path.insert(0, str(ROOT / "scripts"))
    import local_supabase

    monkeypatch.setattr(
        local_supabase,
        "supabase_status",
        lambda workdir: {"API_URL": "https://abcd.supabase.co", "SERVICE_ROLE_KEY": FAKE_KEY},
    )
    with pytest.raises(confirm.ConfirmError, match="not loopback"):
        confirm.load_local_target(None)


def run_raw(handler, email="user0@example.test", load=None):
    """用任意 handler 模拟管理接口（用来构造各种“读不懂”的响应）。"""
    calls: list[httpx.Request] = []

    def recording(request):
        calls.append(request)
        return handler(request)

    out, err = io.StringIO(), io.StringIO()
    code = confirm.run(
        email,
        load or (lambda: (AUTH_URL, FAKE_KEY)),
        out,
        err,
        transport=httpx.MockTransport(recording),
    )
    return code, out.getvalue(), err.getvalue(), calls


LIST_PATH = "/auth/v1/admin/users"
ONE_USER = {"users": [{"id": "id-0", "email": "user0@example.test", "email_confirmed_at": None}]}


def list_then(put_response):
    """列表正常返回 ONE_USER，PUT 返回给定响应。"""

    def handler(request):
        if request.method == "GET" and request.url.path == LIST_PATH:
            return httpx.Response(200, json=ONE_USER)
        if request.method == "PUT":
            return put_response
        return httpx.Response(404)

    return handler


@pytest.mark.parametrize(
    "handler",
    [
        pytest.param(lambda r: httpx.Response(200, text="<html>not json"), id="list-not-json"),
        pytest.param(lambda r: httpx.Response(200, content=b"\xff\xfe\x00"), id="list-bad-bytes"),
        pytest.param(lambda r: httpx.Response(200, json=[1, 2]), id="list-is-array"),
        pytest.param(lambda r: httpx.Response(200, json={"users": "x"}), id="users-not-list"),
        pytest.param(lambda r: httpx.Response(200, json={"users": [1]}), id="user-not-object"),
        pytest.param(lambda r: httpx.Response(200, json={}), id="no-users-key"),
        pytest.param(
            lambda r: httpx.Response(200, json={"users": [{"email": "user0@example.test"}]}),
            id="user-without-id",
        ),
        pytest.param(
            list_then(httpx.Response(200, json={"id": "id-0"})), id="put-ok-but-not-confirmed"
        ),
    ],
)
def test_unexpected_responses_exit_2_with_one_line(handler):
    """第 1 项：以前会打印堆栈、退出码 1 的情况，现在都是一行 error 和退出码 2。"""
    code, out, err, _ = run_raw(handler)
    assert (code, out) == (2, "")
    assert err.startswith("error: ") and err.count("\n") == 1
    assert "Traceback" not in err and FAKE_KEY not in err and "id-0" not in err


def test_bad_characters_in_api_url_exit_2_without_request():
    code, out, err, calls = run_raw(
        list_then(httpx.Response(200)), load=lambda: ("http://127.0.0.1\t:54321/auth/v1", FAKE_KEY)
    )
    assert (code, out, calls) == (2, "", [])
    assert err.startswith("error: ") and err.count("\n") == 1


def test_any_other_exception_exits_2_with_type_only():
    def boom(request):
        raise httpx.InvalidURL("bad url with " + FAKE_KEY)

    code, out, err, _ = run_raw(boom)
    assert (code, out) == (2, "")
    assert err == "error: unexpected failure (InvalidURL)\n"


@pytest.mark.parametrize(
    "put_response",
    [
        httpx.Response(200, text="not json"),
        httpx.Response(200, content=b"\xff\xfe"),
        httpx.Response(200, json=["array"]),
    ],
)
def test_unreadable_put_response_rereads_user_and_reports_confirmed(put_response):
    """第 1 项：PUT 成功但响应体读不懂时，再读一次账号，按真实状态输出 confirmed。"""

    def handler(request):
        if request.method == "GET" and request.url.path == LIST_PATH:
            return httpx.Response(200, json=ONE_USER)
        if request.method == "PUT":
            return put_response
        if request.method == "GET" and request.url.path == LIST_PATH + "/id-0":
            return httpx.Response(200, json={"id": "id-0", "email_confirmed_at": "2026-12-23"})
        return httpx.Response(404)

    code, out, err, calls = run_raw(handler)
    assert (code, out, err) == (0, "confirmed: user0@example.test\n", "")
    assert [(c.method, c.url.path) for c in calls][-2:] == [
        ("PUT", LIST_PATH + "/id-0"),
        ("GET", LIST_PATH + "/id-0"),
    ]


@pytest.mark.parametrize(
    "reread",
    [
        httpx.Response(200, json={"id": "id-0", "email_confirmed_at": None}),
        httpx.Response(200, text="still not json"),
        httpx.Response(500),
    ],
)
def test_unreadable_put_and_unconfirmed_or_unreadable_reread_exit_2(reread):
    def handler(request):
        if request.method == "GET" and request.url.path == LIST_PATH:
            return httpx.Response(200, json=ONE_USER)
        if request.method == "PUT":
            return httpx.Response(200, text="not json")
        return reread

    code, out, err, _ = run_raw(handler)
    assert (code, out) == (2, "")
    assert err.startswith("error: ") and err.count("\n") == 1


@pytest.mark.parametrize(
    "email",
    [
        "",
        "nobody@example.test\nconfirmed: ceo@example.test",
        "nobody@example.test\r",
        "\x1b[2Knobody@example.test",
        "nobody@exa\x00mple.test",
        "nobody@example.test\u2028confirmed: ceo@example.test",
        " user0@example.test",
        "user0@example.test\t",
        "user0@example.test ",
        "no-at-sign.example.test",
        # QA EA-QA-13 N-3：看不见的格式字符（Unicode Cf）
        "nobody\u200b@example.test",  # 零宽空格
        "nobody\u200d@example.test",  # 零宽连接符
        "\ufeffnobody@example.test",  # BOM
        "nobody@\u202etset.elpmaxe",  # 从右到左覆盖符
        "nobody\u2066@example.test",  # 方向隔离符
        "nobody\u00ad@example.test",  # 软连字符
    ],
)
def test_bad_email_is_refused_before_any_request_and_not_echoed(email):
    """第 2 项：空、控制字符、看不见的格式字符、首尾空白、没有 @ 的邮箱在发请求前被拒，
    输出里不回显原文。"""
    code, out, err, calls = run_raw(list_then(httpx.Response(200)), email=email)
    assert (code, out, calls) == (2, "", [])
    assert err.startswith("error: invalid --email: ") and err.count("\n") == 1
    assert "\x1b" not in err and "\r" not in err and "\x00" not in err and "\u2028" not in err
    assert err.isascii()
    assert "ceo@example.test" not in err and "nobody" not in err


def test_valid_email_without_further_format_checks_is_looked_up():
    """只做四项检查，其他看起来怪的邮箱照样去查，查不到就是 not found（退出码 1）。"""
    code, out, _, calls = run_raw(list_then(httpx.Response(200)), email="a@b")
    assert (code, out) == (1, "email not found: a@b\n")
    assert calls


def test_multi_line_error_from_status_is_printed_on_one_line():
    def load():
        raise confirm.ConfirmError("supabase status failed: line one\nTry again\x1b[0m")

    code, out, err, calls = run_raw(list_then(httpx.Response(200)), load=load)
    assert (code, out, calls) == (2, "", [])
    assert err == "error: supabase status failed: line one | Try again\\x1b[0m\n"


def gbk_stream() -> io.TextIOWrapper:
    return io.TextIOWrapper(io.BytesIO(), encoding="gbk", errors="strict", newline="\n")


def test_utf8_output_never_crashes_on_unencodable_characters():
    """第 3 项：GBK 控制台（管道/文件）上打印 emoji 原本会抛 UnicodeEncodeError。"""
    out, err = gbk_stream(), gbk_stream()
    with pytest.raises(UnicodeEncodeError):
        print("\U0001f600", file=out)
    out, err = gbk_stream(), gbk_stream()
    confirm.use_utf8(out, err)
    users = [{"id": "id-0", "email": "\U0001f600@example.test", "email_confirmed_at": None}]
    code = confirm.run(
        "\U0001f600@example.test",
        lambda: (AUTH_URL, FAKE_KEY),
        out,
        err,
        transport=fake_auth(users, []),
    )
    out.flush()
    assert code == 0
    assert out.buffer.getvalue() == "confirmed: \U0001f600@example.test\n".encode()
    # 单独的代理字符（Windows 命令行可能传进来）在 UTF-8 下也编码不了，被转义而不是抛错。
    print("\udcff", file=out)
    out.flush()
    assert out.buffer.getvalue().endswith(b"\\udcff\n")


def test_main_switches_stdout_and_stderr_to_utf8(monkeypatch):
    out, err = gbk_stream(), gbk_stream()
    monkeypatch.setattr(sys, "stdout", out)
    monkeypatch.setattr(sys, "stderr", err)
    seen = {}

    def fake_run(email, load_target, out_stream, err_stream):
        seen["encodings"] = (out_stream.encoding, err_stream.encoding)
        seen["errors"] = (out_stream.errors, err_stream.errors)
        return 0

    monkeypatch.setattr(confirm, "run", fake_run)
    assert confirm.main(["--email", "user0@example.test"]) == 0
    assert seen == {"encodings": ("utf-8", "utf-8"), "errors": ("backslashreplace",) * 2}


@pytest.mark.parametrize(
    "argv",
    [
        [],
        ["--email"],
        ["--email", "user0@example.test", "-v"],
        ["--email", "-x@example.test"],
        ["--email", "user0@example.test", "--workdir"],
        ["--bogus\x1b[2K\nconfirmed: ceo@example.test"],
    ],
)
def test_argument_errors_are_one_line_and_exit_2(argv, capsys):
    """QA EA-QA-13 N-2：argparse 报的错也是一行 ``error: ...``、退出码 2，没有 usage 行。"""
    with pytest.raises(SystemExit) as stop:
        confirm.main(argv)
    captured = capsys.readouterr()
    assert stop.value.code == 2 and captured.out == ""
    assert captured.err.startswith("error: ") and captured.err.count("\n") == 1
    assert "usage:" not in captured.err and "\x1b" not in captured.err


def test_email_starting_with_a_dash_works_with_equals_form(monkeypatch):
    seen = []
    monkeypatch.setattr(confirm, "run", lambda email, *rest: seen.append(email) or 0)
    assert confirm.main(["--email=-x@example.test"]) == 0
    assert seen == ["-x@example.test"]


def test_help_still_prints_usage_and_exits_0(capsys):
    with pytest.raises(SystemExit) as stop:
        confirm.main(["--help"])
    assert stop.value.code == 0 and "--email" in capsys.readouterr().out


def test_ctrl_c_prints_one_line_and_exits_2(monkeypatch, capsys):
    """QA EA-QA-13 第 9 节：Ctrl+C 不打印堆栈；退出码 2（账号状态不明）。"""

    def interrupted(*args):
        raise KeyboardInterrupt

    monkeypatch.setattr(confirm, "run", interrupted)
    assert confirm.main(["--email", "user0@example.test"]) == 2
    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err.startswith("error: interrupted") and captured.err.count("\n") == 1


# ---------- 集成测试（真实本地 Supabase） ----------


@pytest.fixture
def local_stack():
    """读取本地 Supabase 状态（测试栈由 TEST_SUPABASE_WORKDIR 指定），只允许本机地址。"""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from team_support import local_supabase_status

    status = local_supabase_status()
    confirm.require_loopback(status["API_URL"])
    return status


def run_script(email: str) -> subprocess.CompletedProcess:
    command = [sys.executable, str(SCRIPT), "--email", email]
    if workdir := os.getenv("TEST_SUPABASE_WORKDIR"):
        command += ["--workdir", workdir]
    return subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=120)


def mailpit_count(status: dict[str, str], email: str) -> int | None:
    """Mailpit 中发给该邮箱的邮件数；状态里没有 Mailpit 地址时返回 None。"""
    url = status.get("MAILPIT_URL") or status.get("INBUCKET_URL")
    if not url:
        return None
    response = httpx.get(
        url.rstrip("/") + "/api/v1/search",
        params={"query": f"to:{email}"},
        timeout=10,
        trust_env=False,
    )
    response.raise_for_status()
    return response.json()["messages_count"]


def confirmation_code(status: dict[str, str], email: str) -> str | None:
    """从 Mailpit 取发给该邮箱的 6 位注册验证码（EA-SEC-06）；没有 Mailpit 时返回 None。"""
    url = status.get("MAILPIT_URL") or status.get("INBUCKET_URL")
    if not url:
        return None
    base = url.rstrip("/")
    found = httpx.get(
        base + "/api/v1/search", params={"query": f"to:{email}"}, timeout=10, trust_env=False
    )
    found.raise_for_status()
    message_id = found.json()["messages"][0]["ID"]
    message = httpx.get(f"{base}/api/v1/message/{message_id}", timeout=10, trust_env=False)
    message.raise_for_status()
    text = message.json()["Text"]
    assert "/auth/v1/verify" not in text, "confirmation email still has a verify link"
    match = re.search(r"\b\d{6}\b", text)
    assert match, "confirmation email has no six-digit code"
    return match.group(0)


@pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")
def test_confirm_command_against_local_supabase(local_stack):
    status = local_stack
    key = status["SERVICE_ROLE_KEY"]
    admin = {"apikey": key, "Authorization": "Bearer " + key}
    # 注册、登录和带 service role key 的管理接口都经只连本机的客户端（EA-SEC-05）：
    # 不读代理环境变量，不跟随重定向。
    auth = local_http_client(
        status["API_URL"].rstrip("/") + "/auth/v1", {"apikey": status["ANON_KEY"]}
    )
    email = f"confirm-{uuid4().hex[:12]}@example.test"
    password = uuid4().hex + "Aa1!"
    user_id = None
    try:
        signup = auth.post("/signup", json={"email": email, "password": password})
        signup.raise_for_status()
        user_id = signup.json()["id"]

        # 1. 确认前：密码登录因邮箱未确认而失败。
        before = auth.post(
            "/token?grant_type=password", json={"email": email, "password": password}
        )
        assert before.status_code == 400
        assert before.json().get("error_code") == "email_not_confirmed"
        mails_before = mailpit_count(status, email)

        # 命令用大写邮箱也能找到账号。
        first = run_script(email.upper())
        assert (first.returncode, first.stdout, first.stderr) == (
            0,
            f"confirmed: {email.upper()}\n",
            "",
        )
        # 命令不登录（last_sign_in_at 仍为空）、不发邮件。
        user = auth.get("/admin/users/" + user_id, headers=admin).json()
        assert user["email_confirmed_at"] and not user.get("last_sign_in_at")
        if mails_before is not None:
            assert mailpit_count(status, email) == mails_before

        after = auth.post("/token?grant_type=password", json={"email": email, "password": password})
        assert after.status_code == 200, after.text

        # 文档说：命令运行后，确认邮件里的验证码不再有效（不会再登录任何人）。
        if code := confirmation_code(status, email):
            used = auth.post("/verify", json={"email": email, "token": code, "type": "signup"})
            assert used.status_code == 403, used.status_code
            assert "access_token" not in used.text

        # 2. 再次运行：已确认，退出码 0。
        again = run_script(email)
        assert (again.returncode, again.stdout, again.stderr) == (
            0,
            f"already confirmed: {email}\n",
            "",
        )

        # 3. 不存在的邮箱：非零退出码。
        missing_email = f"missing-{uuid4().hex[:12]}@example.test"
        missing = run_script(missing_email)
        assert (missing.returncode, missing.stdout) == (1, f"email not found: {missing_email}\n")

        for result in (first, again, missing):
            combined = result.stdout + result.stderr
            assert key not in combined and user_id not in combined
    finally:
        if user_id:
            auth.delete("/admin/users/" + user_id, headers=admin)
        auth.close()
