"""EA-SEC-07 行为证明：代理变量改不了请求的去向，只有 PROVIDER_HTTP_PROXY 能，而且只对供应商生效。

做法：启动真实 API 子进程，环境里 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY（大小写都有）全部指向一个
只监听 127.0.0.1 的假代理；Supabase Auth、Ollama 和供应商是同一台本地替身服务器。
假代理按“接受的连接数”计数，TLS 握手或读不懂的内容也算。不联网，不需要数据库。

- 设置为空：供应商地址是本地替身，全部请求成功，假代理 0 个连接；
- 设置为假代理：供应商地址是不存在的 ``https://provider.invalid``。请求只能以 CONNECT 到达假代理
  （假代理回 403），核对令牌和 Ollama 仍然直连。
"""

import json
import os
import re
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr, ValidationError

from app.modules.leads.application.card_contracts import CardFactsV1
from app.modules.leads.application.contracts import LeadFieldsV1
from app.shared.infrastructure.config import Settings
from app.shared.infrastructure.outbound import OutboundHttp, Purpose

RUNNER = Path(__file__).with_name("outbound_proxy_app.py")
USER_TOKEN, PUBLIC_KEY, PROVIDER_KEY = "user-token-abc", "publishable-abc", "provider-key-abc"
PROXY_USER, PROXY_PASSWORD = "proxyuser", "proxy-secret-abc"
SECRETS = (USER_TOKEN, PUBLIC_KEY, PROVIDER_KEY)
UNREACHABLE = "https://provider.invalid"
PROXY_VARIABLES = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY")


class Server(ThreadingHTTPServer):
    """记录接受的连接数、请求行和请求头。"""

    daemon_threads = True

    def __init__(self, handler):
        super().__init__(("127.0.0.1", 0), handler)
        self.connections = 0
        self.seen: list[tuple[str, dict]] = []

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_port}"

    def verify_request(self, request, client_address):
        self.connections += 1  # 在读取任何内容之前计数
        return True

    def handle_error(self, request, client_address):
        pass  # 对方中途断开（例如 TLS 握手失败）是预期情况


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status: int, body: dict):
        self.server.seen.append((self.requestline, dict(self.headers)))
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Decoy(Handler):
    """假代理：什么都不转发，一律 403。"""

    def refuse(self):
        self.reply(403, {})

    do_GET = do_POST = do_CONNECT = refuse


class Stub(Handler):
    """Supabase Auth、Ollama 和四个供应商接口的替身。"""

    def do_GET(self):
        self.reply(200, {"id": str(uuid4())})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length)
        self.headers.replace_header("Content-Length", "0")
        if "dashscope" in self.path:
            return self.reply(200, {"output": {"text": "转写文字"}})
        if "groq" in self.path:
            return self.reply(200, {"text": "转写文字"})
        fields = {**dict.fromkeys(LeadFieldsV1.model_fields), "contact_name": "John"}
        # 摘要的 schema 只有 content；四种请求的提示词和 schema 不同，用各自独有的字段名区分。
        if b"previous_summary" in body:
            fields = {"content": "摘要"}
        elif b"spoken_job_title" in body:
            card = dict.fromkeys(CardFactsV1.model_fields)
            card |= {"contact_name": "Lena Vogt", "emails": [], "phones": []}
            fields = {
                "card": card,
                "spoken_job_title": None,
                "target_markets": [],
                "same_fields": [],
            }
        elif b"paragraphs" in body:  # 跟进邮件（EA-10）
            fields = {"subject": "Hello", "paragraphs": ["Hi."], "used_fields": []}
        content = json.dumps(fields)
        if self.path == "/api/chat":
            return self.reply(
                200, {"message": {"content": content}, "done": True, "done_reason": "stop"}
            )
        return self.reply(
            200,
            {
                "id": "x",
                "system_fingerprint": None,
                "object": "chat.completion",
                "created": 1,
                "model": "stub",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": content},
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            },
        )


@contextmanager
def serving(handler):
    server = Server(handler)
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()


def proxy_environment(url: str) -> dict[str, str]:
    return {name: url for upper in PROXY_VARIABLES for name in (upper, upper.lower())}


#: (文字供应商, 转写供应商)：三种文字适配器各一次，两种云端转写都覆盖。
SCENARIOS = [
    (ai, stt, proxied)
    for ai, stt in (
        ("openrouter", "dashscope_fun_asr"),
        ("deepseek", "groq"),
        ("ollama", "dashscope_fun_asr"),
    )
    for proxied in (False, True)
]


def run_api(directory: Path, ai: str, stt: str, proxied: bool) -> dict:
    """启动一个 API 进程，依次核对令牌、提取、名片提取、摘要、写邮件、转写。

    返回各服务器看到的内容和进程输出。
    """
    steps = {}
    with serving(Stub) as stub, serving(Decoy) as decoy:
        with serving(Handler) as probe:  # 只为拿到一个空闲端口
            port = probe.server_port
        proxy = decoy.url.replace("//", f"//{PROXY_USER}:{PROXY_PASSWORD}@")
        environment = {k: v for k, v in os.environ.items() if k.upper() != "NO_PROXY"}
        environment |= proxy_environment(decoy.url) | {
            "APP_ENV": "test",
            "DATABASE_URL": "",
            "SUPABASE_URL": stub.url,
            "SUPABASE_PUBLISHABLE_KEY": PUBLIC_KEY,
            "AI_PROVIDER": ai,
            "STT_PROVIDER": stt,
            "OLLAMA_BASE_URL": stub.url,
            "EXTRACTION_MODEL": "stub",
            "SUMMARY_MODEL": "",
            "OPENROUTER_API_KEY": PROVIDER_KEY,
            "DEEPSEEK_API_KEY": PROVIDER_KEY,
            "DASHSCOPE_API_KEY": PROVIDER_KEY,
            "GROQ_API_KEY": PROVIDER_KEY,
            "PROVIDER_HTTP_PROXY": proxy if proxied else "",
            "PYTHONUTF8": "1",
        }
        log = directory / f"{ai}-{proxied}.log"
        target = UNREACHABLE if proxied else stub.url
        with log.open("w", encoding="utf-8") as output:
            process = subprocess.Popen(
                [sys.executable, str(RUNNER), str(port), target],
                env=environment,
                stdout=output,
                stderr=subprocess.STDOUT,
            )
        try:
            with httpx.Client(
                base_url=f"http://127.0.0.1:{port}", timeout=60, trust_env=False
            ) as api:
                deadline = time.monotonic() + 60
                while True:
                    try:
                        api.get("/api/v1/health").raise_for_status()
                        break
                    except httpx.TransportError:
                        text = log.read_text(encoding="utf-8")
                        assert process.poll() is None and time.monotonic() < deadline, text
                        time.sleep(0.1)
                for step, method, path in (
                    ("token", "GET", "/api/v1/me"),
                    ("extract", "POST", "/probe/extract"),
                    ("extract_card", "POST", "/probe/extract-card"),
                    ("summarize", "POST", "/probe/summarize"),
                    ("email", "POST", "/probe/email"),
                    ("transcribe", "POST", "/probe/transcribe"),
                ):
                    before = decoy.connections, len(decoy.seen), len(stub.seen)
                    response = api.request(
                        method, path, headers={"Authorization": f"Bearer {USER_TOKEN}"}
                    )
                    steps[step] = {
                        "status": response.status_code,
                        "body": response.json(),
                        "decoy_connections": decoy.connections - before[0],
                        "decoy": decoy.seen[before[1] :],
                        "stub": stub.seen[before[2] :],
                    }
        finally:
            process.terminate()
            process.wait(timeout=20)
        return {
            "steps": steps,
            "decoy_connections": decoy.connections,
            "log": log.read_text(encoding="utf-8"),
        }


@pytest.fixture(scope="module")
def runs(tmp_path_factory):
    """六个场景互不共享服务器和端口，同时启动以缩短时间。"""
    directory = tmp_path_factory.mktemp("outbound")
    with ThreadPoolExecutor(len(SCENARIOS)) as pool:
        futures = {s: pool.submit(run_api, directory, *s) for s in SCENARIOS}
    return {scenario: future.result() for scenario, future in futures.items()}


def assert_token_check_is_direct(run: dict):
    step = run["steps"]["token"]
    assert step["decoy_connections"] == 0
    [(line, headers)] = step["stub"]
    assert line.startswith("GET /auth/v1/user ")
    assert headers["Authorization"] == f"Bearer {USER_TOKEN}" and headers["apikey"] == PUBLIC_KEY
    # 令牌核对通过后才轮到数据库；这里没有配置数据库，所以是 503 而不是 401。
    assert step["status"] == 503


@pytest.mark.parametrize("scenario", [s for s in SCENARIOS if not s[2]], ids=lambda s: s[0])
def test_proxy_variables_alone_reach_no_proxy(runs, scenario):
    run = runs[scenario]
    assert run["decoy_connections"] == 0
    assert_token_check_is_direct(run)
    expected = {
        "extract": "John",
        "extract_card": "Lena Vogt",
        "summarize": "摘要",
        "email": "Hello",
        "transcribe": "转写文字",
    }
    for step, result in expected.items():
        assert run["steps"][step]["body"] == {"result": result}, run["log"]
        assert len(run["steps"][step]["stub"]) == 1


@pytest.mark.parametrize("scenario", [s for s in SCENARIOS if s[2]], ids=lambda s: s[0])
def test_provider_proxy_applies_to_providers_only(runs, scenario):
    run = runs[scenario]
    assert_token_check_is_direct(run)
    own_server = scenario[0] == "ollama"
    for step in ("extract", "extract_card", "summarize", "email", "transcribe"):
        seen = run["steps"][step]
        if own_server and step != "transcribe":
            assert seen["decoy_connections"] == 0
            assert seen["stub"][0][0].startswith("POST /api/chat ")
            assert "result" in seen["body"]
            continue
        assert seen["decoy_connections"] >= 1 and seen["stub"] == []
        assert "error" in seen["body"]
        for line, headers in seen["decoy"]:
            # HTTPS 供应商：代理只看到 CONNECT 主机名和它自己的凭证，看不到供应商密钥。
            assert line.startswith("CONNECT provider.invalid:443 ")
            assert headers["Proxy-Authorization"].startswith("Basic ")
            assert not any(secret in str(headers) for secret in SECRETS)


@pytest.mark.parametrize("scenario", SCENARIOS, ids=lambda s: f"{s[0]}-{'on' if s[2] else 'off'}")
def test_startup_log_says_on_or_off_and_never_the_url(runs, scenario):
    log = runs[scenario]["log"]
    provider = "on" if scenario[2] else "off"
    assert re.findall(r"outbound_http purpose=(\w+) proxy=(\w+)", log) == [
        ("auth", "off"),
        ("own_server", "off"),
        ("provider", provider),
    ]
    assert not any(value in log for value in (PROXY_USER, PROXY_PASSWORD, *SECRETS))


@pytest.fixture
def proxied_environment(monkeypatch):
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    with serving(Decoy) as decoy:
        for name, url in proxy_environment(decoy.url).items():
            monkeypatch.setenv(name, url)
        yield decoy


@pytest.mark.parametrize("scheme", ["http", "https"])
def test_decoy_catches_a_client_that_reads_the_environment(proxied_environment, scheme):
    """检查测试工具本身：默认的 httpx 客户端（trust_env=True）确实会连到假代理。"""
    with httpx.Client(transport=None, timeout=5) as client:
        try:
            client.get(f"{scheme}://provider.invalid/")
        except httpx.ProxyError:
            pass
    assert proxied_environment.connections == 1


@pytest.mark.parametrize("scheme", ["http", "https"])
@pytest.mark.parametrize("purpose", list(Purpose))
def test_factory_clients_connect_directly(proxied_environment, purpose, scheme):
    """三种用途、两种协议都直连；https 到明文替身会握手失败，但连接已经到了替身。"""
    with serving(Stub) as stub:
        with OutboundHttp().sync_client(purpose, timeout=5) as client:
            try:
                client.get(f"{scheme}://127.0.0.1:{stub.server_port}/")
            except httpx.TransportError:
                assert scheme == "https"
        assert stub.connections == 1
    assert proxied_environment.connections == 0


@pytest.mark.parametrize(
    "value",
    [
        "socks5://u:hidden-pw@proxy:1080",
        "proxy:8080",
        "http://",
        "http://u:hidden-pw@proxy:notaport",
        "http://u:hidden-pw@proxy:0",
        "http://u:hidden-pw@proxy:8080/path",
        "http://u:hidden-pw@proxy:8080?x=1",
        "http://u:hidden#pw@proxy:8080",
        "http://u:hidden-pw@pro xy:8080",
    ],
)
def test_invalid_proxy_url_fails_startup_without_showing_it(value):
    with pytest.raises(ValidationError) as caught:
        Settings(_env_file=None, provider_http_proxy=value)
    assert "PROVIDER_HTTP_PROXY" in str(caught.value)
    assert "hidden" not in str(caught.value) and value not in str(caught.value)


def test_valid_proxy_urls_and_empty_value():
    for value in ("http://proxy:8080", "https://u:p%40ss@proxy.example:8443", "http://[::1]:3128/"):
        settings = Settings(_env_file=None, provider_http_proxy=f" {value} ")
        assert settings.provider_http_proxy.get_secret_value() == value
        assert value not in repr(settings)
        OutboundHttp(settings.provider_http_proxy).sync_client(Purpose.PROVIDER, timeout=1).close()
    empty = Settings(_env_file=None, provider_http_proxy="  ").provider_http_proxy
    assert empty == SecretStr("")
