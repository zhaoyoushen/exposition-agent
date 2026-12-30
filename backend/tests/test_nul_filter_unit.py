"""QA EA-QA-23：去掉 NUL 的单元测试（不需要数据库）。

- 请求入口的中间件：查询参数、JSON（任意嵌套）、表单里的 NUL 去掉，其他字符不动；
- 写库前的参数清洗：字符串参数（含嵌套）去掉 NUL；
- 安全网：数据库拒绝字符（SQLSTATE 22021、22P05）→ 422 INVALID_TEXT、不可重试，
  其他数据库错误仍 500 可重试。
"""

import json
from urllib.parse import parse_qsl

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from pydantic import BaseModel
from sqlalchemy.exc import DBAPIError

from app.presentation.errors import register_error_handlers
from app.presentation.nul_filter import NulFilterMiddleware
from app.shared.domain.errors import InvalidText
from app.shared.domain.text import strip_nul
from app.shared.infrastructure.db_errors import translate_db_error

KEEP = "第一行\n第二行\t制表\u2028行分隔\u2029段分隔"


def echo_app() -> FastAPI:
    app = FastAPI()
    app.add_middleware(NulFilterMiddleware)

    @app.post("/echo")
    async def echo(request: Request) -> dict:
        return {"body": json.loads(await request.body()), "query": dict(request.query_params)}

    @app.post("/form")
    async def form(request: Request) -> dict:
        # 应用里没有表单接口（没装 python-multipart），这里直接解析请求体，验证中间件改写了它。
        return {"form": dict(parse_qsl((await request.body()).decode("utf-8")))}

    @app.post("/raw")
    async def raw(request: Request) -> dict:
        return {"raw": (await request.body()).hex()}

    return app


def test_json_body_nested_and_query_lose_nul_and_keep_other_characters():
    client = TestClient(echo_app())
    body = {
        "content": "John\u0000 要样品",
        "fields": {"company": "Nordlicht\u0000 GmbH", "notes": KEEP, "list": ["a\u0000b", 1, None]},
        "ke\u0000y": KEEP,
    }
    response = client.post("/echo?q=Nord%00licht&keep=%250%00", json=body)
    assert response.status_code == 200
    data = response.json()
    assert data["body"] == {
        "content": "John 要样品",
        "fields": {"company": "Nordlicht GmbH", "notes": KEEP, "list": ["ab", 1, None]},
        "key": KEEP,
    }
    # %2500 是文字“%00”，不是 NUL，保留；%00 是 NUL，去掉。
    assert data["query"] == {"q": "Nordlicht", "keep": "%0"}


def test_requests_without_nul_are_passed_through_unchanged():
    client = TestClient(echo_app())
    raw = b'{"a": "\\u4e2d",  "b": "x"}'
    response = client.post("/raw", content=raw, headers={"content-type": "application/json"})
    assert bytes.fromhex(response.json()["raw"]) == raw
    binary = bytes(range(256))
    response = client.post("/raw", content=binary, headers={"content-type": "audio/webm"})
    assert bytes.fromhex(response.json()["raw"]) == binary  # 二进制上传不改


def test_form_fields_lose_nul():
    client = TestClient(echo_app())
    response = client.post("/form", data={"name": "Le\u0000na", "keep": KEEP})
    assert response.json()["form"] == {"name": "Lena", "keep": KEEP}


def validated_app(with_filter: bool) -> FastAPI:
    """真实的请求模型和 422 处理（register_error_handlers），可选装上过滤器。"""
    app = FastAPI()
    if with_filter:
        app.add_middleware(NulFilterMiddleware)
    register_error_handlers(app)

    @app.middleware("http")
    async def request_id(request: Request, call_next):
        request.state.request_id = "test"
        return await call_next(request)

    class Body(BaseModel):
        value: str

    @app.post("/model")
    async def model(body: Body) -> dict:
        return {"length": len(body.value)}

    return app


def test_filter_never_turns_a_bad_body_into_500():
    """架构师 2026-12-24：NUL 加单独的代理项（编码时失败）→ 过滤器原样放行，不是 500，
    和没有过滤器时同一个结果。真实接口上这段请求体得到 422（test_nul_text.py 的数据库测试）。"""
    body = b'{"value": "a\\u0000b\\ud800"}'
    headers = {"content-type": "application/json"}
    with_filter = TestClient(validated_app(True)).post("/model", content=body, headers=headers)
    without = TestClient(validated_app(False)).post("/model", content=body, headers=headers)
    assert with_filter.status_code != 500
    assert with_filter.status_code == without.status_code


def test_deep_nesting_gets_the_same_status_as_without_the_filter():
    """NUL 加约 5000 层嵌套（RecursionError）→ 和没有过滤器时同一个状态码。"""
    depth = 5000
    body = b'{"value": ' + b"[" * depth + b'"\\u0000"' + b"]" * depth + b"}"
    headers = {"content-type": "application/json"}
    with_filter = TestClient(validated_app(True)).post("/model", content=body, headers=headers)
    without = TestClient(validated_app(False)).post("/model", content=body, headers=headers)
    assert with_filter.status_code == without.status_code
    assert with_filter.status_code != 500


def test_strip_nul_on_database_parameters():
    params = ("a\u0000b", 3, None, ["x\u0000"], {"k\u0000": "v\u0000"}, KEEP)
    assert strip_nul(params) == ("ab", 3, None, ["x"], {"k": "v"}, KEEP)


class FakeOrig(Exception):
    def __init__(self, sqlstate: str):
        super().__init__("fake")
        self.sqlstate = sqlstate


def test_data_exceptions_map_to_invalid_text_and_others_stay_retryable():
    assert isinstance(translate_db_error(DBAPIError("x", {}, FakeOrig("22P05"))), InvalidText)
    assert isinstance(translate_db_error(DBAPIError("x", {}, FakeOrig("22021"))), InvalidText)
    assert translate_db_error(DBAPIError("x", {}, FakeOrig("08006"))) is None
    assert translate_db_error(DBAPIError("x", {}, FakeOrig("22001"))) is None  # 超长不在此列

    app = FastAPI()
    register_error_handlers(app)

    @app.get("/data-error")
    async def data_error() -> None:
        raise DBAPIError("INSERT", {}, FakeOrig("22P05"))

    @app.get("/connection-error")
    async def connection_error() -> None:
        raise DBAPIError("INSERT", {}, FakeOrig("08006"))

    @app.get("/other-error")
    async def other_error() -> None:
        raise DBAPIError("INSERT", {}, FakeOrig("22001"))

    @app.middleware("http")
    async def request_id(request: Request, call_next):
        request.state.request_id = "test"
        return await call_next(request)

    client = TestClient(app)
    response = client.get("/data-error")
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "INVALID_TEXT"
    assert response.json()["error"]["retryable"] is False
    # 连接断了是“数据库暂时不可用”：503（第 36 项，原来是 500），照样可重试。
    response = client.get("/connection-error")
    assert response.status_code == 503
    assert response.json()["error"]["retryable"] is True
    response = client.get("/other-error")
    assert response.status_code == 500
    assert response.json()["error"]["retryable"] is True
