"""名片识别提供方的装配（EA-09）。现在只有“未配置”和本地替身，没有真实识别能力。

真实提供方（百炼的识别模型）要等 owner 批准付费、凭证到位后，在这里加一个适配器和一个分支，
用例和接口不用改。
"""

import hashlib
import json
import logging
from pathlib import Path

from app.modules.capture.application.card_recognition import CardRecognitionFailed, CardRecognizer

logger = logging.getLogger("uvicorn.error")

#: 替身固定返回的虚构名片（样稿 06 的人物，域名是保留的 example.com）。
STUB_CARD_TEXT = """Lena Vogt
Head of Purchasing
Nordlicht Haushalt GmbH
lena.vogt@example.com
+49 421 000 0000
Musterstrasse 1, 28195 Bremen, Germany
www.example.com"""


class DisabledCardRecognizer:
    """没有配置识别提供方：总是返回明确的错误码，不假装识别。"""

    model_id = "disabled"

    async def recognize(self, content: bytes, content_type: str) -> str:
        raise CardRecognitionFailed("CARD_RECOGNITION_NOT_CONFIGURED")


class StubCardRecognizer:
    """本地替身：**不识别图片**，只用于开发和自动测试，不联网。

    - 默认返回 ``text``；``error_code`` 不为空时改为抛出这个失败；
    - 给了 ``texts``（照片 SHA-256 → 文字）时按照片查表，QA 用它跑虚构名片样例。
      表里没有的照片按“没认出文字”处理，并在日志里写出它的 SHA-256，方便补进表里：
      手机端会重新编码照片，算原文件的 SHA-256 对不上。
    """

    model_id = "stub-card"

    def __init__(
        self,
        text: str = STUB_CARD_TEXT,
        error_code: str | None = None,
        texts: dict[str, str] | None = None,
    ):
        self.text, self.error_code, self.texts = text, error_code, texts

    async def recognize(self, content: bytes, content_type: str) -> str:
        if self.error_code:
            raise CardRecognitionFailed(self.error_code)
        if self.texts is None:
            return self.text
        digest = hashlib.sha256(content).hexdigest()
        if digest not in self.texts:
            logger.warning("card_stub_unknown_photo sha256=%s", digest)
            raise CardRecognitionFailed("CARD_NO_TEXT")
        return self.texts[digest]


def load_stub_texts(path: str) -> dict[str, str]:
    """读替身的对照表：JSON 对象，键是照片的 SHA-256（十六进制），值是要返回的文字。"""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not all(isinstance(text, str) for text in data.values()):
        raise ValueError("The card stub file must be a JSON object of SHA-256 to text")
    return {digest.lower(): text for digest, text in data.items()}


def create_card_recognizer(provider: str, app_env: str, stub_file: str = "") -> CardRecognizer:
    """按配置选择提供方；不认识的名字和生产环境里的替身都直接报错，让 API 拒绝启动。

    为什么生产环境不允许替身：它返回的是虚构联系人，一旦进入真实客户的草稿，
    用户很难看出这不是识别结果。
    """
    if provider == "disabled":
        return DisabledCardRecognizer()
    if provider == "stub":
        if app_env not in {"development", "test"}:
            raise ValueError("The stub card recognizer is only allowed in development or test")
        return StubCardRecognizer(texts=load_stub_texts(stub_file) if stub_file else None)
    raise ValueError("Unsupported card recognizer")
