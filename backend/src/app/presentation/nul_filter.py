"""请求入口统一去掉 NUL（U+0000）（QA EA-QA-23）：一个 ASGI 中间件，所有接口都经过它，不会漏。

覆盖：
- 查询参数：``?q=`` 等（``%00`` 解码后的 NUL）；
- JSON 请求体：任意层级的字符串，包括对象的键、列表、草稿字段这样的嵌套 JSON；
- 表单（``application/x-www-form-urlencoded``）的字段。

只在确实含有 NUL 时才改写（JSON 里 NUL 只能以 ``\\u0000`` 转义出现，
未转义的控制字符不是合法 JSON），其他请求原样放行，不重新编码。
JSON 解析失败时原样放行，由 FastAPI 照常返回 422。
不是 JSON 或表单的请求体（例如录音的二进制上传）不读入内存、不改动。

为什么放在 ASGI 层而不是 Pydantic 校验器：校验器要每个请求模型、每个查询参数各加一次，新接口容易漏；
这里在路由之前一次处理完。数据库写入前还有第二道（``shared/infrastructure/text_guard.py``）。
"""

from __future__ import annotations

import json
import re
from urllib.parse import parse_qsl, urlencode

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.shared.domain.text import NUL, strip_nul

# JSON 里 NUL 的转义（\u0000，十六进制大小写都合法）。
_JSON_NUL = re.compile(rb"\\u0000", re.IGNORECASE)
_QUERY_NUL = re.compile(rb"%00|\x00")


def _clean_query(raw: bytes) -> bytes:
    """去掉查询串或表单里的 NUL。

    任何异常都返回原样字节（架构师 2026-12-24：过滤器不能让请求失败）。
    """
    try:
        if not _QUERY_NUL.search(raw):
            return raw
        pairs = parse_qsl(raw.decode("latin-1"), keep_blank_values=True, encoding="utf-8")
        cleaned = [(strip_nul(k), strip_nul(v)) for k, v in pairs]
        return urlencode(cleaned, encoding="utf-8").encode("ascii")
    except Exception:
        return raw


def _clean_body(content_type: str, body: bytes) -> bytes:
    """去掉 JSON 或表单请求体里的 NUL。

    解析、清洗、序列化、编码都在一个 try 里，任何异常（解析失败、单独的代理项 ``\\ud800`` 编码失败、
    嵌套太深的 RecursionError 等）都返回原样字节，请求按没有过滤器时一样继续，由 FastAPI 照常
    返回 4xx——不能在中间件里变成 500，手机队列会把 500 一直重试下去（架构师 2026-12-24）。
    """
    try:
        if "json" in content_type:
            if not _JSON_NUL.search(body):
                return body
            data = json.loads(body)
            return json.dumps(strip_nul(data), ensure_ascii=False).encode("utf-8")
        if "application/x-www-form-urlencoded" in content_type:
            return _clean_query(body)
        return body
    except Exception:
        return body


class NulFilterMiddleware:
    """纯 ASGI 中间件（不用 BaseHTTPMiddleware：要改写请求体，需要自己包 receive）。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        scope = dict(scope)
        scope["query_string"] = _clean_query(scope.get("query_string", b""))
        headers = {k.lower(): v for k, v in scope.get("headers", [])}
        content_type = headers.get(b"content-type", b"").decode("latin-1").lower()
        if "json" not in content_type and "x-www-form-urlencoded" not in content_type:
            await self.app(scope, receive, send)
            return
        chunks: list[bytes] = []
        more = True
        while more:
            message = await receive()
            if message["type"] != "http.request":
                # 客户端断开：照常把这条消息交给应用。
                await self.app(scope, _replay([message], receive), send)
                return
            chunks.append(message.get("body", b""))
            more = message.get("more_body", False)
        body = _clean_body(content_type, b"".join(chunks))
        scope["headers"] = [
            (k, str(len(body)).encode("ascii") if k.lower() == b"content-length" else v)
            for k, v in scope.get("headers", [])
        ]
        await self.app(scope, _replay([{"type": "http.request", "body": body}], receive), send)


def _replay(messages: list[Message], receive: Receive) -> Receive:
    """先把已经读出的消息按原样交回，之后再转给原来的 receive（等待断开等）。"""
    pending = list(messages)

    async def next_message() -> Message:
        if pending:
            return pending.pop(0)
        return await receive()

    return next_message


__all__ = ["NUL", "NulFilterMiddleware"]
