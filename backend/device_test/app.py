"""真机测试的启动入口（EA-DEVICE-01）：正式应用 + 转写替身 + AI 替身 + 录音留底。

启动：``scripts/start-lan-https.ps1 -DeviceTest``，说明见 ``docs/真机测试/局域网HTTPS与证书.md``。
没有“打开替身”的配置项：正式入口 ``app.main:app`` 不认识这些替身，只有换成这个入口才会用到。
``APP_ENV`` 不是 development 或 test 时拒绝启动。

.NET 类比：像测试项目里的 ``WebApplicationFactory``，先建正式应用，再换掉几个注册好的服务。
"""

from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.main import create_app
from app.modules.leads.infrastructure.email_writer import JsonEmailWriter
from app.shared.infrastructure.config import TEST_CLOCK_ENVIRONMENTS, Settings, UnsafeConfiguration
from device_test.audio_dump import AUDIO_DIR_VARIABLE, AudioDumpMiddleware, audio_directory
from device_test.fakes import FAKE_MODEL_ID, FakeModelAdapter, FakeTranscriber

logger = logging.getLogger("uvicorn.error")

#: 盖掉 backend/.env 里的值：供应商换成“本应用自己的服务器”那两种（数据去向说明据此不写第三方），
#: 密钥和代理清空。这样即使以后新增的功能漏换了替身，也没有密钥可以调用付费服务。
SAFE_PROVIDERS = {
    "stt_provider": "local_whisper",
    "ai_provider": "ollama",
    "extraction_model": FAKE_MODEL_ID,
    "summary_model": FAKE_MODEL_ID,
    # 名片：正式代码里已有的替身，返回同一张虚构名片；默认关闭，界面没有“拍名片”。
    "card_recognizer": "stub",
    "card_stub_file": "",
    **dict.fromkeys(
        (
            "groq_api_key",
            "dashscope_api_key",
            "openrouter_api_key",
            "deepseek_api_key",
            "provider_http_proxy",
        ),
        "",
    ),
}


def create_device_test_app(settings: Settings | None = None, audio_dir: str | None = None):
    """装配真机测试应用；两个参数只给测试用，平时从环境变量读取。"""
    settings = settings or Settings(**SAFE_PROVIDERS)
    if settings.app_env not in TEST_CLOCK_ENVIRONMENTS:
        raise UnsafeConfiguration(
            "Device-test mode stores recordings and returns fictional results; it is only allowed "
            "when APP_ENV is development or test."
        )
    directory = audio_directory(
        os.environ.get(AUDIO_DIR_VARIABLE, "") if audio_dir is None else audio_dir
    )
    application = create_app(settings)
    adapter = FakeModelAdapter(FAKE_MODEL_ID, settings.prompt_version)
    application.state.extractor = application.state.summarizer = adapter
    application.state.email_writer = JsonEmailWriter(adapter)

    # 正式应用在 lifespan 里才创建转写适配器，所以要等它启动完再换。
    start_application = application.router.lifespan_context

    @asynccontextmanager
    async def lifespan(running: FastAPI):
        async with start_application(running) as state:
            running.state.transcriber = FakeTranscriber(directory)
            logger.warning(
                "DEVICE TEST MODE: recordings are SAVED to %s; transcription and AI results are "
                "fictional. Fictional speech only.",
                directory,
            )
            yield state

    application.router.lifespan_context = lifespan
    # 最后加的在最外层；它只抄写应用读到的字节，不提前读请求体。
    application.add_middleware(AudioDumpMiddleware, directory=directory)
    return application


def __getattr__(name: str):
    """第一次取 ``app`` 时才创建（PEP 562）：uvicorn 照常拿到应用，测试导入本模块没有副作用。"""
    if name == "app":
        application = create_device_test_app()
        globals()["app"] = application
        return application
    raise AttributeError(name)
