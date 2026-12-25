"""读取环境配置，职责类似 .NET 的配置绑定与 Options。"""

from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

import httpx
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
        # 校验失败的报错不带输入值：密钥和代理地址不会随启动错误进日志。
        hide_input_in_errors=True,
    )

    app_env: Literal["development", "test", "production"] = "development"
    app_name: str = "Exhibition Leads API"
    supabase_url: str = "http://127.0.0.1:54321"
    supabase_publishable_key: SecretStr = SecretStr("")
    stt_provider: Literal["groq", "local_whisper", "dashscope_fun_asr"] = "local_whisper"
    groq_api_key: SecretStr = SecretStr("")
    dashscope_api_key: SecretStr = SecretStr("")
    stt_model: Literal["whisper-large-v3", "whisper-large-v3-turbo"] = "whisper-large-v3"
    stt_local_model_path: str = ""
    stt_local_threads: int = Field(default=4, ge=1, le=16)
    stt_local_language: Literal["zh", "en", "auto"] = "zh"
    #: 名片识别（EA-09）。disabled：界面不显示“拍名片”；stub：本地替身，不识别图片，返回虚构文字，
    #: 只能用在 development / test。真实提供方要等 owner 批准付费后再加。
    card_recognizer: Literal["disabled", "stub"] = "disabled"
    #: 替身的对照表（JSON：照片 SHA-256 → 文字）；为空时总是返回同一张虚构名片。
    card_stub_file: str = ""
    database_url: SecretStr = SecretStr("")
    migration_database_url: SecretStr = SecretStr("")
    openrouter_api_key: SecretStr = SecretStr("")
    ai_provider: Literal["openrouter", "deepseek", "ollama"] = "openrouter"
    deepseek_api_key: SecretStr = SecretStr("")
    ollama_base_url: str = "http://127.0.0.1:11434"
    ollama_num_ctx: int = Field(default=16384, ge=2048, le=131072)
    extraction_model: str = ""
    summary_model: str = ""
    #: 外部模型和转写供应商的 HTTP 代理（EA-SEC-07）；空值不走代理。可以带用户名密码，按密钥处理。
    #: 核对用户令牌和 Ollama 永远不走代理（shared/infrastructure/outbound.py）。
    provider_http_proxy: SecretStr = SecretStr("")
    #: 提取提示词和输出 schema 的版本组（contracts.VERSION_FAMILIES）。v2 多检测一段记录里的
    #: 多位客户（EA-12）。默认保持 v1：v2 要先在 M1 模型上跑完真实语料、owner 批准后才改默认。
    #:
    #: 打开 v2 之前必须先修好的清单（Designer 验收 df19a5c、QA 对 4aa7082 的最终报告，2026-12-24；
    #: 见 docs/开发记录.md）。五条都已在 EA-12 v2 修复的 PR 里修好，默认仍是 v1：
    #: 1. 两步确认存草稿成功、确认被拒绝（SPLIT_UNDECIDED、其他 4xx）时页面用上存好的那一份——已修。
    #: 2. 模型输出缺少 customers 或不是列表：照常生成草稿、不出提示、记一条不含内容的警告——已修。
    #:    名单里不合格的项单独丢掉，重复的客户（名字相同、说明不冲突）合并，再取前 5 位，
    #:    剩 2 位及以上才出提示（PO 2026-12-24，contracts.lenient_mentions）。
    #: 3. 成员拆空同事建的客户：从没确认过、没有记录、没有待确认草稿时随拆分删除（tb0010）——已修。
    #: 4. 多位客户提示块里的长名字在块里折行，360 宽不横向滚动——已修。
    #: 5. 两人同时拆分：后到的人看到“这条记录已经被拆分了”面板（409 SPLIT_PROMPT_DECIDED）——已修。
    #:    后到的请求在锁前或锁后读到“已决定”都一样：锁后客户已随拆分删除时重新读提示，
    #:    已决定 → 409，仍未决定 → 404（LeadService._prompt_lead_locked）。
    prompt_version: Literal["lead-extraction-v1", "lead-extraction-v2"] = "lead-extraction-v1"
    # 后台 AI 整理（EA-05）：一个 API 进程里同时进行的模型调用上限。
    processing_concurrency: int = Field(default=4, ge=1, le=32)
    # 只用于测试（EA-08 验收 16，架构师 Q15）：手机上报的采集时间最多可以比服务器收到时间
    # 晚这么多天而不被校正，供基准日期在未来的 QA 语料使用。0 = 正常的 5 分钟上限。
    # 只放宽未来上限，不平移时钟。
    # 非 0 时只允许 APP_ENV=development/test，否则拒绝启动（enforce_startup_policies）。
    capture_max_future_days: int = Field(default=0, ge=0, le=3650)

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

    @field_validator("provider_http_proxy")
    @classmethod
    def provider_proxy_url(cls, value: SecretStr) -> SecretStr:
        """只接受 http(s)://[用户:密码@]主机[:端口]；错误信息不含地址，它可能带密码。"""
        url = value.get_secret_value().strip()
        if not url:
            return SecretStr("")
        try:
            parsed = urlsplit(url)
            httpx.URL(url)
            valid = (
                parsed.scheme in {"http", "https"}
                and bool(parsed.hostname)
                and parsed.port != 0
                and not any(char.isspace() for char in url)
                and parsed.path in {"", "/"}
                and not parsed.query
                and not parsed.fragment
            )
        except (ValueError, httpx.InvalidURL):
            valid = False
        if not valid:
            raise ValueError("PROVIDER_HTTP_PROXY 必须是不含路径的 http 或 https 代理地址")
        return SecretStr(url)


#: 允许 CAPTURE_MAX_FUTURE_DAYS 不为 0 的环境（白名单：写错的环境名也不会放行）。
TEST_CLOCK_ENVIRONMENTS = frozenset({"development", "test"})
#: 生产环境允许的转写服务（transient-transcription 只服务这两种；数据去向说明也只有这两种写法）。
PRODUCTION_STT_PROVIDERS = frozenset({"local_whisper", "dashscope_fun_asr"})


class UnsafeConfiguration(RuntimeError):
    """配置不允许在当前环境启动。"""


def enforce_startup_policies(settings: Settings) -> None:
    """启动前的配置检查（架构师 Q15、Q21）。不通过就抛异常，API 不启动。

    - ``CAPTURE_MAX_FUTURE_DAYS`` 不为 0 时 ``APP_ENV`` 必须正好是 development 或 test；
    - ``APP_ENV=production`` 时 ``STT_PROVIDER`` 只能是 local_whisper 或 dashscope_fun_asr；
    - ``CARD_RECOGNIZER=stub`` 时 ``APP_ENV`` 必须是 development 或 test：替身返回虚构联系人。
    """
    if settings.capture_max_future_days and settings.app_env not in TEST_CLOCK_ENVIRONMENTS:
        raise UnsafeConfiguration(
            "CAPTURE_MAX_FUTURE_DAYS is test-only; it must be 0 unless APP_ENV is "
            "development or test."
        )
    if settings.app_env == "production" and settings.stt_provider not in PRODUCTION_STT_PROVIDERS:
        raise UnsafeConfiguration(
            "STT_PROVIDER must be local_whisper or dashscope_fun_asr when APP_ENV is production."
        )
    if settings.card_recognizer == "stub" and settings.app_env not in TEST_CLOCK_ENVIRONMENTS:
        raise UnsafeConfiguration(
            "CARD_RECOGNIZER=stub returns fictional contacts; it is only allowed when APP_ENV is "
            "development or test."
        )
