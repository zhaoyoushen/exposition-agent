"""邀请接口的次数限制（上云批次，第 92 项）：不需要数据库，会话工厂是记录使用次数的替身。"""

from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.modules.identity.application.ports import InvalidToken, Principal
from app.presentation.rate_limit import RateLimiter
from app.shared.domain.errors import NotFound
from app.shared.infrastructure.config import Settings

PREVIEW, ACCEPT = "/api/v1/invites/preview", "/api/v1/invites/accept"
INVITE = "invite-token-text"


class Clock:
    now = 1000.0

    def __call__(self) -> float:
        return self.now


class Verifier:
    """登录令牌就是用户 ID；其他内容当作失效的登录。"""

    calls = 0

    async def verify(self, token: str) -> Principal:
        self.calls += 1
        try:
            return Principal(UUID(token))
        except ValueError:
            raise InvalidToken() from None


class Sessions:
    """代替会话工厂：只数被用了几次，然后按“邀请无效”结束请求（404，也算一次调用）。"""

    opened = 0

    def __call__(self):
        self.opened += 1
        raise NotFound("INVITE_INVALID")


class World:
    def __init__(self, client: TestClient):
        self.client, self.clock = client, Clock()
        self.verifier, self.sessions = Verifier(), Sessions()
        state = client.app.state
        state.rate_limiter = RateLimiter(clock=self.clock)
        state.verifier, state.session_factory = self.verifier, self.sessions

    def call(self, path: str, user: object | None, body: dict | None = None):
        headers = {"Authorization": f"Bearer {user}"} if user else {}
        return self.client.post(path, headers=headers, json=body or {"token": INVITE})


@pytest.fixture
def world():
    with TestClient(create_app(Settings(app_env="test", database_url=""))) as client:
        yield World(client)


def test_eleventh_call_is_limited_and_preview_and_accept_share_the_count(world, caplog):
    user = uuid4()
    with caplog.at_level("INFO", logger="uvicorn.error"):
        for index in range(10):
            assert world.call((PREVIEW, ACCEPT)[index % 2], user).status_code == 404
            world.clock.now += 1
        opened, verified = world.sessions.opened, world.verifier.calls
        assert (opened, verified) == (10, 10)  # 每个请求只核对一次登录
        limited = [world.call(path, user) for path in (PREVIEW, ACCEPT)]
    for response in limited:
        assert response.status_code == 429
        assert response.headers["Retry-After"] == "50"  # 第一次调用 10 秒前
        body = response.json()
        assert body["error"] == {
            "code": "RATE_LIMITED",
            "message": "操作太频繁，请稍后再试。",
            "retryable": True,
        }
        assert body["request_id"] == response.headers["X-Request-ID"]
        assert response.headers["Cache-Control"] == "no-store"
    # 被限制的请求没有碰过会话工厂：没有事务，也就没有锁。
    assert world.sessions.opened == opened
    logs = "\n".join(record.getMessage() for record in caplog.records)
    assert "status=429" in logs
    assert str(user) not in logs and INVITE not in logs


def test_limit_comes_before_body_validation(world):
    user = uuid4()
    for _ in range(10):
        world.call(PREVIEW, user)
    assert world.call(PREVIEW, user, {"wrong": 1}).status_code == 429


def test_two_users_do_not_share_the_count(world):
    first, second = uuid4(), uuid4()
    for _ in range(10):
        world.call(PREVIEW, first)
    assert world.call(PREVIEW, first).status_code == 429
    assert world.call(PREVIEW, second).status_code == 404


def test_call_after_the_window_passes(world):
    user = uuid4()
    for _ in range(10):
        world.call(ACCEPT, user)
    world.clock.now += 59.5
    # 不足一秒也写 1；被拒绝的调用不算次数，不会把窗口往后推。
    assert world.call(ACCEPT, user).headers["Retry-After"] == "1"
    world.clock.now += 0.5
    assert world.call(ACCEPT, user).status_code == 404


def test_refused_calls_do_not_push_back_the_next_admitted_call(world):
    """用完之后每秒都重试，一共 59 次 429：第 60 秒照样放行。"""
    user = uuid4()
    for _ in range(10):
        world.call(PREVIEW, user)
    for second in range(59):
        world.clock.now += 1
        response = world.call(PREVIEW, user)
        assert response.status_code == 429
        assert response.headers["Retry-After"] == str(59 - second)
    world.clock.now += 1
    assert world.call(PREVIEW, user).status_code == 404


def test_unauthenticated_calls_get_401_and_are_not_counted(world):
    for user in [None, "expired"] * 11:
        assert world.call(PREVIEW, user).status_code == 401
    assert world.client.app.state.rate_limiter._buckets == {}
    assert world.sessions.opened == 0


def test_window_is_rolling_and_empty_entries_are_removed():
    clock = Clock()
    limiter = RateLimiter(clock=clock)
    first, second, third = uuid4(), uuid4(), uuid4()

    def hit(user):
        return limiter.hit("b", user, 2, 60)

    assert hit(first) is None  # 0 秒
    clock.now += 40
    assert hit(first) is None  # 40 秒
    assert hit(second) is None
    clock.now += 20
    assert hit(first) is None  # 60 秒：第一次刚离开窗口，第二次还在
    assert hit(first) == 40
    assert limiter.hit("other", first, 2, 60) is None  # 不同 bucket 分开计
    clock.now += 45  # second 的窗口空了，first 还有 60 秒那次
    hit(third)
    assert set(limiter._buckets["b"]) == {first, third}
    clock.now += 60
    hit(second)
    assert set(limiter._buckets["b"]) == {second}
