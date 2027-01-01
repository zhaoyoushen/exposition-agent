"""把转写接口收到的录音原始字节写进一个固定目录，供 QA 检查有没有丢开头或结尾。

只在真机测试启动方式里使用。正式应用不保存录音（产品规则 R5），所以这里只能录虚构内容。

为什么用 ASGI 中间件包住 ``receive``，而不是改转写用例：
- 正式代码一行都不用改；
- 接口先核对登录和会话归属，通过后才读请求体，所以没有登录的请求不会留下文件；
- 写文件发生在格式检查和时长检查之前，解不开的录音也会留下。

.NET 类比：像在 Kestrel 的请求体流外面包一层 ``Stream``，读到什么就抄一份；
不同的是 ASGI 里读请求体就是反复 ``await receive()``，包住这个函数就够了。
"""

from __future__ import annotations

import asyncio
import logging
import tempfile
from datetime import UTC, datetime, timedelta
from pathlib import Path

from starlette.routing import compile_path
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.modules.capture.application.contracts import MAX_AUDIO_BYTES
from device_test.fakes import recording_id

logger = logging.getLogger("uvicorn.error")

AUDIO_DIR_VARIABLE = "DEVICE_TEST_AUDIO_DIR"
TRANSCRIPTION_ROUTE = "/api/v1/conversations/{conversation_id}/transient-transcription"
_TRANSCRIPTION_PATH = compile_path(TRANSCRIPTION_ROUTE)[0]
#: 文件名只允许这两种扩展名；手机浏览器也只会录出这两种。
EXTENSIONS = {"audio/webm": ".webm", "audio/mp4": ".mp4"}

_BACKEND = Path(__file__).resolve().parents[1]
#: 本机是仓库根目录；容器里没有仓库，只有 /app。
CODE_ROOT = _BACKEND.parent if (_BACKEND.parent / "AGENTS.md").is_file() else _BACKEND


def audio_directory(value: str) -> Path:
    """检查配置的目录：绝对路径、已存在、能写、不在仓库里。任何一条不满足就拒绝启动。"""
    if not value.strip():
        raise RuntimeError(f"{AUDIO_DIR_VARIABLE} must be set in device-test mode.")
    path = Path(value.strip())
    if not path.is_absolute():
        raise RuntimeError(f"{AUDIO_DIR_VARIABLE} must be an absolute path.")
    path = path.resolve()
    if path.is_relative_to(CODE_ROOT):
        raise RuntimeError(f"{AUDIO_DIR_VARIABLE} must be outside the repository.")
    if not path.is_dir():
        raise RuntimeError(f"{AUDIO_DIR_VARIABLE} must be an existing directory.")
    try:
        with tempfile.TemporaryFile(dir=path):
            pass
    except OSError:
        raise RuntimeError(f"{AUDIO_DIR_VARIABLE} must be writable.") from None
    return path


def write_audio(directory: Path, content: bytes, extension: str) -> Path:
    """原样写入一个新文件，绝不覆盖；文件名只有 UTC 时间和扩展名，没有账号信息。"""
    moment = datetime.now(UTC)
    while True:
        path = directory / f"{moment:%Y%m%dT%H%M%S%f}Z{extension}"
        try:
            with path.open("xb") as file:
                file.write(content)
            return path
        except FileExistsError:
            # 两段录音落在同一微秒：往后挪一微秒再试。
            moment += timedelta(microseconds=1)


class AudioDumpMiddleware:
    """请求体读完的那一刻写文件，写好后才把最后一块交给应用。

    写失败时异常从接口读请求体的地方抛出，这次请求返回 500，不会悄悄少一个文件。
    超过 10 MB 的录音应用本来就拒绝，这里也不留。手机没传完就断开的不留。
    """

    def __init__(self, app: ASGIApp, directory: Path) -> None:
        self.app, self.directory = app, directory

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or scope["method"] != "POST"
            or not _TRANSCRIPTION_PATH.match(scope["path"])
        ):
            await self.app(scope, receive, send)
            return
        headers = dict(scope["headers"])
        kind = headers.get(b"content-type", b"").decode("latin-1").split(";", 1)[0].strip().lower()
        body = bytearray()
        finished = False

        async def copying_receive() -> Message:
            nonlocal finished
            message = await receive()
            if message["type"] != "http.request" or finished:
                return message
            body.extend(message.get("body", b""))
            if len(body) > MAX_AUDIO_BYTES:
                finished = True
                logger.warning("device_test_audio_not_saved reason=too_large")
            elif not message.get("more_body", False):
                finished = True
                await self._save(bytes(body), kind)
            return message

        await self.app(scope, copying_receive, send)

    async def _save(self, content: bytes, kind: str) -> None:
        extension = EXTENSIONS.get(kind)
        if extension is None:
            logger.warning("device_test_audio_not_saved reason=unsupported_type")
            return
        path = await asyncio.to_thread(write_audio, self.directory, content, extension)
        logger.info(
            "device_test_audio_saved file=%s id=%s bytes=%d",
            path.name,
            recording_id(content),
            len(content),
        )
