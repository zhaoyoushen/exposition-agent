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
    #: 打开 v2 之前必须先修好（Designer 验收 df19a5c、QA，2026-12-24；
    #: 见 docs/开发记录.md 同日条目）：
    #: 1. 改过字段再点“确认客户资料”时先存草稿；之后服务器返回 SPLIT_UNDECIDED，页面没有用上
    #:    刚存好的草稿：提示块和红字不出现，反而出现一条假的“有新的整理结果”，下一次确认或存草稿
    #:    弹出“被别人改过”、写的是用户自己的名字。存成功后确认被 4xx 拒绝、以及没读到新版本时
    #:    点返回再“存草稿再离开”，也是同样的问题。
    #: 2. 打开 v2 后，模型输出缺少 customers 字段或类型不对，整次运行按 INVALID_MODEL_OUTPUT 失败；
    #:    应该是没有提示、照常生成草稿。
    #: 3. 成员拆分别人建的客户后，留下一个空客户：卡片显示“未命名客户”，详情显示“等待整理结果”，
    #:    没有任何说明。导出摘要把它算作未确认，待处理数却不算。（QA，4aa7082）
    #: 4. 多位客户提示块里的长名字在 360 宽下溢出：40 个不带空格的拉丁字母、60 个带空格的，
    #:    或 24 个汉字起就溢出，最多横向滚动 92px。（QA，4aa7082）
    #: 5. 两人同时拆分同一条记录，后一个人看到“请求的资源不存在。”，按钮和提示块还是旧的，
    #:    没有说明这条已经被拆分过。（QA，4aa7082）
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
    - ``APP_ENV=production`` 时 ``STT_PROVIDER`` 只能是 local_whisper 或 dashscope_fun_asr。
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
