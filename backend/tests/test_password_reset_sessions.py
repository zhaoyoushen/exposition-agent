"""重设密码后，这个账号在别的设备上的会话失效（EA-CLOUD-03）。

真实本地 Supabase Auth + Mailpit + 本项目的 API，仅显式开启后运行。

为什么要测：结束其它会话这件事是认证服务（GoTrue）在“改密码”里自己做的，本项目没有代码。
这条测试守住的是我们依赖的行为：升级 Supabase CLI（也就是认证服务的版本）后如果它变了，这里先失败。
我们的 API 每个请求都拿令牌去问认证服务（``SupabaseTokenVerifier``，不只验签名），
所以会话一结束，旧的访问令牌立刻被拒绝，不用等它一小时后过期。

第二条测试守住 ``supabase/config.toml`` 的 ``auth.email.secure_password_change = true``：
会话建立超过 24 小时后改密码，认证服务要求先重新验证；新会话不受影响。

走的是页面上找回密码的同一组请求（``apps/web/src/lib/email-code.ts``）：
``POST /recover`` 发验证码邮件 → ``POST /verify``（type=recovery）换到会话 →
``PUT /user`` 设新密码。
"""

import os
import re
import time
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from local_stack import stack_status
from team_support import LocalAuth, as_admin, ensure_team

from app.main import create_app
from app.shared.infrastructure.config import Settings

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Requires explicit local integration opt-in"
)


@pytest.fixture
def local_users():
    """一个有个人团队的账号；额外带上密码，用来在“两台设备”上各登录一次。"""
    settings = Settings()
    auth = LocalAuth(settings)
    try:
        email = f"reset-sessions-{uuid4().hex[:12]}@example.test"
        password = uuid4().hex + "Aa1!"
        created = auth.client.post(
            "/admin/users",
            headers=auth.admin_headers,
            json={"email": email, "password": password, "email_confirm": True},
        )
        created.raise_for_status()
        user_id = created.json()["id"]
        auth.created.append(user_id)
        user = ensure_team(settings, {"id": user_id, "email": email, "headers": {}})
        yield settings, auth, {**user, "password": password}
    finally:
        auth.cleanup()


def sign_in(auth: LocalAuth, email: str, password: str) -> dict:
    """密码登录一次，相当于一台设备；返回这台设备的访问令牌和刷新令牌。"""
    response = auth.client.post(
        "/token?grant_type=password", json={"email": email, "password": password}
    )
    assert response.status_code == 200, response.text
    return response.json()


def recovery_code(email: str) -> str:
    """从 Mailpit 取找回密码邮件里的 6 位验证码。邮件是异步投递的，最多等 10 秒。

    不带密钥的本机读取，所以直接用 ``trust_env=False`` 的 httpx（规则见 test_local_only_guard.py）。
    """
    status = stack_status()
    base = (status.get("MAILPIT_URL") or status["INBUCKET_URL"]).rstrip("/")
    for _ in range(50):
        found = httpx.get(
            base + "/api/v1/search", params={"query": f"to:{email}"}, timeout=10, trust_env=False
        )
        found.raise_for_status()
        if messages := found.json()["messages"]:
            message = httpx.get(
                f"{base}/api/v1/message/{messages[0]['ID']}", timeout=10, trust_env=False
            )
            message.raise_for_status()
            match = re.search(r"\b\d{6}\b", message.json()["Text"])
            assert match, "recovery email has no six-digit code"
            return match.group(0)
        time.sleep(0.2)
    raise AssertionError("recovery email did not arrive in Mailpit")


def api_status(client: TestClient, user: dict, session: dict) -> int:
    """用这台设备的访问令牌请求我们的 API（需要登录和团队的普通接口）。"""
    headers = {**user["headers"], "Authorization": "Bearer " + session["access_token"]}
    return client.get("/api/v1/exhibitions", headers=headers).status_code


def refresh_session(auth: LocalAuth, session: dict) -> httpx.Response:
    return auth.client.post(
        "/token?grant_type=refresh_token", json={"refresh_token": session["refresh_token"]}
    )


def test_password_reset_signs_out_the_other_device(local_users):
    settings, auth, user = local_users
    email = user["email"]
    with TestClient(create_app(settings)) as client:
        device_a = sign_in(auth, email, user["password"])
        device_b = sign_in(auth, email, user["password"])
        # 重设之前两台设备都能用，否则后面的 401 说明不了问题。
        assert api_status(client, user, device_a) == 200
        assert api_status(client, user, device_b) == 200

        # 设备 A 走找回密码：验证码换到一个新的会话，再用它设新密码。
        assert auth.client.post("/recover", json={"email": email}).status_code == 200
        verified = auth.client.post(
            "/verify", json={"email": email, "token": recovery_code(email), "type": "recovery"}
        )
        assert verified.status_code == 200, verified.text
        recovered = verified.json()
        new_password = uuid4().hex + "Bb2!"
        changed = auth.client.put(
            "/user",
            headers={"Authorization": "Bearer " + recovered["access_token"]},
            json={"password": new_password},
        )
        assert changed.status_code == 200, changed.text

        # 设备 B：下一个请求被我们的 API 拒绝，刷新也失败——它必须重新登录。
        assert api_status(client, user, device_b) == 401
        refused = refresh_session(auth, device_b)
        assert refused.status_code == 400, refused.text
        assert "access_token" not in refused.text
        # 设备 A 重设之前的那个会话同样结束；只有设新密码用的这个会话留下。
        assert api_status(client, user, device_a) == 401
        assert refresh_session(auth, device_a).status_code == 400
        assert api_status(client, user, recovered) == 200

        # 旧密码不能再登录，新密码可以。
        old = auth.client.post(
            "/token?grant_type=password", json={"email": email, "password": user["password"]}
        )
        assert old.status_code == 400 and "access_token" not in old.text
        assert api_status(client, user, sign_in(auth, email, new_password)) == 200


def change_password(auth: LocalAuth, session: dict, password: str) -> httpx.Response:
    return auth.client.put(
        "/user",
        headers={"Authorization": "Bearer " + session["access_token"]},
        json={"password": password},
    )


def test_changing_the_password_needs_a_session_younger_than_24_hours(local_users):
    """``secure_password_change``：GoTrue 按会话的建立时间判断，超过 24 小时就要重新验证。

    为什么直接改库里的时间：等 24 小时不现实。只改这个测试账号自己的会话，
    连接经 ``as_admin``（只到本机测试栈，EA-SEC-05）。
    """
    settings, auth, user = local_users
    email = user["email"]
    # 新会话（页面上刚输对验证码时就是这种）：照常能改。
    fresh = sign_in(auth, email, user["password"])
    second_password = uuid4().hex + "Cc3!"
    assert change_password(auth, fresh, second_password).status_code == 200

    stale = sign_in(auth, email, second_password)
    with as_admin(settings) as conn:
        aged = conn.execute(
            "UPDATE auth.sessions SET created_at = now() - interval '25 hours' WHERE user_id = %s",
            [user["id"]],
        ).rowcount
    assert aged >= 1
    refused = change_password(auth, stale, uuid4().hex + "Dd4!")
    assert refused.status_code == 400, refused.text
    assert refused.json()["error_code"] == "reauthentication_needed"
    # 被拒绝的那次没有改掉密码。
    sign_in(auth, email, second_password)
