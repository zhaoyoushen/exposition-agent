"""一次性名片识别（EA-09）：图片进、文字出，照片只经过请求内存。

和一次性转写（``transient_transcription.py``）同一个形状：校验 → 调用识别提供方 → 返回文字或
安全错误码。识别出的文字由手机作为一条 ``capture_kind='card'`` 的记录提交，走现有的
“原文 → AI 草稿 → 人工确认”流程；本模块不写数据库、不写文件、不记录图片或识别出的文字。

.NET 类比：``CardRecognizer`` 相当于一个只有一个方法的接口，实现由启动时的工厂决定。
差别是 Python 的 ``Protocol`` 按结构匹配，实现类不需要声明“实现了哪个接口”。
"""

import asyncio
from typing import Protocol

from app.shared.domain.errors import InvalidInput

#: 照片上限。暂定值，等架构师确认；手机端会先缩小再上传。
MAX_CARD_IMAGE_BYTES = 5 * 1024 * 1024
#: 接受的格式和文件头。暂定只收 JPEG（手机端统一转成 JPEG），等架构师确认。
CARD_IMAGE_SIGNATURES: dict[str, bytes] = {"image/jpeg": b"\xff\xd8\xff"}
#: 一次识别最多等多久（秒），和转写的总预算相同，小于前端代理的 85 秒。
RECOGNITION_TIMEOUT_SECONDS = 75
#: 和一条记录的文字上限相同（``RecordText``），识别结果才能原样提交。
MAX_CARD_TEXT_CHARS = 12000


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
    """识别提供方的边界：输入是已校验的图片字节和规范 MIME，输出是名片上的全部文字。

    实现不解释文字（哪一行是公司由后面的整理决定），不保存图片，失败只抛
    ``CardRecognitionFailed``。
    """

    model_id: str

    async def recognize(self, content: bytes, content_type: str) -> str: ...


def validate_card_image(content: bytes, content_type: str) -> str:
    """核对字节数、类型和文件头，返回规范 MIME；不解码，所以不证明图片完好。"""
    kind = content_type.split(";", 1)[0].strip().lower()
    if not 0 < len(content) <= MAX_CARD_IMAGE_BYTES:
        raise InvalidInput(
            f"名片照片不能为空且不能超过 {MAX_CARD_IMAGE_BYTES // (1024 * 1024)} MB。"
        )
    signature = CARD_IMAGE_SIGNATURES.get(kind)
    if signature is None or not content.startswith(signature):
        raise InvalidInput("名片照片格式不支持或文件内容与格式不符。")
    return kind


class TransientCardRecognitionService:
    """识别一张名片照片；调用结束后不再持有照片，失败时由手机保留照片并决定重试。"""

    def __init__(
        self,
        recognizer: CardRecognizer,
        timeout_seconds: float = RECOGNITION_TIMEOUT_SECONDS,
    ):
        self.recognizer, self.timeout_seconds = recognizer, timeout_seconds

    async def recognize(self, content: bytes, content_type: str) -> dict:
        """返回 ``{"status", "original_text"[, "error_code"]}``，形状和转写接口相同。

        照片不合格抛 ``InvalidInput``（HTTP 422）；识别失败是正常结果，不抛异常。
        提供方抛出的其他异常不在这里吞掉：由 HTTP 中间件只记异常类型并返回 500。
        """
        kind = validate_card_image(content, content_type)
        try:
            async with asyncio.timeout(self.timeout_seconds):
                text = (await self.recognizer.recognize(content, kind)).strip()
            if not text:
                raise CardRecognitionFailed("CARD_NO_TEXT")
            if len(text) > MAX_CARD_TEXT_CHARS:
                # 一张名片不可能有这么多字：当作提供方输出异常，不截断后冒充完整结果。
                raise CardRecognitionFailed()
        except CardRecognitionFailed as exc:
            return {"status": "failed", "original_text": None, "error_code": exc.code}
        except TimeoutError:
            return {
                "status": "failed",
                "original_text": None,
                "error_code": "CARD_RECOGNITION_TIMEOUT",
            }
        return {"status": "succeeded", "original_text": text}
