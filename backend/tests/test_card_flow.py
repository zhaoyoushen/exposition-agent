"""EA-09 名片：真实 PostgreSQL 上的分组、后到的另一半和识别接口；模型和识别都是替身。

- 同组的录音和名片在“我的待处理”里算一件事，可以一次提交给同一位客户；
- 另一半已经分给客户时，后到的这一半带 ``suggested_customer``，但不自动分配；
- 识别接口：未登录 401、别人的会话 404、太大 413、不是 JPEG 422，照片不写数据库也不写 Storage。
"""

from __future__ import annotations

import os
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from submission_ids import REVIEW
from team_support import Api, World
from test_ea07_pending import Model, notes_of
from test_transient_transcription import table_row_counts
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.capture.application.card_recognition import MAX_CARD_IMAGE_BYTES
from app.modules.leads.application.card_contracts import CardExtractionResult
from app.modules.leads.application.card_merge import CardFacts, SpokenExtras

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")

#: 只有文件头的假照片；服务器不解码。
PHOTO = b"\xff\xd8\xff\xe0fictional-card-photo"


class CardModel(Model):
    """名片上什么都没有提取到：这里只看分组和归属，合并规则见 test_card_merge.py。"""

    async def extract_card(self, source):
        return CardExtractionResult(CardFacts(), SpokenExtras(), frozenset(), self.model_id, {}, 1)


@pytest.fixture
def env(local_users):  # noqa: F811
    settings, _ = local_users
    world = World(settings)
    app = create_app(settings)
    app.state.extractor = CardModel()
    try:
        with TestClient(app) as client:
            yield world, Api(client), app
    finally:
        world.auth.cleanup()


def pending(api, user, fair) -> dict:
    return api("GET", f"/me/pending?exhibition_id={fair['id']}", user)


def test_a_voice_card_group_is_one_item_and_goes_to_one_customer(env):
    """两条记录、一件事；一次提交，两条都到同一位客户，整理一次。"""
    world, api, app = env
    a1 = world.a1
    fair = api.exhibition(a1)
    notes = notes_of(api, a1, fair["id"])["id"]
    group = str(uuid4())
    voice = api.message(a1, notes, "莱娜要 500 个", capture_kind="voice", capture_group_id=group)
    card = api.message(a1, notes, "Lena Vogt", capture_kind="card", capture_group_id=group)
    before = pending(api, a1, fair)
    assert {item["id"] for item in before["review"]} == {voice["id"], card["id"]}
    assert before["needs_action"] == 1
    assert api("GET", f"/exhibitions/{fair['id']}/summary", a1)["needs_action"] == 1
    assert all(item["suggested_customer"] is None for item in before["review"])

    lead_id = str(uuid4())
    records = [{"message_id": m["id"], "content": m["content"]} for m in (voice, card)]
    api("POST", REVIEW, a1, {"records": records, "target": "new", "lead_id": lead_id}, 202)
    api.drain()
    lead = api("GET", f"/leads/{lead_id}", a1)
    assert {m["capture_kind"] for m in lead["messages"]} == {"voice", "card"}
    assert {m["processing_state"] for m in lead["messages"]} == {"processed"}
    assert len(app.state.extractor.contents) == 1
    # 没确认之前，正式资料是空的。
    assert lead["confirmed_data"] is None and lead["draft"]["status"] == "pending"
    assert lead["draft"]["source_conflicts"] == [] and "card_facts" not in lead["draft"]


def test_the_late_half_suggests_the_same_customer_without_assigning(env):
    """建议只来自本人的同组记录；不自动分配；客户删了就没有建议。"""
    world, api, _ = env
    a1, a2 = world.a1, world.a2
    fair = api.exhibition(a1)
    notes = notes_of(api, a1, fair["id"])["id"]
    group = str(uuid4())
    voice = api.message(
        a1, notes, "Nordlicht|Lena Vogt", capture_kind="voice", capture_group_id=group
    )
    lead_id = uuid4()
    api.review(a1, voice, "new", lead_id)
    api.drain()
    card = api.message(a1, notes, "Lena Vogt", capture_kind="card", capture_group_id=group)
    other = api.message(a1, notes, "别的客户", capture_group_id=str(uuid4()))
    # 分组号由手机生成：同事碰巧（或故意）用同一个号，看不到别人的客户。
    foreign = api.message(a2, notes_of(api, a2, fair["id"])["id"], "a2 的", capture_group_id=group)
    review = {item["id"]: item for item in pending(api, a1, fair)["review"]}
    suggestion = review[card["id"]]["suggested_customer"]
    assert suggestion["lead_id"] == str(lead_id)
    assert (suggestion["company"], suggestion["contact_name"]) == ("Nordlicht", "Lena Vogt")
    assert suggestion["capture_kind"] == "voice" and suggestion["captured_at"]
    assert review[card["id"]]["resolution"] == "needs_selection"
    assert review[other["id"]]["suggested_customer"] is None
    theirs = {item["id"]: item for item in pending(api, a2, fair)["review"]}
    assert theirs[foreign["id"]]["suggested_customer"] is None
    assert len(api("GET", f"/leads/{lead_id}", a1)["messages"]) == 1

    api("DELETE", f"/leads/{lead_id}", a1, status=204)
    review = {item["id"]: item for item in pending(api, a1, fair)["review"]}
    assert review[card["id"]]["suggested_customer"] is None


def test_card_photo_is_checked_after_auth_and_never_stored(env):
    world, api, app = env
    a1, b1 = world.a1, world.b1

    class Recognizer:
        model_id = "card-test-only"
        calls = 0

        async def recognize(self, content, content_type):
            self.calls += 1
            assert content == PHOTO and content_type == "image/jpeg"
            return "Lena Vogt"

    recognizer = app.state.card_recognizer = Recognizer()
    fair = api.exhibition(a1)
    notes = notes_of(api, a1, fair["id"])["id"]
    path = f"/api/v1/conversations/{notes}/transient-card-recognition"
    admin = world.settings.migration_database_url.get_secret_value()
    before = table_row_counts(admin)

    def send(user=None, content=PHOTO, kind="image/jpeg"):
        headers = {**(user["headers"] if user else {}), "Content-Type": kind}
        return api.client.post(path, content=content, headers=headers)

    assert send().status_code == 401
    assert send(b1).status_code == 404
    assert send(a1, PHOTO + b"x" * MAX_CARD_IMAGE_BYTES).status_code == 413
    assert send(a1, b"not an image").status_code == 422
    assert send(a1, kind="image/png").status_code == 422
    assert recognizer.calls == 0
    ok = send(a1)
    assert ok.status_code == 200, ok.text
    assert ok.json()["original_text"] == "Lena Vogt"
    assert recognizer.calls == 1
    assert table_row_counts(admin) == before
