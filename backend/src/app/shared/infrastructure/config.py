"""读取环境配置，职责类似 .NET 的配置绑定与 Options。"""

from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from pydantic import Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_ROOT = Path(__file__).resolve().parents[4]


class Settings(BaseSettings):
    """启动时验证配置，错误配置直接失败，不带病运行。

    环境变量优先于 .env；绝对路径确保从不同目录启动也能读到同一份配置。
    M0 默认即可运行，不提前要求尚未接入的数据库或模型密钥。
    """

    model_config = SettingsConfigDict(
        env_file=BACKEND_ROOT / ".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_env: Literal["development", "test", "production"] = "development"
    app_name: str = "Exhibition Leads API"
    supabase_url: str = "http://127.0.0.1:54321"
    supabase_publishable_key: SecretStr = SecretStr("")
    supabase_storage_key: SecretStr = SecretStr("")
    audio_retention_days: int = Field(default=7, ge=1, le=365)
    stt_provider: Literal["groq", "local_whisper", "dashscope_fun_asr"] = "local_whisper"
    groq_api_key: SecretStr = SecretStr("")
    dashscope_api_key: SecretStr = SecretStr("")
    stt_model: Literal["whisper-large-v3", "whisper-large-v3-turbo"] = "whisper-large-v3"
    stt_local_model_path: str = ""
    stt_local_threads: int = Field(default=4, ge=1, le=16)
    stt_local_language: Literal["zh", "en", "auto"] = "zh"
    database_url: SecretStr = SecretStr("")
    migration_database_url: SecretStr = SecretStr("")
    openrouter_api_key: SecretStr = SecretStr("")
    ai_provider: Literal["openrouter", "deepseek", "ollama", "dashscope"] = "openrouter"
    deepseek_api_key: SecretStr = SecretStr("")
    # 百炼文本复用 dashscope_api_key；默认北京地域，新加坡需换成对应地域 Key。
    dashscope_base_url: str = "https://dashscope.aliyuncs.com/compatible-mode/v1"
    ollama_base_url: str = "http://127.0.0.1:11434"
    ollama_num_ctx: int = Field(default=16384, ge=2048, le=131072)
    extraction_model: str = ""
    summary_model: str = ""
    prompt_version: Literal["lead-extraction-v1"] = "lead-extraction-v1"

    @field_validator("ollama_base_url")
    @classmethod
    def ollama_origin(cls, value: str) -> str:
        """只允许服务根地址，拒绝嵌入密钥、查询参数或重复 API 路径。"""
        parsed = urlsplit(value)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.username
            or parsed.password
            or parsed.query
            or parsed.fragment
            or parsed.path not in {"", "/"}
        ):
            raise ValueError("OLLAMA_BASE_URL 必须是不含凭证或路径的 HTTP(S) 服务地址")
        return value.rstrip("/")

    @field_validator("dashscope_base_url")
    @classmethod
    def dashscope_origin(cls, value: str) -> str:
        """密钥会随请求发出，因此只允许 HTTPS 且不含凭证、查询或片段。

        路径保留（如 /compatible-mode/v1），适配器自行拼接 /chat/completions。
        """
        parsed = urlsplit(value)
        if (
            parsed.scheme != "https"
            or not parsed.hostname
            or parsed.username
            or parsed.password
            or parsed.query
            or parsed.fragment
            or parsed.path.rstrip("/").endswith("/chat/completions")
        ):
            raise ValueError("DASHSCOPE_BASE_URL 必须是不含凭证的 HTTPS 兼容模式根地址")
        return value.rstrip("/")
