"""EA-SEC-05 守卫：backend/tests 和 scripts/ 下只有 scripts/local_stack.py
可以直接连数据库或建默认 HTTP 客户端。

为什么要这个测试：本地栈的连接必须经 ``local_stack.connect_local`` / ``local_http_client``，
PG*、代理环境变量才改不了目标。逐个文件修好之后，下一个测试文件很容易又写出
``psycopg.connect(...)`` 或 ``httpx.get(...)``，把缺口重新打开。这里用 AST 扫描所有测试文件
（不执行它们），出现下面任何一种写法就失败，并列出文件和行号：

- ``psycopg.connect(...)``、``psycopg.Connection.connect(...)``、
  ``psycopg.AsyncConnection.connect(...)``，或 ``from psycopg import connect``；
- 同步 ``create_engine(...)`` 没有 ``creator=``（引擎必须从 connect_local 拿连接；
  asyncpg 的 ``create_async_engine`` 是被测应用自己的连接方式，不在本次范围）；
- ``httpx.Client/AsyncClient/get/post/...`` 既没有 ``trust_env=False``，也没有 ``transport=``
  （模拟传输，不联网）。带 service role key 访问本地栈的请求应该用 ``local_http_client``；
  ``trust_env=False`` 只给不带密钥的本机读取（例如 Mailpit）用；
- ``from httpx import ...`` 和 ``import httpx as 别名``：这两种写法会让上一条
  按 ``httpx.`` 前缀的检查看不见，所以直接不允许（EA-SEC-05 后续 PR，QA O1）。

扫描范围：``backend/tests`` 和仓库根目录的 ``scripts/``（含子目录）。它挡的是无意中写回老写法，
不是安全边界：``getattr``、``requests``、``urllib``、``subprocess`` 调 psql/curl 等
按架构师决定不追。

.NET 类比：相当于一个 Roslyn 分析器规则“禁止直接 new HttpClient/NpgsqlConnection”，
只是这里写成普通测试，CI 的 backend 任务就会运行。
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

TESTS = Path(__file__).resolve().parent
REPO = TESTS.parents[1]
SCANNED = (TESTS, REPO / "scripts")
ALLOWED_FILES = {REPO / "scripts/local_stack.py"}
CONNECTION_CLASSES = {"Connection", "AsyncConnection"}
HTTPX_CALLS = {
    "Client",
    "AsyncClient",
    "get",
    "post",
    "put",
    "patch",
    "delete",
    "head",
    "options",
    "request",
    "stream",
}


def _keywords(call: ast.Call) -> dict[str, ast.expr]:
    return {kw.arg: kw.value for kw in call.keywords if kw.arg}


def _is_false(node: ast.expr | None) -> bool:
    return isinstance(node, ast.Constant) and node.value is False


def problems(source: str) -> list[tuple[int, str]]:
    """返回 (行号, 说明)：源码里绕过 local_stack 的连接写法。"""
    found: list[tuple[int, str]] = []
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.ImportFrom) and node.module == "psycopg":
            if any(alias.name == "connect" for alias in node.names):
                found.append((node.lineno, "from psycopg import connect"))
        if isinstance(node, ast.ImportFrom) and (node.module or "").split(".")[0] == "httpx":
            found.append((node.lineno, "from httpx import ...：用 import httpx 和 httpx. 前缀"))
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.split(".")[0] == "httpx" and alias.asname not in (None, "httpx"):
                    found.append((node.lineno, f"import httpx as {alias.asname}：不要起别名"))
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        owner = (
            func.value.id
            if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name)
            else None
        )
        name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", None)
        keywords = _keywords(node)
        via_class = (
            isinstance(func, ast.Attribute)
            and isinstance(func.value, ast.Attribute)
            and func.value.attr in CONNECTION_CLASSES
            and isinstance(func.value.value, ast.Name)
            and func.value.value.id == "psycopg"
        )
        if (owner == "psycopg" or via_class) and name == "connect":
            found.append((node.lineno, "psycopg.connect：改用 local_stack.connect_local"))
        elif name == "create_engine" and "creator" not in keywords:
            found.append(
                (node.lineno, "create_engine 没有 creator=：用 creator=lambda: connect_local(...)")
            )
        elif owner == "httpx" and name in HTTPX_CALLS:
            if "transport" not in keywords and not _is_false(keywords.get("trust_env")):
                found.append(
                    (node.lineno, f"httpx.{name} 会读代理环境变量：改用 local_http_client")
                )
    return found


def test_guard_detects_each_bypass():
    """守卫自己的测试：PR #39 第一版（2ac22cb）里留下的三种写法都要被发现，合规写法不报。"""
    bad = (
        "import psycopg, httpx\n"
        "from sqlalchemy import create_engine\n"
        "from psycopg import connect\n"
        "psycopg.connect(url)\n"
        "create_engine(settings.migration_database_url.get_secret_value())\n"
        "httpx.get(url, headers=admin)\n"
        "httpx.Client(base_url=url)\n"
        "httpx.get(url, trust_env=True)\n"
        "psycopg.Connection.connect(url)\n"
        "psycopg.AsyncConnection.connect(url)\n"
        "from httpx import Client\n"
        "import httpx as h\n"
        "from httpx._client import Client\n"
    )
    assert sorted(line for line, _ in problems(bad)) == [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]
    good = (
        "create_engine('postgresql+psycopg://', creator=lambda: connect_local(url))\n"
        "httpx.get(mailpit, trust_env=False)\n"
        "httpx.AsyncClient(transport=httpx.MockTransport(handler))\n"
        "monkeypatch.setattr(psycopg, 'connect', fake)\n"
        "create_async_engine(url)\n"
    )
    assert problems(good) == []


@pytest.mark.parametrize(
    "path",
    sorted(
        p
        for root in SCANNED
        for p in root.rglob("*.py")
        if p not in ALLOWED_FILES and "__pycache__" not in p.parts
    ),
    ids=lambda p: p.relative_to(REPO).as_posix(),
)
def test_no_direct_stack_connections_outside_local_stack(path: Path):
    assert problems(path.read_text(encoding="utf-8")) == []
