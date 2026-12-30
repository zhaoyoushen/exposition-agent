"""请求体大小上限：最外层的 ASGI 中间件（上云批次，第 92 项）。

为什么放在这里：带请求模型的路由，FastAPI 先把整个请求体读进内存，再执行依赖（包括登录检查），
不管 Content-Type 是什么；NUL 过滤器也在登录检查之前读。所以上限只能按路由定，登录前后一样。

做法：声明的 ``Content-Length`` 超过上限就一个字节都不读；否则在这里读完（最多 1 MiB）再交给应用，
边读边数，一超过就停。应用因此永远拿不到超过上限的内容。先读完再交，而不是在应用读的时候抛异常：
FastAPI 会把读请求体时的异常变成 400。

超过上限时不在这里写响应，只在 ``scope["state"]`` 做标记、交一个空请求体下去，由 ``app.main`` 的
``trace_request`` 返回 413：请求编号、``X-Request-ID``、``Cache-Control`` 和那一行日志只有一份实现。

.NET 类比：Kestrel 的 ``MaxRequestBodySize``；
``RAW_UPLOAD_ROUTES`` 相当于 ``[DisableRequestSizeLimit]``。
"""

from __future__ import annotations

from starlette.routing import compile_path
from starlette.types import ASGIApp, Message, Receive, Scope, Send

MAX_BODY_BYTES = 1_048_576

# 不受上限约束的原始上传：(方法, 路由模板)，模板和路由声明逐字相同。
# 这里的路由必须自己先检查登录、再有界地读取，而且不能有请求模型（否则 FastAPI 会先整个读入）；
# tests/test_body_limit.py 逐条核对。
RAW_UPLOAD_ROUTES: tuple[tuple[str, str], ...] = (
    # 录音转写：自己限制 10 MB，回答 AUDIO_TOO_LARGE。
    ("POST", "/api/v1/conversations/{conversation_id}/transient-transcription"),
    # 名片照片识别：自己限制 5 MB，回答 CARD_IMAGE_TOO_LARGE。
    ("POST", "/api/v1/conversations/{conversation_id}/transient-card-recognition"),
)

# 用路由器同一个函数编译模板，这里和路由的匹配规则不会不一致。
_RAW_UPLOADS = tuple((method, compile_path(path)[0]) for method, path in RAW_UPLOAD_ROUTES)


def is_raw_upload(scope: Scope) -> bool:
    """这个请求是不是原始上传：是的话任何中间件都不能把请求体读进内存。"""
    return any(
        scope["method"] == method and pattern.match(scope["path"])
        for method, pattern in _RAW_UPLOADS
    )


def _declared_too_large(scope: Scope) -> bool:
    """声明的长度超过上限。读不懂的值当作没有声明（之后照样边读边数），不能让请求变成 500。"""
    for name, value in scope.get("headers", []):
        if name.lower() == b"content-length" and value.isdigit():
            digits = value.lstrip(b"0")
            # 先比位数：位数极多时 int() 会抛 ValueError。
            if len(digits) > 20 or int(digits or b"0") > MAX_BODY_BYTES:
                return True
    return False


class BodyLimitMiddleware:
    """纯 ASGI 中间件，要装在最外层（最后 ``add_middleware``），先于 NUL 过滤器读请求体。"""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or is_raw_upload(scope):
            await self.app(scope, receive, send)
            return
        if _declared_too_large(scope):
            await self._reject(scope, receive, send)
            return
        body = bytearray()
        more = True
        while more:
            message = await receive()
            if message["type"] != "http.request":
                # 客户端断开：照常把这条消息交给应用。
                await self.app(scope, replay(message, receive), send)
                return
            chunk = message.get("body", b"")
            if len(body) + len(chunk) > MAX_BODY_BYTES:
                await self._reject(scope, receive, send)
                return
            body.extend(chunk)
            more = message.get("more_body", False)
        complete: Message = {"type": "http.request", "body": bytes(body), "more_body": False}
        await self.app(scope, replay(complete, receive), send)

    async def _reject(self, scope: Scope, receive: Receive, send: Send) -> None:
        """标记后交给 ``trace_request`` 回答；剩下的请求体不再读。"""
        scope.setdefault("state", {})["body_too_large"] = True
        empty: Message = {"type": "http.request", "body": b"", "more_body": False}
        await self.app(scope, replay(empty, receive), send)


def replay(message: Message, receive: Receive) -> Receive:
    """先交出已经准备好的一条消息，之后转给原来的 receive（等待断开等）。"""
    pending = [message]

    async def next_message() -> Message:
        return pending.pop() if pending else await receive()

    return next_message
