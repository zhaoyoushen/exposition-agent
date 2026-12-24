"""QA EA-QA-23：带 NUL（U+0000）的文字不再 500，去掉 NUL 后照常保存（真实 PostgreSQL）。

每个 QA 列出的接口发一个含 NUL 的值（能嵌套的放在嵌套里），断言请求成功、库里存的值没有 NUL；
另外核对服务器自己写的文字（模型输出、提示名单、绕过 HTTP 的写入）和安全网（数据异常 → 422）。
数据都是虚构的。
"""

import os
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from team_support import Api, World, as_admin
from test_lead_contracts import sample_fields
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionResult, LeadFieldsV1
from app.modules.leads.application.service import LeadService
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork
from app.shared.domain.errors import InvalidText

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")

NUL = "\u0000"


class NulModel:
    """v2 替身：模型输出的字段和客户名单里都带 NUL（服务器自己写库的文字）。"""

    model_id = "nul-test-only"
    prompt_version = "lead-extraction-v2"

    async def extract(self, source):
        fields = {**sample_fields(), "company": f"Nord{NUL}licht", "notes": f"模型{NUL}输出"}
        customers = ({"name": f"Anna{NUL}", "detail": "波兰"}, {"name": "Piotr", "detail": None})
        changed = tuple(LeadFieldsV1.model_fields) if source.baseline is not None else None
        return ExtractionResult(
            LeadFieldsV1.model_validate(fields), self.model_id, {}, 1, changed, customers
        )


@pytest.fixture
def env(local_users):  # noqa: F811
    settings, _ = local_users
    world = World(settings)
    app = create_app(settings)
    app.state.extractor = NulModel()
    try:
        with TestClient(app) as client:
            yield world, Api(client), app
    finally:
        world.auth.cleanup()


def no_nul(value) -> bool:
    return NUL not in repr(value) and "\\x00" not in repr(value)


def test_every_listed_endpoint_accepts_nul_and_stores_without_it(env):
    world, api, _ = env
    a2 = world.a2
    # 新建展会的名称。
    fair = api("POST", "/exhibitions", a2, {"name": f"春季{NUL}家居展"}, 201)
    assert fair["name"] == "春季家居展"
    # 个人资料的姓名。
    profile = api("PATCH", "/profile", a2, {"name": f"王{NUL}小雨"})
    assert profile["name"] == "王小雨"
    # 客户记录（补充给客户）。
    lead = api.lead(a2, fair["id"])
    record = api.message(a2, lead["conversation_id"], f"John{NUL} 需要 500 个\n第二行\u2028")
    assert record["content"] == "John 需要 500 个\n第二行\u2028"
    api.process(a2, record["id"])
    # 随手记（展会笔记）。
    notes = api("GET", f"/exhibitions/{fair['id']}/conversation", a2)
    note = api.message(a2, notes["id"], f"展会{NUL}笔记")
    assert note["content"] == "展会笔记"
    # 存草稿：嵌套在 fields 里。
    draft = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    fields = {**draft["candidate_data"], "company": f"Hemma{NUL} AB", "notes": f"a{NUL}\tb"}
    saved = api(
        "PATCH",
        f"/lead-drafts/{draft['id']}",
        a2,
        {"revision": draft["revision"], "fields": fields},
    )
    assert saved["candidate_data"]["company"] == "Hemma AB"
    assert saved["candidate_data"]["notes"] == "a\tb"
    # 客户搜索的查询参数。
    response = api.client.get(
        f"/api/v1/exhibitions/{fair['id']}/leads",
        params={"q": f"Hem{NUL}ma"},
        headers=a2["headers"],
    )
    assert response.status_code == 200, response.text
    assert [item["id"] for item in response.json()["items"]] == [lead["id"]]

    with as_admin(world.settings) as conn:
        rows = {
            "exhibition": conn.execute(
                "SELECT name FROM app.exhibitions WHERE id = %s", [fair["id"]]
            ).fetchone(),
            "messages": conn.execute(
                "SELECT content, original_content FROM app.messages WHERE id IN (%s, %s)",
                [record["id"], note["id"]],
            ).fetchall(),
            "draft": conn.execute(
                "SELECT candidate_data FROM app.lead_drafts WHERE id = %s", [draft["id"]]
            ).fetchone(),
        }
    assert no_nul(rows)


def test_server_written_text_is_stored_without_nul(env):
    """模型输出（草稿字段、AI 原值、多位客户名单）和绕过 HTTP 的写入都不带 NUL 进库。"""
    world, api, app = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead = api.lead(a2, fair["id"])
    record = api.message(a2, lead["conversation_id"], "Anna 和 Piotr 两位客户")
    api.process(a2, record["id"])
    draft = api("GET", f"/leads/{lead['id']}", a2)["draft"]
    assert draft["candidate_data"]["company"] == "Nordlicht"
    assert draft["ai_candidate_data"]["notes"] == "模型输出"
    assert draft["split_prompt"]["mentions"][0]["name"] == "Anna"

    # 不经过 HTTP 的写入（服务层直接调用）：写库前的参数清洗兜底。
    service = LeadService(SqlLeadUnitOfWork(app.state.session_factory, UUID(a2["id"])), NulModel())

    async def direct():
        return await service.submit(lead["conversation_id"], uuid4(), f"直接{NUL}写入")

    message = api.client.portal.call(direct)
    assert message["content"] == "直接写入"
    with as_admin(world.settings) as conn:
        stored = conn.execute(
            """SELECT d.candidate_data, d.ai_candidate_data, p.mentions
               FROM app.lead_drafts d JOIN app.split_prompts p ON p.lead_id = d.lead_id
               WHERE d.id = %s""",
            [draft["id"]],
        ).fetchone()
    assert no_nul(stored)


def test_database_data_errors_become_invalid_text(env):
    """安全网：真的让数据库报数据异常（jsonb 不接受 \\u0000 转义），得到 InvalidText 而不是 500。"""
    world, api, app = env
    unit = SqlLeadUnitOfWork(app.state.session_factory, UUID(world.a2["id"]))

    async def bad_json():
        async with unit() as repo:
            await repo.rows("SELECT CAST(:value AS jsonb) AS v", value='{"a": "\\u0000"}')

    with pytest.raises(InvalidText):
        api.client.portal.call(bad_json)


def test_lone_surrogate_with_nul_is_a_clear_rejection_not_500(env):
    """架构师 2026-12-24：NUL 加单独的代理项（"a\\u0000b\\ud800"）。过滤器原样放行这段请求体；
    数据库不能保存单独的代理项，结果必须是明确的拒绝（422、不可重试），不能是可重试的 500。"""
    world, api, _ = env
    a2 = world.a2
    fair = api.exhibition(a2)
    lead = api.lead(a2, fair["id"])
    response = api.client.post(
        f"/api/v1/conversations/{lead['conversation_id']}/messages",
        content=(f'{{"client_message_id": "{uuid4()}", "content": "a\\u0000b\\ud800"}}').encode(),
        headers={**a2["headers"], "content-type": "application/json"},
    )
    assert response.status_code == 422, response.text
    assert response.json()["error"]["retryable"] is False
