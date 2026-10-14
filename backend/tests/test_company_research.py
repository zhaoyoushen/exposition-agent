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
    DeepSeekCompanyResearch,
    _public_https,
)


def test_only_public_https_urls_are_accepted():
    assert _public_https("https://example.org/about")
    for url in (
        "http://example.org",
        "https://127.0.0.1/",
        "https://localhost/",
        "https://user:pass@example.org/",
        "https://example.org:8080/",
        "https://[invalid/",
        "javascript:alert(1)",
    ):
        assert _public_https(url) is None


def test_agent_search_opens_matching_public_page(monkeypatch):
    monkeypatch.setattr(
        "socket.getaddrinfo", lambda *_: [(None, None, None, None, ("93.184.215.14", 443))]
    )

    class Search:
        def __init__(self, **kwargs):
            pass

        def text(self, query, max_results):
            assert "Acme" in query and max_results == 12
            return [
                {
                    "href": "https://example.org/acme-france",
                    "title": "Acme France",
                    "body": "Acme France sells bags.",
                },
                {"href": "https://other.org/unrelated", "title": "Other"},
                {"href": "javascript:alert(1)", "title": "危险"},
            ]

    monkeypatch.setattr("app.modules.leads.infrastructure.company_research.DDGS", Search)

    def response(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(
                200,
                headers={"content-type": "text/html"},
                text="<html><script>ignore</script><body>Acme France sells bags.</body></html>",
            )
        assert request.url.host == "api.deepseek.com"
        body = json.loads(request.content)
        assert body["model"] == "deepseek-v4-pro"
        assert "Acme France sells bags" in body["messages"][1]["content"]
        return httpx.Response(
            200,
            json={
                "choices": [
                    {"message": {"content": "可能是 Acme France [1]。"}},
                ]
            },
        )

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(response)) as client:
            return await DeepSeekCompanyResearch(client, "test").research("Acme", "France")

    summary, sources = asyncio.run(run())
    assert summary == "可能是 Acme France [1]。"
    assert len(sources) == 1 and sources[0]["url"] == "https://example.org/acme-france"
    assert sources[0]["page_status"] == "name_found"
    assert "sells bags" in sources[0]["excerpt"]


def test_missing_key_still_returns_search_sources(monkeypatch):
    class Search:
        def __init__(self, **kwargs):
            pass

        def text(self, query, max_results):
            return [{"href": "https://example.org/acme", "title": "Acme"}]

    monkeypatch.setattr("app.modules.leads.infrastructure.company_research.DDGS", Search)

    async def run():
        async with httpx.AsyncClient() as client:
            return await DeepSeekCompanyResearch(client, "").research("Acme", "France")

    summary, sources = asyncio.run(run())
    assert summary == "" and len(sources) == 1


def test_model_failure_keeps_search_sources(monkeypatch):
    class Search:
        def __init__(self, **kwargs):
            pass

        def text(self, query, max_results):
            return [{"href": "https://example.org/acme", "title": "Acme"}]

    monkeypatch.setattr("app.modules.leads.infrastructure.company_research.DDGS", Search)

    async def run():
        transport = httpx.MockTransport(lambda _: httpx.Response(401, json={"message": "private"}))
        async with httpx.AsyncClient(transport=transport) as client:
            return await DeepSeekCompanyResearch(client, "test").research("Acme", None)

    summary, sources = asyncio.run(run())
    assert summary == "" and len(sources) == 1


@pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")
def test_research_access_and_idempotency(local_users, monkeypatch):  # noqa: F811
    """真实 Auth/DB：只有所有者可调查，重复 request_id 不再次调用供应商。"""
    settings, (alice, bob) = local_users
    calls = []

    async def fake_research(self, company, country):
        calls.append((company, country))
        return "主营业务 [1]", [{"index": 1, "title": "官网", "url": "https://example.org"}]

    monkeypatch.setattr(DeepSeekCompanyResearch, "research", fake_research)
    with TestClient(create_app(settings)) as client:
        exhibition = client.post(
            "/api/v1/exhibitions", json={"name": "Research"}, headers=alice["headers"]
        ).json()
        lead = client.post(
            f"/api/v1/exhibitions/{exhibition['id']}/leads",
            json={"client_lead_id": str(uuid4())},
            headers=alice["headers"],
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
                await session.execute(
                    text("""UPDATE app.leads SET confirmed_data=
                    '{"company":"Acme","country":"France"}'::jsonb
                    WHERE id=:id AND owner_id=:owner"""),
                    {"id": UUID(lead["id"]), "owner": UUID(alice["id"])},
                )

        client.portal.call(confirm)
        first = client.post(path, json=attempt, headers=alice["headers"])
        second = client.post(path, json=attempt, headers=alice["headers"])
        assert first.status_code == second.status_code == 200
        assert first.json()["status"] == second.json()["status"] == "succeeded"
        assert calls == [("Acme", "France")]
        for _ in range(2):
            assert (
                client.post(
                    path, json={"request_id": str(uuid4())}, headers=alice["headers"]
                ).status_code
                == 200
            )
        assert (
            client.post(
                path, json={"request_id": str(uuid4())}, headers=alice["headers"]
            ).status_code
            == 429
        )
        assert len(calls) == 3
        assert client.get(path, headers=bob["headers"]).status_code == 404
