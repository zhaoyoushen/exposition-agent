"""公司调查来源边界和真实数据库归属验证。"""

import asyncio
import json
import os
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from test_workspace_integration import local_users  # noqa: F401

from app.main import create_app
from app.modules.leads.infrastructure.company_research import (
    DashScopeCompanyResearch,
    ResearchUnavailable,
    verified_summary,
)


def test_only_known_citations_are_shown():
    sources = [{"index": 2, "url": "https://example.org", "title": "Example"}]
    assert verified_summary("有据 [2]\n无据\n错误引用 [8]", sources) == "有据 [2]"


def test_research_requires_real_search_sources():
    def response(request: httpx.Request) -> httpx.Response:
        assert request.url.host == "dashscope.aliyuncs.com"
        body = json.loads(request.content)
        assert body["parameters"]["enable_search"] is True
        assert body["parameters"]["search_options"]["forced_search"] is True
        return httpx.Response(200, json={
            "output": {
                "choices": [{"message": {"content": "公开信息 [1]\n无来源推断"}}],
                "search_info": {"search_results": [
                    {"index": 1, "url": "https://example.org/about", "title": "官网"},
                    {"index": 2, "url": "javascript:alert(1)", "title": "危险"},
                ]},
            },
        })

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(response)) as client:
            return await DashScopeCompanyResearch(client, "test").research("Acme", "France")

    summary, sources = asyncio.run(run())
    assert summary == "公开信息 [1]"
    assert len(sources) == 1 and sources[0]["url"] == "https://example.org/about"


def test_missing_key_fails_without_request():
    async def run():
        async with httpx.AsyncClient() as client:
            await DashScopeCompanyResearch(client, "").research("Acme", "France")

    with pytest.raises(ResearchUnavailable):
        asyncio.run(run())


@pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")
def test_research_access_and_idempotency(local_users, monkeypatch):  # noqa: F811
    """真实 Auth/DB：只有所有者可调查，重复 request_id 不再次调用供应商。"""
    settings, (alice, bob) = local_users
    calls = []

    async def fake_research(self, company, country):
        calls.append((company, country))
        return "主营业务 [1]", [{"index": 1, "title": "官网", "url": "https://example.org"}]

    monkeypatch.setattr(DashScopeCompanyResearch, "research", fake_research)
    with TestClient(create_app(settings)) as client:
        exhibition = client.post(
            "/api/v1/exhibitions", json={"name": "Research"}, headers=alice["headers"]
        ).json()
        lead = client.post(
            f"/api/v1/exhibitions/{exhibition['id']}/leads",
            json={"client_lead_id": str(uuid4())}, headers=alice["headers"],
        ).json()
        path = f"/api/v1/leads/{lead['id']}/company-research"
        assert client.get(path, headers=bob["headers"]).status_code == 404
        attempt = {"request_id": str(uuid4())}
        assert client.post(path, json=attempt, headers=alice["headers"]).status_code == 409
        # 直接写入已确认的最小数据，仅用于验证本功能的前置条件和事务。
        async def confirm():
            async with client.app.state.session_factory() as session, session.begin():
                await session.execute(
                    text("SELECT set_config('app.user_id',:id,true)"), {"id": alice["id"]}
                )
                await session.execute(text("""UPDATE app.leads SET confirmed_data=
                    '{"company":"Acme","country":"France"}'::jsonb
                    WHERE id=:id AND owner_id=:owner"""),
                    {"id": UUID(lead["id"]), "owner": UUID(alice["id"])})

        client.portal.call(confirm)
        first = client.post(path, json=attempt, headers=alice["headers"])
        second = client.post(path, json=attempt, headers=alice["headers"])
        assert first.status_code == second.status_code == 200
        assert first.json()["status"] == second.json()["status"] == "succeeded"
        assert calls == [("Acme", "France")]
        for _ in range(2):
            assert client.post(path, json={"request_id": str(uuid4())},
                               headers=alice["headers"]).status_code == 200
        assert client.post(path, json={"request_id": str(uuid4())},
                           headers=alice["headers"]).status_code == 429
        assert len(calls) == 3
        assert client.get(path, headers=bob["headers"]).status_code == 404
