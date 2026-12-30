"""EA-08 的配置规则（不需要数据库）：测试时钟（Q15）、生产环境的转写服务和数据去向表（Q21）。"""

from datetime import UTC, datetime, timedelta
from typing import get_args

import pytest

from app.modules.leads.domain.capture_time import (
    MAX_FUTURE,
    capture_max_future,
    resolve_captured_at,
)
from app.shared.infrastructure import data_flow
from app.shared.infrastructure.config import (
    Settings,
    UnsafeConfiguration,
    enforce_startup_policies,
)

RECEIVED = datetime(2026, 12, 23, 10, 0, tzinfo=UTC)


def settings(**values) -> Settings:
    return Settings(_env_file=None, **values)


@pytest.mark.parametrize("env", ["development", "test"])
def test_test_clock_is_allowed_only_in_development_and_test(env):
    enforce_startup_policies(settings(app_env=env, capture_max_future_days=400))


def test_test_clock_refuses_production():
    with pytest.raises(UnsafeConfiguration):
        enforce_startup_policies(settings(app_env="production", capture_max_future_days=1))
    enforce_startup_policies(settings(app_env="production", capture_max_future_days=0))


def test_unknown_environment_names_are_rejected_before_the_guard():
    # APP_ENV 是枚举：写错的名字在读配置时就失败，不会被当成允许的环境。
    with pytest.raises(ValueError):
        settings(app_env="staging", capture_max_future_days=1)


def test_test_clock_relaxes_only_the_future_limit():
    relaxed = capture_max_future(settings(capture_max_future_days=30))
    assert relaxed == timedelta(days=30)
    assert capture_max_future(settings()) == MAX_FUTURE
    future = RECEIVED + timedelta(days=20)
    assert resolve_captured_at(future, RECEIVED, relaxed) == (future, False)
    assert resolve_captured_at(future, RECEIVED) == (RECEIVED, True)  # 默认照旧校正
    too_far = RECEIVED + timedelta(days=31)
    assert resolve_captured_at(too_far, RECEIVED, relaxed) == (RECEIVED, True)
    # 没有上报手机时间时仍用收到时间：不平移时钟。
    assert resolve_captured_at(None, RECEIVED, relaxed) == (RECEIVED, False)
    old = RECEIVED - timedelta(days=91)
    assert resolve_captured_at(old, RECEIVED, relaxed) == (RECEIVED, True)


@pytest.mark.parametrize("provider", ["local_whisper", "dashscope_fun_asr"])
def test_production_accepts_the_two_served_transcription_providers(provider):
    enforce_startup_policies(settings(app_env="production", stt_provider=provider))


def test_production_refuses_other_transcription_providers():
    with pytest.raises(UnsafeConfiguration):
        enforce_startup_policies(settings(app_env="production", stt_provider="groq"))
    enforce_startup_policies(settings(app_env="development", stt_provider="groq"))


def _accepted(field: str) -> set[str]:
    return set(get_args(Settings.model_fields[field].annotation))


def test_every_accepted_provider_has_a_data_flow_row():
    assert _accepted("stt_provider") <= set(data_flow.TRANSCRIPTION)
    assert _accepted("ai_provider") <= set(data_flow.EXTRACTION)
    assert _accepted("card_recognizer") - {"disabled"} <= set(data_flow.CARD_RECOGNITION)


def test_the_card_stub_is_refused_in_production_and_off_by_default():
    assert settings().card_recognizer == "disabled"
    enforce_startup_policies(settings(app_env="test", card_recognizer="stub"))
    enforce_startup_policies(settings(app_env="production"))
    with pytest.raises(UnsafeConfiguration):
        enforce_startup_policies(settings(app_env="production", card_recognizer="stub"))


def test_data_flow_rows():
    flow = data_flow.data_flow("local_whisper", "openrouter")
    assert flow["transcription"] == {
        "recipient": "own_server",
        "name": "",
        "outside_mainland_china": False,
    }
    assert flow["extraction"]["recipient"] == "third_party"
    assert flow["extraction"]["outside_mainland_china"] is True
    assert "OpenRouter" in flow["extraction"]["name"]
    assert data_flow.data_flow("dashscope_fun_asr", "ollama") == {
        "transcription": {
            "recipient": "third_party",
            "name": "阿里云百炼",
            "outside_mainland_china": False,
        },
        "extraction": {"recipient": "own_server", "name": "", "outside_mainland_china": False},
        "card": None,
    }
    assert data_flow.data_flow("local_whisper", "ollama", "stub")["card"] == {
        "recipient": "own_server",
        "name": "",
        "outside_mainland_china": False,
    }
    assert data_flow.data_flow("local_whisper", "deepseek")["extraction"] == {
        "recipient": "third_party",
        "name": "DeepSeek",
        "outside_mainland_china": False,
    }
    # 表里没有的值：第三方、在境外、名字用原始值（最保守）。
    assert data_flow.destination(data_flow.EXTRACTION, "new-vendor") == {
        "recipient": "third_party",
        "name": "new-vendor",
        "outside_mainland_china": True,
    }


def test_relative_dates_use_the_capture_time_of_the_trigger():
    """EA-08 验收 14：断网 3 天后才同步的“明天”，按存下那天的明天解析。"""
    from app.modules.leads.application.context import ContextBuilder

    captured = datetime(2026, 3, 9, 10, 0, tzinfo=UTC)
    received = captured + timedelta(days=3)
    record = {
        "sequence": 1,
        "content": "明天发报价",
        "recorded_at": received,
        "captured_at": captured,
    }
    built = ContextBuilder().build(
        [record],
        {"confirmed_data": None},
        None,
        {"timezone": "Europe/Berlin", "name": "虚构展会"},
        {"company_background": "", "product_glossary": ""},
        [],
        0,
    )
    assert built.recorded_at == captured
