"""模型接口按账号的次数限制（上云批次，第 92 项）：不需要数据库，转写和写邮件用计数的替身。

计数规则本身（滑动窗口、被拒绝的不算、401 不算）在 test_rate_limit.py；这里核对转写、名片识别和
跟进邮件的接口真的接上了，并且 429 之前没有查过归属（没开事务）、没有解码、没有调用模型。
"""

import asyncio
from contextlib import asynccontextmanager
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.modules.capture.application.card_recognition import MAX_CARD_IMAGE_BYTES
from app.modules.capture.application.contracts import MAX_AUDIO_BYTES
from app.modules.identity.application.ports import InvalidToken, Principal
from app.modules.leads.application.contracts import LeadFieldsV1
from app.modules.leads.application.followup_email import EmailCopyV1, WrittenCopy
from app.modules.leads.application.service import LeadService
from app.modules.leads.presentation.router import lead_service
from app.presentation.rate_limit import (
    CARD_RECOGNITION_LIMIT,
    FOLLOWUP_EMAIL_LIMIT,
    TRANSCRIPTION_LIMIT,
    RateLimiter,
)
from app.shared.infrastructure.config import Settings

AUDIO = b"\x1a\x45\xdf\xa3" + b"\0" * 100


class World:
    """真实应用；登录令牌就是用户 ID，归属检查、解码和转写只数被用了几次。"""

    def __init__(self, client: TestClient, monkeypatch: pytest.MonkeyPatch):
        self.client, self.now = client, 1000.0
        self.ownership_checks = self.inspected = self.transcribed = 0
        state = client.app.state
        state.rate_limiter = RateLimiter(clock=lambda: self.now)
        state.verifier = state.audio_inspector = state.transcriber = self

        async def owned(*_):
            self.ownership_checks += 1

        monkeypatch.setattr("app.modules.capture.presentation.router.authorize_conversation", owned)

    model_id = "test-only"

    async def verify(self, token: str) -> Principal:
        try:
            return Principal(UUID(token))
        except ValueError:
            raise InvalidToken() from None

    async def inspect(self, content: bytes, kind: str) -> int:
        self.inspected += 1
        return 1000

    async def transcribe(self, content: bytes, kind: str) -> str:
        self.transcribed += 1
        return "John 要 500 个袋子"

    def call(self, user: object, *, conversation: object = None, query: str = ""):
        return self.client.post(
            f"/api/v1/conversations/{conversation or uuid4()}/transient-transcription{query}",
            headers={"Authorization": f"Bearer {user}", "Content-Type": "audio/webm"},
            content=AUDIO,
        )

    @property
    def work(self) -> tuple[int, int, int]:
        return self.ownership_checks, self.inspected, self.transcribed


@pytest.fixture
def world(monkeypatch):
    settings = Settings(app_env="test", database_url="", stt_provider="local_whisper")
    with TestClient(create_app(settings)) as client:
        yield World(client, monkeypatch)


def test_agreed_numbers_and_separate_buckets():
    limits = (TRANSCRIPTION_LIMIT, CARD_RECOGNITION_LIMIT, FOLLOWUP_EMAIL_LIMIT)
    assert [(limit.limit, limit.window) for limit in limits] == [(20, 60), (10, 60), (10, 60)]
    assert len({limit.bucket for limit in limits} | {"invites"}) == 4


def test_twenty_first_transcription_is_limited_before_any_work(world):
    user = uuid4()
    for _ in range(20):
        assert world.call(user).status_code == 200
    assert world.work == (20, 20, 20)
    world.now += 10
    # 普通和 stream 两种方式、任何会话都算同一个次数；会话 ID 写错也先看次数。
    for limited in (
        world.call(user),
        world.call(user, query="?stream=true"),
        world.call(user, conversation="not-a-uuid"),
    ):
        assert limited.status_code == 429
        assert limited.headers["Retry-After"] == "50"
        assert limited.json()["error"]["code"] == "RATE_LIMITED"
    assert world.work == (20, 20, 20)


def test_eleventh_card_photo_is_discarded_and_limited_before_any_work(world):
    """429 之前照片读完丢掉（最多到名片自己的 5 MB 上限），没有查归属，也没有识别。"""
    assert CARD_RECOGNITION_LIMIT.discard_body_up_to == MAX_CARD_IMAGE_BYTES
    recognized = []

    class Recognizer:
        model_id = "test-only"

        async def recognize(self, content, content_type):
            recognized.append(len(content))
            return "Lena Vogt"

    world.client.app.state.card_recognizer = Recognizer()
    user, taken = uuid4(), 0

    def photo(size):
        nonlocal taken
        taken = 0
        for start in range(0, size, 65_536):
            taken += 65_536
            yield b"\xff\xd8\xff".ljust(65_536, b"x") if start == 0 else b"x" * 65_536

    def send(size=65_536):
        return world.client.post(
            f"/api/v1/conversations/{uuid4()}/transient-card-recognition",
            headers={"Authorization": f"Bearer {user}", "Content-Type": "image/jpeg"},
            content=photo(size),
        )

    for _ in range(10):
        assert send().json()["status"] == "succeeded"
    assert (world.ownership_checks, len(recognized)) == (10, 10)
    world.now += 10
    limited = send(MAX_CARD_IMAGE_BYTES)
    assert (limited.status_code, limited.headers["Retry-After"]) == (429, "50")
    assert limited.json()["error"]["code"] == "RATE_LIMITED"
    assert taken == MAX_CARD_IMAGE_BYTES
    assert (world.ownership_checks, len(recognized)) == (10, 10)
    assert world.call(user).status_code == 200  # 转写另算


def test_eleventh_followup_email_is_limited_before_any_work(world):
    """真实的路由和用例；只有读客户和模型是替身。换一个客户也算同一个次数。"""
    reads, written = [], []

    class Repo:
        async def email_source(self, lead_id):
            reads.append(lead_id)
            keys = ("exhibition_name", "sender_name", "company_name", "email_signature")
            data = {**dict.fromkeys(LeadFieldsV1.model_fields), "product": "cotton bags"}
            return {"confirmed_data": data, **dict.fromkeys(keys, "")}

    class Writer:
        async def write(self, facts, feedback):
            written.append(facts)
            copy = EmailCopyV1(
                subject="Follow-up on cotton bags",
                paragraphs=["Thank you for asking about our cotton bags."],
                used_fields=["product"],
            )
            return WrittenCopy(copy, "stand-in", {})

    @asynccontextmanager
    async def unit():
        yield Repo()

    app = world.client.app
    app.state.email_writer = Writer()
    app.dependency_overrides[lead_service] = lambda: LeadService(unit, None, None, None)

    def write(user):
        return world.client.post(
            f"/api/v1/leads/{uuid4()}/followup-email", headers={"Authorization": f"Bearer {user}"}
        )

    user = uuid4()
    for _ in range(10):
        assert write(user).status_code == 200
    assert (len(reads), len(written)) == (10, 10)
    world.now += 10
    limited = write(user)
    assert (limited.status_code, limited.headers["Retry-After"]) == (429, "50")
    assert limited.json()["error"]["code"] == "RATE_LIMITED"
    assert (len(reads), len(written)) == (10, 10)


def test_two_users_do_not_share_the_transcription_count(world):
    first, second = uuid4(), uuid4()
    for _ in range(20):
        world.call(first)
    assert world.call(first).status_code == 429
    assert world.call(second).status_code == 200


def test_refused_transcriptions_do_not_extend_the_wait(world):
    """用完后每秒都重试：等待时间照样一秒秒变短，满 60 秒那次放行。"""
    user = uuid4()
    for _ in range(20):
        world.call(user)
    for waited in range(60):
        limited = world.call(user)
        assert (limited.status_code, limited.headers["Retry-After"]) == (429, str(60 - waited))
        world.now += 1
    assert world.call(user).status_code == 200


def test_unauthenticated_transcription_is_401_and_not_counted(world):
    for _ in range(21):
        assert world.call("expired").status_code == 401
    assert world.client.app.state.rate_limiter._buckets == {}


@pytest.mark.parametrize(
    ("offered", "read"),
    [
        (MAX_AUDIO_BYTES, MAX_AUDIO_BYTES),  # 正好 10 MB：读完再回答
        (MAX_AUDIO_BYTES * 2, MAX_AUDIO_BYTES + 65_536),  # 一超过上限就停
    ],
)
def test_limited_upload_is_read_and_discarded_within_the_size_limit(world, offered, read):
    """不读就回答时，慢的 HTTP/1.1 上传经过网关会变成网络错误，浏览器看不到 429。"""
    user, taken = uuid4(), 0
    for _ in range(20):
        world.call(user)

    async def body():
        nonlocal taken
        for _ in range(offered // 65_536):
            taken += 65_536
            yield b"x" * 65_536

    async def upload():
        transport = httpx.ASGITransport(app=world.client.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.post(
                f"/api/v1/conversations/{uuid4()}/transient-transcription",
                headers={"Authorization": f"Bearer {user}", "Content-Type": "audio/webm"},
                content=body(),
            )

    limited = asyncio.run(upload())
    assert (limited.status_code, limited.headers["Retry-After"]) == (429, "60")
    assert taken == read
    assert world.work == (20, 20, 20)
