"""一次性名片识别（EA-09）：图片进、文字出，照片只经过请求内存。

和一次性转写（``transient_transcription.py``）同一个思路：有界读取 → 校验 → 调用识别提供方 →
返回文字或安全错误码。识别出的文字由手机作为一条 ``capture_kind='card'`` 的记录提交，走现有的
“原文 → AI 草稿 → 人工确认”流程；本模块不写数据库、不写文件、不记录图片或识别出的文字。

规则（架构师 2026-12-25）：服务器**不解码图片**，只看文件头和字节数。真实提供方如果需要缩放或
检查像素，要像录音检查那样放进子进程（ADR 0006），或用提供方自己的像素上限。

.NET 类比：``CardRecognizer`` 相当于一个只有一个方法的接口，实现由启动时的工厂决定。
差别是 Python 的 ``Protocol`` 按结构匹配，实现类不需要声明“实现了哪个接口”。
"""

import asyncio
from collections.abc import AsyncIterator
from typing import Protocol

from app.shared.domain.errors import InvalidInput

#: 照片上限。手机端先缩到长边 2048 像素、JPEG 质量约 0.85，正常照片远小于它。
MAX_CARD_IMAGE_BYTES = 5 * 1024 * 1024
#: 只收 JPEG；其他格式由手机端转换。
CARD_CONTENT_TYPE = "image/jpeg"
JPEG_SIGNATURE = b"\xff\xd8\xff"
#: 整个请求（读照片、等空位、识别）的预算，秒。
CARD_REQUEST_SECONDS = 45
#: 一个进程里同时进行的识别上限；超出的在预算内排队。
MAX_CONCURRENT_RECOGNITIONS = 4
#: 和一条记录的文字上限相同（``RecordText``），识别结果才能原样提交。
MAX_CARD_TEXT_CHARS = 12000


class CardImageTooLarge(Exception):
    """照片超过上限（HTTP 413）；一超过就停止读取。"""


class CardRecognitionFailed(Exception):
    """识别失败，只带安全错误码；不带图片、识别文字或供应商响应。

    - ``CARD_NO_TEXT``：没认出文字，同一张照片重试没有意义，应重拍或手动填写；
    - ``CARD_RECOGNITION_UNAVAILABLE`` / ``CARD_RECOGNITION_TIMEOUT``：暂时失败，可以再试；
    - ``CARD_RECOGNITION_NOT_CONFIGURED``：服务器没有配置识别提供方。
    """

    def __init__(self, code: str = "CARD_RECOGNITION_UNAVAILABLE"):
        self.code = code
        super().__init__(code)


class CardRecognizer(Protocol):
    """识别提供方的边界：输入是已校验的 JPEG 字节，输出是名片上的全部文字。

    实现不解释文字（哪一行是公司由后面的整理决定），失败只抛 ``CardRecognitionFailed``。

    **照片不保留**：实现必须把照片放在请求本身里发出（例如 base64），不能先上传到提供方的
    文件接口，也不能给提供方一个 URL 让它来取——这两种做法都会在别处留下一份照片。
    """

    model_id: str

    async def recognize(self, content: bytes, content_type: str) -> str: ...


def validate_card_type(content_type: str) -> str:
    kind = content_type.split(";", 1)[0].strip().lower()
    if kind != CARD_CONTENT_TYPE:
        raise InvalidInput("名片照片只支持 JPEG 格式。")
    return kind


async def read_card_image(
    chunks: AsyncIterator[bytes], content_type: str, declared_length: int | None
) -> bytes:
    """有界读取照片：先看声明的长度和类型，再边读边数，最后核对文件头。

    ``declared_length`` 是 Content-Length；它可能没有或不实，所以读取时仍然计数。
    """
    validate_card_type(content_type)
    if declared_length is not None and declared_length > MAX_CARD_IMAGE_BYTES:
        raise CardImageTooLarge
    content = bytearray()
    async for chunk in chunks:
        if len(content) + len(chunk) > MAX_CARD_IMAGE_BYTES:
            raise CardImageTooLarge
        content.extend(chunk)
    if not content.startswith(JPEG_SIGNATURE):
        raise InvalidInput("名片照片是空的，或文件内容不是 JPEG。")
    return bytes(content)


def _failed(code: str) -> dict:
    return {"status": "failed", "original_text": None, "error_code": code}


class TransientCardRecognitionService:
    """识别一张名片照片；调用结束后不再持有照片，失败时由手机保留照片并决定重试。

    ``slots`` 由进程里所有请求共用（类似 .NET 的 ``SemaphoreSlim``），限制同时识别的张数。
    """

    def __init__(
        self,
        recognizer: CardRecognizer,
        slots: asyncio.Semaphore,
        budget_seconds: float = CARD_REQUEST_SECONDS,
    ):
        self.recognizer, self.slots, self.budget_seconds = recognizer, slots, budget_seconds

    async def recognize(
        self,
        chunks: AsyncIterator[bytes],
        content_type: str,
        declared_length: int | None = None,
    ) -> dict:
        """返回 ``{"status", "original_text"[, "error_code"]}``，形状和转写接口相同。

        照片不合格抛 ``InvalidInput``（422）或 ``CardImageTooLarge``（413）；识别失败是正常
        结果，不抛异常。提供方抛出的其他异常不在这里吞掉：由 HTTP 中间件只记异常类型并返回 500。
        """
        try:
            async with asyncio.timeout(self.budget_seconds):
                content = await read_card_image(chunks, content_type, declared_length)
                async with self.slots:
                    text = (await self.recognizer.recognize(content, CARD_CONTENT_TYPE)).strip()
        except CardRecognitionFailed as exc:
            return _failed(exc.code)
        except TimeoutError:
            return _failed("CARD_RECOGNITION_TIMEOUT")
        if not text:
            return _failed("CARD_NO_TEXT")
        if len(text) > MAX_CARD_TEXT_CHARS:
            # 一张名片不可能有这么多字：当作提供方输出异常，不截断后冒充完整结果。
            return _failed("CARD_RECOGNITION_UNAVAILABLE")
        return {"status": "succeeded", "original_text": text}
