"""EA-SEC-07 行为测试用的 API 进程入口：真实 ``create_app``，只把供应商地址换成测试地址。

由 ``test_outbound_proxy.py`` 用子进程启动，代理变量在进程启动前就已经设好，和服务器上一样。
用法：``python outbound_proxy_app.py <端口> <供应商根地址>``。正式 app.main 不导入此文件。

``/probe/*`` 直接调用装配好的适配器：真实接口要先有数据库里的会话，而这里只关心请求从哪里出去。
核对令牌走真实接口 ``GET /api/v1/me``。
"""

import sys
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import uvicorn  # noqa: E402
from openrouter import sdkconfiguration  # noqa: E402

from app.main import create_app  # noqa: E402
from app.modules.capture.application.contracts import TranscriptionFailed  # noqa: E402
from app.modules.capture.infrastructure import dashscope_fun_asr, transcriber  # noqa: E402
from app.modules.leads.application.card_contracts import CardExtractionInput  # noqa: E402
from app.modules.leads.application.contracts import (  # noqa: E402
    ExtractionFailed,
    ExtractionInput,
)
from app.modules.leads.application.email_guard import EmailFacts  # noqa: E402
from app.modules.leads.application.followup_email import EmailWriteFailed  # noqa: E402
from app.modules.leads.application.summaries import SummaryFailed, SummaryInput  # noqa: E402
from app.modules.leads.infrastructure import deepseek  # noqa: E402


def main(port: int, provider: str) -> None:
    deepseek._ENDPOINT = f"{provider}/deepseek/chat/completions"
    dashscope_fun_asr._ENDPOINT = f"{provider}/dashscope/generation"
    transcriber._ENDPOINT = f"{provider}/groq/transcriptions"
    sdkconfiguration.SERVERS[sdkconfiguration.SERVER_PRODUCTION] = f"{provider}/openrouter"
    app = create_app()

    @app.post("/probe/extract")
    async def extract():
        source = ExtractionInput(
            "虚构客户 John", datetime(2026, 9, 12, tzinfo=UTC), "Europe/Paris", "虚构展", "", ""
        )
        try:
            return {"result": (await app.state.extractor.extract(source)).fields.contact_name}
        except ExtractionFailed as error:
            return {"error": str(error)}

    @app.post("/probe/extract-card")
    async def extract_card():
        source = CardExtractionInput.build("Lena Vogt", "", {})
        try:
            return {"result": (await app.state.extractor.extract_card(source)).card.contact_name}
        except ExtractionFailed as error:
            return {"error": str(error)}

    @app.post("/probe/summarize")
    async def summarize():
        try:
            return {
                "result": (await app.state.summarizer.summarize(SummaryInput("旧", ()))).content
            }
        except SummaryFailed as error:
            return {"error": str(error)}

    @app.post("/probe/email")
    async def email():
        try:
            written = await app.state.email_writer.write(EmailFacts(product="虚构产品"), "")
            return {"result": written.copy.subject}
        except EmailWriteFailed as error:
            return {"error": error.code}

    @app.post("/probe/transcribe")
    async def transcribe():
        try:
            return {"result": await app.state.transcriber.transcribe(b"fake", "audio/webm")}
        except TranscriptionFailed as error:
            return {"error": str(error)}

    uvicorn.run(app, host="127.0.0.1", port=port)


if __name__ == "__main__":
    main(int(sys.argv[1]), sys.argv[2])
