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
import subprocess
import sys
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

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
        "http://localhost:54321/auth/v1",
        "http://[::1]:54321",
        "https://LOCALHOST:8443",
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
        "ftp://127.0.0.1:54321",
        "",
    ],
)
def test_non_loopback_urls_are_refused(url):
    with pytest.raises(confirm.ConfirmError, match="refusing to run|cannot parse"):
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
    code, out, err = run_with(users, "  USER" + target["id"][3:] + "@Example.TEST ", calls)
    assert code == 0
    assert out == f"confirmed:   USER{target['id'][3:]}@Example.TEST \n"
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
        url.rstrip("/") + "/api/v1/search", params={"query": f"to:{email}"}, timeout=10
    )
    response.raise_for_status()
    return response.json()["messages_count"]


@pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")
def test_confirm_command_against_local_supabase(local_stack):
    status = local_stack
    key = status["SERVICE_ROLE_KEY"]
    admin = {"apikey": key, "Authorization": "Bearer " + key}
    auth = httpx.Client(
        base_url=status["API_URL"].rstrip("/") + "/auth/v1",
        headers={"apikey": status["ANON_KEY"]},
        timeout=30,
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
