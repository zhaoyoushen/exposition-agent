"""EA-SEC-03 守卫：Supabase Data API（/rest/v1、/graphql/v1）关闭。不需要数据库。

三组检查：
1. 仓库配置 ``supabase/config.toml`` 的 ``[api] enabled`` 是 false，集成测试栈的生成配置是 true，
   而且除项目名、端口外只有这一处不同——差异是有意的，不能悄悄漂移；
2. Data API 关闭后 ``supabase status`` 不给出 ``API_URL``，
   ``local_stack.supabase_status`` 仍能补出它；
3. ``scripts/check-data-api-off.py`` 对“还开着”的各种回应都判失败
   （用 httpx.MockTransport，不联网）。

真实栈上的检查在 apps/web/tests/data-api-off.spec.ts（CI 的 e2e-invites 任务）。
"""

from __future__ import annotations

import base64
import importlib.util
import json
import tomllib
from pathlib import Path
from types import ModuleType, SimpleNamespace

import httpx
import pytest

REPO = Path(__file__).resolve().parents[2]
DB_URL = "postgresql://postgres:postgres@127.0.0.1:55922/postgres"


def load_script(name: str) -> ModuleType:
    """按路径加载 scripts/ 下带连字符的脚本（不能直接 import）。"""
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), REPO / f"scripts/{name}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ---- 1 配置


@pytest.fixture
def configs(tmp_path, monkeypatch) -> tuple[dict, dict]:
    """（仓库配置，集成测试栈的生成配置）；生成到临时目录，不动正在用的 .tools。"""
    runner = load_script("test-integration.py")
    monkeypatch.setattr(runner, "WORKDIR", tmp_path)
    runner.write_test_config(55300)
    return tuple(
        tomllib.loads((root / "supabase/config.toml").read_text(encoding="utf-8"))
        for root in (REPO, tmp_path)
    )


def flatten(value: dict, prefix: str = "") -> dict[str, object]:
    flat = {}
    for key, item in value.items():
        name = f"{prefix}{key}"
        flat.update(flatten(item, f"{name}.") if isinstance(item, dict) else {name: item})
    return flat


def test_repository_config_turns_the_data_api_off(configs):
    assert configs[0]["api"]["enabled"] is False


def test_integration_stack_config_keeps_the_data_api_on(configs):
    assert configs[1]["api"]["enabled"] is True


def test_integration_stack_config_differs_only_on_purpose(configs):
    repo, generated = (flatten(config) for config in configs)
    assert repo.keys() == generated.keys()
    different = {key for key in repo if repo[key] != generated[key]}
    assert {key for key in different if not key.endswith("port")} == {"project_id", "api.enabled"}


# ---- 2 supabase status 没有 API_URL


def fake_status(monkeypatch, status: dict) -> dict:
    import local_stack

    monkeypatch.setattr(
        local_stack.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout=json.dumps(status), stderr=""),
    )
    return local_stack.supabase_status()


def test_status_without_api_url_uses_the_gateway_of_the_storage_url(monkeypatch):
    """CLI 2.117.0 在 [api] enabled=false 时实际输出的形状：没有 API_URL、REST_URL、GRAPHQL_URL。"""
    storage = "http://127.0.0.1:55921/storage/v1/s3"
    status = fake_status(monkeypatch, {"DB_URL": DB_URL, "STORAGE_S3_URL": storage})
    assert status["API_URL"] == "http://127.0.0.1:55921"


def test_status_with_api_url_is_unchanged(monkeypatch):
    given = {
        "DB_URL": DB_URL,
        "API_URL": "http://127.0.0.1:55921",
        "STORAGE_S3_URL": "http://127.0.0.1:1/storage/v1/s3",
    }
    assert fake_status(monkeypatch, given) == given


def test_status_without_any_gateway_url_fails_clearly(monkeypatch):
    with pytest.raises(RuntimeError, match="API_URL"):
        fake_status(monkeypatch, {"DB_URL": DB_URL})


# ---- 3 检查命令

OFF = httpx.Response(503, json={"message": "name resolution failed"})


def run_check(answers: dict[str, httpx.Response], auth: int = 200) -> list[str]:
    """用模拟回应运行检查，返回问题列表。没列出的路径按“已关闭”回应。"""
    check = load_script("check-data-api-off.py")

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["apikey"] == "sb_publishable_fake"
        if request.url.path == "/auth/v1/settings":
            return httpx.Response(auth, json={})
        answer = answers.get(f"{request.method} {request.url.path}", OFF)
        return httpx.Response(answer.status_code, content=answer.content)

    return check.find_problems(
        "https://project.example.test", "sb_publishable_fake", httpx.MockTransport(handler)
    )


def test_check_passes_when_every_data_api_request_fails():
    assert run_check({}) == []


@pytest.mark.parametrize(
    "request_line",
    ["GET /rest/v1/", "GET /rest/v1/alembic_version", "GET /graphql/v1", "POST /graphql/v1"],
)
def test_check_fails_on_any_2xx(request_line):
    problems = run_check({request_line: httpx.Response(200, json=[])})
    assert len(problems) == 1 and request_line in problems[0]


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (401, "42501"),
        (404, "PGRST202"),
        (404, "PGRST205"),
        (406, "PGRST106"),
        (503, "PGRST002"),
        (400, "22P02"),
        (404, "42P01"),
    ],
)
def test_check_fails_when_postgrest_still_serves_a_schema(status, code):
    """数据库权限已撤销时，开着的 Data API 也不会回 2xx：靠 PostgREST 的错误码认出它还开着。"""
    answer = httpx.Response(status, json={"code": code, "message": "x"})
    problems = run_check({"GET /rest/v1/alembic_version": answer})
    assert len(problems) == 1 and code in problems[0]


@pytest.mark.parametrize("auth", [401, 404, 503])
def test_check_fails_when_the_url_or_key_is_wrong(auth):
    """地址或 key 错了，所有请求当然都不是 2xx；不能当作“已关闭”。"""
    assert any("/auth/v1/settings" in problem for problem in run_check({}, auth=auth))


def test_check_fails_when_the_project_cannot_be_reached():
    check = load_script("check-data-api-off.py")

    def unreachable(request):
        raise httpx.ConnectError("no route", request=request)

    problems = check.find_problems(
        "https://project.example.test", "sb_publishable_fake", httpx.MockTransport(unreachable)
    )
    assert problems


@pytest.mark.parametrize("code", ["503", "not_found", "", None, 42501])
def test_check_ignores_codes_that_are_not_from_postgrest(code):
    """网关自己的错误码不算“还开着”。"""
    assert run_check({"GET /rest/v1/": httpx.Response(503, json={"code": code})}) == []


def legacy_key(payload: object) -> str:
    """虚构的旧式 JWT key（签名是假的）；base64url 去掉填充，与真实 key 相同。"""
    parts = ({"alg": "HS256", "typ": "JWT"}, payload)
    encoded = [
        base64.urlsafe_b64encode(json.dumps(part).encode()).rstrip(b"=").decode() for part in parts
    ]
    return ".".join([*encoded, "fake-signature"])


@pytest.mark.parametrize(
    "key", ["sb_secret_fake", legacy_key({"role": "service_role", "iss": "supabase"})]
)
def test_check_refuses_a_secret_key(key, monkeypatch, capsys):
    """高权限 key 在发出任何请求之前就拒绝，也不回显。"""
    check = load_script("check-data-api-off.py")
    monkeypatch.setattr(check, "find_problems", lambda *args: pytest.fail("request was sent"))
    assert check.main(["--url", "https://project.example.test", "--key", key]) == 2
    assert key not in capsys.readouterr().out


@pytest.mark.parametrize(
    "key",
    ["sb_publishable_fake", legacy_key({"role": "anon"}), legacy_key(["x"]), "a.%%%.c", "a.YQ.c"],
)
def test_check_accepts_public_and_unreadable_keys(key, monkeypatch):
    """公开 key 放行；像 JWT 但解不开的也放行，由 /auth/v1/settings 那一步判断对不对。"""
    check = load_script("check-data-api-off.py")
    monkeypatch.setattr(check, "find_problems", lambda *args: [])
    assert check.main(["--url", "https://project.example.test", "--key", key]) == 0
