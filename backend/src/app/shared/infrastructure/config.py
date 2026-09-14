"""读取环境配置，职责类似 .NET 的配置绑定与 Options。"""

from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr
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
    groq_api_key: SecretStr = SecretStr("")
    stt_model: Literal["whisper-large-v3", "whisper-large-v3-turbo"] = "whisper-large-v3"
    database_url: SecretStr = SecretStr("")
    migration_database_url: SecretStr = SecretStr("")
    openrouter_api_key: SecretStr = SecretStr("")
    extraction_model: str = ""
    summary_model: str = ""
    prompt_version: Literal["lead-extraction-v1"] = "lead-extraction-v1"
