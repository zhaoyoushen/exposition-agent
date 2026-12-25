"""启动时选择语音转写供应商，类似 .NET 在 Program.cs 注册接口实现。

输入为已校验配置和转写专用 HTTP 客户端（PROVIDER 用途，见 outbound.py）；
返回 SpeechTranscriber 端口实现。
工厂本身不联网，缺密钥仍由适配器返回安全错误码，保留已上传录音。
新增供应商只需在这里装配适配器，不改转写用例或路由。
"""

import httpx

from app.modules.capture.application.contracts import SpeechTranscriber
from app.modules.capture.infrastructure.dashscope_fun_asr import DashScopeFunASRTranscriber
from app.modules.capture.infrastructure.local_whisper import LocalWhisperTranscriber
from app.modules.capture.infrastructure.transcriber import GroqSpeechTranscriber
from app.shared.infrastructure.config import Settings


def create_transcriber(settings: Settings, client: httpx.AsyncClient) -> SpeechTranscriber:
    """按 STT_PROVIDER 装配适配器；供应商密钥只传给对应实现。"""
    if settings.stt_provider == "groq":
        return GroqSpeechTranscriber(
            client, settings.groq_api_key.get_secret_value(), settings.stt_model
        )
    if settings.stt_provider == "local_whisper":
        return LocalWhisperTranscriber(
            settings.stt_local_model_path,
            threads=settings.stt_local_threads,
            language=settings.stt_local_language,
        )
    if settings.stt_provider == "dashscope_fun_asr":
        return DashScopeFunASRTranscriber(client, settings.dashscope_api_key.get_secret_value())
    raise ValueError("Unsupported STT_PROVIDER")
