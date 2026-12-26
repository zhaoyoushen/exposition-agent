"""EA-SEC-03 守卫：Supabase Data API（/rest/v1、/graphql/v1）关闭。不需要数据库。

三组检查：
1. 仓库配置 ``supabase/config.toml`` 的 ``[api] enabled`` 是 false，集成测试栈的生成配置是 true，
   而且除项目名、端口外只有这一处不同——差异是有意的，不能悄悄漂移；
2. Data API 关闭后 ``supabase status`` 不给出 ``API_URL``，
   ``local_stack.supabase_status`` 仍能补出它；
3. ``scripts/check-data-api-off.py`` 只在每个回应都是已知的“已关闭”回应时才通过，
   “还开着”和“无法判断”都失败（用 httpx.MockTransport，不联网）。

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

# 2026-12-25 在 [api] enabled = false 的本地隔离栈上实际收到的回应（五个探测请求都相同）。
OFF = httpx.Response(503, json={"message": "name resolution failed"})
KEY = "sb_publishable_fake"


def run_check(
    answers: dict[str, httpx.Response], *, default: httpx.Response = OFF, auth: int = 200
) -> list[tuple[str, str]]:
    """用模拟回应运行检查，返回（结论，说明）列表。没列出的探测请求都回 ``default``。"""
    check = load_script("check-data-api-off.py")

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["apikey"] == KEY
        if request.url.path == "/auth/v1/settings":
            return httpx.Response(auth, json={})
        answer = answers.get(f"{request.method} {request.url.path}", default)
        return httpx.Response(answer.status_code, headers=answer.headers, content=answer.content)

    return check.find_problems("https://project.example.test", KEY, httpx.MockTransport(handler))


def test_check_passes_when_every_answer_is_the_known_off_answer():
    assert run_check({}) == []


@pytest.mark.parametrize(
    "request_line",
    [
        "GET /rest/v1/",
        "GET /rest/v1/alembic_version",
        "POST /rest/v1/rpc/ea_sec_03_probe",
        "GET /graphql/v1",
        "POST /graphql/v1",
    ],
)
def test_check_says_still_on_for_any_2xx(request_line):
    [(verdict, detail)] = run_check({request_line: httpx.Response(200, json=[])})
    assert verdict == "still on" and request_line in detail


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
def test_check_says_still_on_when_postgrest_answers(status, code):
    """数据库权限已撤销时，开着的 Data API 也不会回 2xx：靠 PostgREST 的错误码认出它还开着。"""
    answer = httpx.Response(status, json={"code": code, "message": "x"})
    [(verdict, detail)] = run_check({"GET /rest/v1/alembic_version": answer})
    assert verdict == "still on" and code in detail


UNKNOWN_ANSWERS = {
    "401 without a code": httpx.Response(401, json={"message": "Invalid API key"}),
    "403 without a code": httpx.Response(403, json={"message": "Forbidden"}),
    "301": httpx.Response(301, headers={"location": "https://elsewhere.example.test/"}),
    "307": httpx.Response(307, headers={"location": "/login"}),
    "304": httpx.Response(304),
    "HTML 502": httpx.Response(502, html="<html>Bad gateway</html>"),
    "HTML 503": httpx.Response(503, html="<html>name resolution failed</html>"),
    "empty 503": httpx.Response(503),
    "other JSON 503": httpx.Response(503, json={"message": "Service unavailable"}),
    "off body with another status": httpx.Response(500, json={"message": "name resolution failed"}),
    "off body with an extra field": httpx.Response(
        503, json={"message": "name resolution failed", "code": "not_found"}
    ),
    "unlisted 404": httpx.Response(404, json={"message": "no Route matched with those values"}),
    "lowercase code": httpx.Response(404, json={"code": "pgrst205", "message": "x"}),
    "numeric code": httpx.Response(401, json={"code": 42501, "message": "x"}),
    "nested code": httpx.Response(404, json={"error": {"code": "PGRST205"}}),
    "list body": httpx.Response(404, json=[{"code": "PGRST205"}]),
}


@pytest.mark.parametrize("answer", UNKNOWN_ANSWERS.values(), ids=UNKNOWN_ANSWERS.keys())
def test_check_cannot_tell_when_one_answer_is_unknown(answer):
    """其余四个都是已知的“已关闭”回应，只要有一个不认识，就不能说已关闭。"""
    [(verdict, detail)] = run_check({"GET /graphql/v1": answer})
    assert verdict == "cannot tell" and "GET /graphql/v1" in detail


def test_check_cannot_tell_with_a_wrong_key_while_the_data_api_is_on():
    """settings 不检查 key（错的 key 也回 200）；这里模拟网关对探测请求只回没有错误码的 401。"""
    problems = run_check({}, default=UNKNOWN_ANSWERS["401 without a code"])
    assert [verdict for verdict, _ in problems] == ["cannot tell"] * 5


@pytest.mark.parametrize("auth", [302, 401, 404, 503])
def test_check_cannot_tell_when_auth_does_not_answer(auth):
    [(verdict, detail)] = run_check({}, auth=auth)
    assert verdict == "cannot tell" and "/auth/v1/settings" in detail


def test_check_cannot_tell_when_the_project_cannot_be_reached():
    check = load_script("check-data-api-off.py")

    def unreachable(request):
        raise httpx.ConnectError("no route", request=request)

    problems = check.find_problems(
        "https://project.example.test", KEY, httpx.MockTransport(unreachable)
    )
    assert problems and {verdict for verdict, _ in problems} == {"cannot tell"}


def test_check_prints_status_and_300_characters_of_every_answer(capsys):
    """第一次在云端运行时靠这些输出判断；key 不打印。"""
    run_check({"GET /rest/v1/": httpx.Response(502, text="x" * 400)}, auth=404)
    lines = capsys.readouterr().out.splitlines()
    assert len(lines) == 6
    assert "GET /auth/v1/settings: HTTP 404" in lines[0]
    assert "GET /rest/v1/: HTTP 502" in lines[1] and lines[1].count("x") == 300
    assert all("HTTP 503" in line and "name resolution failed" in line for line in lines[2:])
    assert not any(KEY in line for line in lines)


@pytest.mark.parametrize(
    ("verdicts", "exit_code", "message"),
    [
        ([], 0, "OK: the Data API is off"),
        (["cannot tell"], 1, "FAIL: cannot tell"),
        (["cannot tell", "still on"], 1, "FAIL: the Data API is still on"),
    ],
)
def test_check_exit_code_and_message(verdicts, exit_code, message, monkeypatch, capsys):
    check = load_script("check-data-api-off.py")
    monkeypatch.setattr(check, "find_problems", lambda *args: [(v, "detail") for v in verdicts])
    assert check.main(["--url", "https://project.example.test", "--key", KEY]) == exit_code
    assert message in capsys.readouterr().out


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
