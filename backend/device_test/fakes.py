"""真机测试用的替身：转写和 AI 都返回固定的虚构内容，不联网。

AI 替身只换掉 ``JsonModelAdapter.complete``（平时发 HTTP 的那一步），提示词拼装、JSON 解析和
Pydantic 校验仍走正式代码，所以契约变了而这里没跟着改时，测试会失败。
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path

import httpx

from app.modules.capture.infrastructure.card_recognizer import STUB_CARD_TEXT
from app.modules.leads.application.contracts import LeadFieldsV1
from app.modules.leads.infrastructure.json_model import JsonModelAdapter
from app.shared.domain.errors import InvalidInput
from app.shared.infrastructure.outbound import Purpose

FAKE_MODEL_ID = "device-test-fake"
#: 录音留底目录里有这个名字的文件时，下一次转写失败一次，文件随即删除。
FAIL_NEXT = "FAIL_NEXT"

#: 开头写明是测试文字，避免被当成真的识别结果；每段录音只有最后的编号不同（``fake_transcript``）。
FAKE_TRANSCRIPT = (
    "【真机测试固定文字，不是录音内容】客户 Lena Vogt，德国不来梅 Nordlicht Haushalt GmbH 的"
    "采购负责人，想要 500 个帆布袋，下一步寄样品。"
)

NEW_LEAD = {
    **dict.fromkeys(LeadFieldsV1.model_fields),
    "company": "Nordlicht Haushalt GmbH",
    "contact_name": "Lena Vogt",
    "country": "德国",
    "city": "不来梅",
    "product": "帆布袋",
    "quantity": "500 个",
    "next_action": "寄样品",
    "notes": "真机测试虚构资料",
}
#: 给已有客户补充时只改这一项，能看出“补充”确实走到了。
LEAD_UPDATE = {
    **dict.fromkeys(LeadFieldsV1.model_fields),
    "next_action": "寄样品，并确认收货地址（真机测试虚构补充）",
    "changed_fields": ["next_action"],
}
SUMMARY = {"content": "真机测试固定摘要：客户 Lena Vogt 想要 500 个帆布袋，等样品。"}
#: 和名片识别替身的固定名片（STUB_CARD_TEXT）是同一个人。
_CARD_LINES = STUB_CARD_TEXT.splitlines()
CARD = {
    "card": {
        "company": "Nordlicht Haushalt GmbH",
        "contact_name": "Lena Vogt",
        "country": "Germany",
        "city": "Bremen",
        "emails": [_CARD_LINES[3]],
        "phones": [_CARD_LINES[4]],
        "job_title": "Head of Purchasing",
        "address": _CARD_LINES[5],
        "website": _CARD_LINES[6],
        "business_type": None,
        "product": None,
    },
    "spoken_job_title": None,
    "target_markets": [],
    "same_fields": ["country", "city"],
}
EMAIL = {
    "subject": "Thank you for your visit",
    "paragraphs": [
        "Thank you for taking the time to talk with us.",
        "It was a pleasure to meet you, and we look forward to hearing from you.",
    ],
    "used_fields": [],
}

#: 输出契约的名字（JSON Schema 的 ``title``）→ 固定输出。
OUTPUTS = {
    "LeadFieldsV1": NEW_LEAD,
    "LeadPatchV1": LEAD_UPDATE,
    "LeadExtractionV2": {**NEW_LEAD, "customers": []},
    "LeadPatchV2": {**LEAD_UPDATE, "customers": []},
    "HistorySummaryV1": SUMMARY,
    "CardExtractionV1": CARD,
    "EmailCopyV1": EMAIL,
}


def recording_id(content: bytes) -> str:
    """录音编号：原始字节的 SHA-256 前 6 位。同一段传两次编号相同，录了两次编号不同。"""
    return hashlib.sha256(content).hexdigest()[:6]


def fake_transcript(content: bytes) -> str:
    """固定文字加录音编号，列表里的一条记录因此能和留底的文件对上。"""
    return f"{FAKE_TRANSCRIPT}录音编号 {recording_id(content)}。"


class FakeTranscriber:
    """实现 ``SpeechTranscriber``：不听录音内容，返回固定的虚构文字；有 ``FAIL_NEXT`` 时失败一次。

    失败用 ``InvalidInput``（422），不用 ``TranscriptionFailed``：手机把后者当成暂时的故障自动重试，
    只有服务器明确拒绝这段录音时，才停在“转写失败”等用户处理。
    """

    model_id = FAKE_MODEL_ID

    def __init__(self, directory: Path):
        self.flag = directory / FAIL_NEXT

    async def transcribe(self, content: bytes, content_type: str) -> str:
        try:
            # 删除成功的那一次才失败：两段录音同时到，也只有一段失败。
            await asyncio.to_thread(self.flag.unlink)
        except FileNotFoundError:
            return fake_transcript(content)
        raise InvalidInput("真机测试：按 FAIL_NEXT 让这次转写失败。")


class FakeModelAdapter(JsonModelAdapter):
    """整理、名片、摘要和跟进邮件共用的 AI 替身；不使用传进来的 HTTP 客户端。"""

    purpose = Purpose.OWN_SERVER

    async def complete(
        self,
        client: httpx.AsyncClient,
        messages: list[dict],
        schema: dict,
        max_tokens: int,
        *,
        temperature: float = 0,
    ) -> tuple[str, str, dict, bool]:
        usage = {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}
        content = json.dumps(OUTPUTS[schema["title"]], ensure_ascii=False)
        return content, FAKE_MODEL_ID, usage, True
