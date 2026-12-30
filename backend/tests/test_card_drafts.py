"""EA-09 名片和草稿（tb0012）：真实 PostgreSQL，模型是替身。

- 名片和口述一起整理：默认值、冲突项写进草稿；没确认之前正式资料和导出里没有；
- 每条新建草稿的路径都带上 ``card_facts``：整理完成、手工草稿、删除记录后的重建；
- 两列只随 INSERT 写入，类型由 CHECK 保证，读到不合格的值返回 409。
"""

from __future__ import annotations

import io
import os
from uuid import uuid4

import psycopg
import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from submission_ids import REVIEW
from team_support import Api, World, as_admin
from test_ea07_pending import notes_of
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.card_contracts import CardExtractionResult
from app.modules.leads.application.card_merge import CardFacts, SpokenExtras
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")

CARD_NAME, SPOKEN_NAME = "Lena Vogt", "Lena Vogd"


class Models:
    """口述总说 Lena Vogd，名片总是 Lena Vogt。"""

    model_id, prompt_version = "ea09-test-only", "lead-extraction-v1"

    async def extract(self, source):
        fields = {**sample_fields(), "contact_name": SPOKEN_NAME, "company": "Nordlicht"}
        changed = tuple(LeadFieldsV1.model_fields) if source.baseline is not None else None
        return ExtractionResult(LeadFieldsV1.model_validate(fields), self.model_id, {}, 1, changed)

    async def extract_card(self, source):
        facts = CardFacts(contact_name=CARD_NAME, company="Nordlicht")
        return CardExtractionResult(facts, SpokenExtras(), frozenset(), self.model_id, {}, 1)


@pytest.fixture
def env(local_users):  # noqa: F811
    settings, _ = local_users
    world = World(settings)
    app = create_app(settings)
    app.state.extractor = Models()
    try:
        with TestClient(app) as client:
            yield world, Api(client)
    finally:
        world.auth.cleanup()


def card_lead(world, api) -> tuple[dict, str]:
    """一位新客户：一段录音和一张名片一起整理。"""
    a1 = world.a1
    fair = api.exhibition(a1)
    notes = notes_of(api, a1, fair["id"])["id"]
    group = str(uuid4())
    records = [
        api.message(a1, notes, text, capture_kind=kind, capture_group_id=group)
        for text, kind in ((f"{SPOKEN_NAME} 要 500 个", "voice"), (CARD_NAME, "card"))
    ]
    lead_id = str(uuid4())
    body = {
        "records": [{"message_id": m["id"], "content": m["content"]} for m in records],
        "target": "new",
        "lead_id": lead_id,
    }
    api("POST", REVIEW, a1, body, 202)
    api.drain()
    return fair, lead_id


def stored(world, lead_id) -> list[dict]:
    with world.sql(world.a1) as conn:
        return conn.execute(
            "SELECT id, status, card_facts, source_conflicts FROM app.lead_drafts "
            "WHERE lead_id=%s ORDER BY created_at",
            [lead_id],
        ).fetchall()


def confirm(api, user, lead_id):
    draft = api("GET", f"/leads/{lead_id}", user)["draft"]
    body = {"revision": draft["revision"], "base_version": draft["base_version"]}
    return api("POST", f"/lead-drafts/{draft['id']}/confirm", user, body)


def test_card_wins_and_nothing_is_official_before_confirmation(env):
    world, api = env
    a1 = world.a1
    fair, lead_id = card_lead(world, api)
    lead = api("GET", f"/leads/{lead_id}", a1)
    assert lead["confirmed_data"] is None
    assert lead["draft"]["candidate_data"]["contact_name"] == CARD_NAME
    assert lead["draft"]["source_conflicts"] == [
        {
            "field": "contact_name",
            "target": "contact_name",
            "card": CARD_NAME,
            "spoken": SPOKEN_NAME,
            "default": "card",
        }
    ]
    assert "card_facts" not in lead["draft"]
    export = f"/exhibitions/{fair['id']}/export.xlsx"

    def exported() -> str:
        sheet = load_workbook(io.BytesIO(api("GET", export, a1))).active
        return "\n".join(str(cell) for row in sheet.iter_rows(values_only=True) for cell in row)

    assert CARD_NAME not in exported() and SPOKEN_NAME not in exported()
    confirm(api, a1, lead_id)
    assert CARD_NAME in exported()


def test_a_later_recording_cannot_silently_replace_the_card(env):
    """确认之后再补一段口述：新草稿带着名片的值，仍以名片为准并提示。"""
    world, api = env
    _, lead_id = card_lead(world, api)
    confirm(api, world.a1, lead_id)
    lead = api("GET", f"/leads/{lead_id}", world.a1)
    api.message(world.a1, lead["conversation_id"], "再补一句", capture_kind="voice")
    api.drain()
    draft = api("GET", f"/leads/{lead_id}", world.a1)["draft"]
    assert draft["candidate_data"]["contact_name"] == CARD_NAME
    assert [item["field"] for item in draft["source_conflicts"]] == ["contact_name"]
    assert all(row["card_facts"]["contact_name"] == CARD_NAME for row in stored(world, lead_id))


def test_a_manual_draft_keeps_the_card_facts(env):
    world, api = env
    _, lead_id = card_lead(world, api)
    confirm(api, world.a1, lead_id)
    version = api("GET", f"/leads/{lead_id}", world.a1)["version"]
    api("POST", f"/leads/{lead_id}/drafts", world.a1, {"base_version": version})
    rows = stored(world, lead_id)
    assert rows[-1]["status"] == "pending"
    assert rows[-1]["card_facts"] == rows[0]["card_facts"]


def test_rebuilding_after_a_deleted_recording_keeps_the_card(env):
    world, api = env
    _, lead_id = card_lead(world, api)
    messages = api("GET", f"/leads/{lead_id}", world.a1)["messages"]
    voice = next(m for m in messages if m["capture_kind"] == "voice")
    api("DELETE", f"/lead-messages/{voice['id']}", world.a1, status=204)
    api.drain()
    draft = api("GET", f"/leads/{lead_id}", world.a1)["draft"]
    assert draft["candidate_data"]["contact_name"] == CARD_NAME
    assert draft["source_conflicts"] == []
    assert stored(world, lead_id)[-1]["card_facts"]["contact_name"] == CARD_NAME


def test_deleting_the_card_of_an_unconfirmed_customer_leaves_nothing_behind(env):
    """名片记录删掉后，用剩下的录音重建：没有名片的值，也没有冲突项。"""
    world, api = env
    _, lead_id = card_lead(world, api)
    before = stored(world, lead_id)
    assert len(before) == 1 and before[0]["card_facts"] and before[0]["source_conflicts"]
    messages = api("GET", f"/leads/{lead_id}", world.a1)["messages"]
    card = next(m for m in messages if m["capture_kind"] == "card")
    api("DELETE", f"/lead-messages/{card['id']}", world.a1, status=204)
    api.drain()
    lead = api("GET", f"/leads/{lead_id}", world.a1)
    assert [m["capture_kind"] for m in lead["messages"]] == ["voice"]
    assert lead["draft"]["candidate_data"]["contact_name"] == SPOKEN_NAME
    assert lead["draft"]["source_conflicts"] == []
    rebuilt = next(row for row in stored(world, lead_id) if row["status"] == "pending")
    assert rebuilt["id"] != before[0]["id"]
    assert rebuilt["card_facts"] is None and rebuilt["source_conflicts"] is None


def test_the_two_columns_are_insert_only_and_validated(env):
    world, api = env
    _, lead_id = card_lead(world, api)
    for column in ("card_facts", "source_conflicts"):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            with world.sql(world.a1) as conn:
                conn.execute(
                    f"UPDATE app.lead_drafts SET {column} = NULL WHERE lead_id=%s", [lead_id]
                )
    for column, wrong in (("card_facts", "[]"), ("source_conflicts", "{}")):
        with pytest.raises(psycopg.errors.CheckViolation):
            with as_admin(world.settings) as conn:
                conn.execute(
                    f"UPDATE app.lead_drafts SET {column} = %s WHERE lead_id=%s", [wrong, lead_id]
                )
    with as_admin(world.settings) as conn:
        conn.execute(
            "UPDATE app.lead_drafts SET source_conflicts = '[{\"field\": 1}]' WHERE lead_id=%s",
            [lead_id],
        )
    error = api("GET", f"/leads/{lead_id}", world.a1, status=409)
    assert error["error"]["code"] == "STORED_DATA_INVALID"
