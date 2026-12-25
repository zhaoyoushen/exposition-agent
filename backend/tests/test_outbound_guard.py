"""EA-SEC-07 守卫：``backend/src`` 里只有 ``shared/infrastructure/outbound.py`` 能构造 HTTP 客户端。

用语法树检查，不是文本搜索：注释、文档字符串和类型标注里的 ``httpx.AsyncClient`` 不算。
下一个适配器（邮件、名片识别）自己写 ``httpx.AsyncClient()`` 时，这个测试会失败并给出文件和行号。

- 用到 httpx 的客户端、传输层或快捷函数（含别名、``from httpx import``、赋值给变量、继承）；
- 导入 requests、aiohttp、urllib3、httpx2、``urllib.request`` 或 ``http.client``；
- ``OpenRouter(...)`` 没有同时传 ``client=`` 和 ``async_client=``，``ChatOpenRouter(...)`` 没有传
  ``client=``：缺了 SDK 会自己建一个读代理变量的客户端；
- 导入 ``UNREVIEWED_SDKS`` 里的供应商 SDK。

它挡的是无意中写回老写法，不是安全边界：``getattr``、``importlib`` 和 ``subprocess`` 调 curl 不追。
另外检查 Compose 文件没有让 Next.js 读代理变量；apps/web 的同类检查在
``apps/web/src/lib/proxy-env.test.ts``，这样只改前端时也会运行。
"""

import ast
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "backend/src"
FACTORY = SOURCE / "app/shared/infrastructure/outbound.py"

HTTPX_BUILDERS = {
    *("Client", "AsyncClient", "HTTPTransport", "AsyncHTTPTransport"),
    *("get", "post", "put", "patch", "delete", "head", "options", "request", "stream"),
}
BANNED_MODULES = ("requests", "aiohttp", "urllib3", "httpx2", "urllib.request", "http.client")
#: 还没有核对过的供应商 SDK：它们会自己建读代理变量的客户端，上面的检查看不见，所以导入就失败。
#: 要用其中一个：先查清它怎样接收我们工厂构造的 HTTP 客户端，把构造函数和必传参数写进 SDK_CLIENTS，
#: 再从这里删除，并在 test_outbound_proxy.py 里用假代理证明。
UNREVIEWED_SDKS = (
    *("openai", "langchain_openai", "dashscope", "groq", "langchain_groq"),
    *("ollama", "langchain_ollama", "langchain_deepseek", "langchain_community"),
    *("anthropic", "langchain_anthropic", "litellm"),
)
SDK_CLIENTS = {"OpenRouter": {"client", "async_client"}, "ChatOpenRouter": {"client"}}


def banned(module: str) -> bool:
    names = (*BANNED_MODULES, *UNREVIEWED_SDKS)
    return any(module == name or module.startswith(f"{name}.") for name in names)


def annotation_nodes(tree: ast.AST) -> set[int]:
    """类型标注里的节点：写 ``client: httpx.AsyncClient`` 不会构造客户端。"""
    found: set[int] = set()
    for node in ast.walk(tree):
        for name in ("annotation", "returns"):
            part = getattr(node, name, None)
            if isinstance(part, ast.AST):
                found.update(id(child) for child in ast.walk(part))
    return found


def root_name(node: ast.AST) -> str | None:
    while isinstance(node, ast.Attribute):
        node = node.value
    return node.id if isinstance(node, ast.Name) else None


def problems(source: str) -> list[tuple[int, str]]:
    """返回 (行号, 说明)。"""
    tree = ast.parse(source)
    skipped = annotation_nodes(tree)
    aliases, sdk_names = set(), {name: name for name in SDK_CLIENTS}
    found: list[tuple[int, str]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if banned(alias.name):
                    found.append((node.lineno, f"import {alias.name}"))
                if alias.name.split(".")[0] == "httpx":
                    aliases.add(alias.asname or "httpx")
        elif isinstance(node, ast.ImportFrom) and not node.level:  # 相对导入是本项目的模块
            module = node.module or ""
            for alias in node.names:
                if banned(module) or banned(f"{module}.{alias.name}"):
                    found.append((node.lineno, f"from {module} import {alias.name}"))
                if module.split(".")[0] == "httpx" and alias.name in {*HTTPX_BUILDERS, "*"}:
                    found.append((node.lineno, f"from httpx import {alias.name}"))
                if alias.name in SDK_CLIENTS:
                    sdk_names[alias.asname or alias.name] = alias.name
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Attribute)
            and id(node) not in skipped
            and node.attr in HTTPX_BUILDERS
            and root_name(node) in aliases
        ):
            found.append((node.lineno, f"httpx.{node.attr}"))
        if isinstance(node, ast.Call):
            func = node.func
            name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", "")
            sdk = sdk_names.get(name)
            passed = {
                keyword.arg
                for keyword in node.keywords
                if not (isinstance(keyword.value, ast.Constant) and keyword.value.value is None)
            }
            if sdk and not SDK_CLIENTS[sdk] <= passed:
                found.append((node.lineno, f"{sdk}(...) without {sorted(SDK_CLIENTS[sdk])}"))
    return found


def test_only_the_factory_builds_http_clients():
    files = sorted(SOURCE.rglob("*.py"))
    assert FACTORY in files and len(files) > 40
    found = [
        f"{path.relative_to(ROOT).as_posix()}:{line}: {text}"
        for path in files
        if path != FACTORY
        for line, text in problems(path.read_text(encoding="utf-8"))
    ]
    assert found == [], "HTTP 客户端必须由 app.shared.infrastructure.outbound 构造：\n" + "\n".join(
        found
    )


def test_every_client_in_the_factory_ignores_the_environment():
    calls = [
        node
        for node in ast.walk(ast.parse(FACTORY.read_text(encoding="utf-8")))
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr in HTTPX_BUILDERS
        and root_name(node.func) == "httpx"
    ]
    assert len(calls) == 2
    for call in calls:
        keywords = {keyword.arg: keyword.value for keyword in call.keywords}
        assert isinstance(keywords["trust_env"], ast.Constant)
        assert keywords["trust_env"].value is False


@pytest.mark.parametrize(
    "source",
    [
        "import httpx\nhttpx.AsyncClient(trust_env=False)",
        "import httpx\nhttpx.Client()",
        "import httpx as h\nh.get(url)",
        "import httpx\nmake = httpx.AsyncClient\nmake()",
        "import httpx\nclass Mine(httpx.AsyncClient): pass",
        "import httpx\nhttpx._client.AsyncClient()",
        "from httpx import AsyncClient",
        "from httpx import AsyncClient as C",
        "from httpx import *",
        "import requests",
        "import aiohttp",
        "import urllib.request",
        "import urllib.request as r",
        "from urllib import request",
        "from urllib.request import urlopen",
        "from http import client",
        "def f():\n    import requests",
        "from openrouter import OpenRouter\nOpenRouter(api_key=k)",
        "from openrouter import OpenRouter as O\nO(api_key=k, client=c)",
        "import openrouter\nopenrouter.OpenRouter(client=c, async_client=None)",
        "ChatOpenRouter(model=m)",
    ],
)
def test_guard_detects(source):
    assert problems(source)


@pytest.mark.parametrize("module", UNREVIEWED_SDKS)
def test_guard_rejects_unreviewed_provider_sdks(module):
    for source in (
        f"import {module}",
        f"import {module}.sub as x",
        f"from {module} import Anything",
        f"def f():\n    from {module}.sub import Anything",
    ):
        assert problems(source), source


@pytest.mark.parametrize(
    "source",
    [
        "from app.modules.capture.infrastructure import dashscope_fun_asr",
        "from .groq import Adapter",
        "import httpx\ndef f(client: httpx.AsyncClient) -> httpx.Client: ...",
        "import httpx\nclass A:\n    client: httpx.AsyncClient",
        "import httpx\ntry: ...\nexcept httpx.TimeoutException: ...",
        "import httpx\nhttpx.Response(200)",
        "# httpx.AsyncClient()\n'''requests.get(url)'''",
        "from urllib.parse import urlsplit",
        "from http import HTTPStatus",
        "client.post(url)",
        "OpenRouter(client=c, async_client=a)",
    ],
)
def test_guard_allows(source):
    assert problems(source) == []


def without_comments(text: str) -> str:
    return re.sub(r"(^|\s)#.*", "", text)


def test_compose_does_not_let_nextjs_use_a_proxy():
    """Node 只有设了 NODE_USE_ENV_PROXY 或 --use-env-proxy 才读代理变量；转发的请求带用户令牌。"""
    files = [ROOT / "compose.yaml", *sorted((ROOT / "deploy").glob("compose*.yaml"))]
    assert len(files) >= 4
    for path in files:
        text = without_comments(path.read_text(encoding="utf-8"))
        assert not re.search(r"use[-_]env[-_]proxy", text, re.IGNORECASE), path.name


def test_compose_passes_the_provider_proxy_through_env_file():
    """.env.api 里的每个变量都由 env_file 传给 api；写进 environment 反而会用空值盖住它。"""
    compose = without_comments((ROOT / "deploy/compose.yaml").read_text(encoding="utf-8"))
    api = compose.split("\n  web:\n")[0]
    assert "env_file: .env.api" in api and "PROVIDER_HTTP_PROXY" not in compose
    example = (ROOT / "deploy/.env.api.example").read_text(encoding="utf-8")
    assert "\nPROVIDER_HTTP_PROXY=\n" in example
