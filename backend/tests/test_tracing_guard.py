"""EA-SEC-02：追踪开关存在时，AI 处理不得产生任何 LangSmith 外发；生产环境拒绝启动。

不联网：模型 HTTP 用 httpx.MockTransport，LangSmith 出口全部打桩计数。
对照用例证明桩是有效的——关闭防线后同样的调用确实会挂上 LangSmith tracer。
"""

import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path

import httpx
import langsmith.client
import pytest
import requests
from langchain_core.callbacks.manager import CallbackManager
from langchain_core.tracers.langchain import LangChainTracer
from langsmith import run_trees
from pydantic import SecretStr

from app.main import create_app
from app.modules.leads.application.contracts import ExtractionInput, LeadFieldsV1
from app.modules.leads.infrastructure.deepseek import DeepSeekAdapter
from app.modules.leads.infrastructure.structured import invoke_extraction
from app.shared.infrastructure import tracing_guard
from app.shared.infrastructure.config import Settings
from app.shared.infrastructure.tracing_guard import (
    TRACING_DESTINATIONS,
    TRACING_SWITCHES,
    TracingConfiguredError,
)

BACKEND = Path(__file__).resolve().parents[1]
CUSTOMER_TEXT = "虚构客户 张三 电话 13800000000 明天联系"


def enable_all_tracing(monkeypatch: pytest.MonkeyPatch) -> None:
    """模拟 QA 场景：所有开关打开，并配置一个假的上报地址和密钥。"""
    for name in TRACING_SWITCHES:
        monkeypatch.setenv(name, "true")
    monkeypatch.setenv("LANGSMITH_API_KEY", "lsv2-fake")
    monkeypatch.setenv("LANGSMITH_ENDPOINT", "http://tracing.invalid")


@pytest.fixture
def egress(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """把 LangSmith 可能的出口全部换成计数桩；任何一次调用都会被记录下来。"""
    calls: list[str] = []

    def spy(name, original=None):
        def wrapper(*args, **kwargs):
            calls.append(name)
            if original is not None:
                return original(*args, **kwargs)
            raise AssertionError(f"unexpected tracing egress: {name}")

        return wrapper

    monkeypatch.setattr(
        LangChainTracer, "__init__", spy("LangChainTracer.__init__", LangChainTracer.__init__)
    )
    monkeypatch.setattr(langsmith.client.Client, "__init__", spy("Client.__init__"))
    for method in ("create_run", "update_run", "batch_ingest_runs", "multipart_ingest"):
        monkeypatch.setattr(langsmith.client.Client, method, spy(f"Client.{method}"))
    monkeypatch.setattr(requests.Session, "request", spy("requests.Session.request"))
    return calls


def model_response(request: httpx.Request) -> httpx.Response:
    body = json.loads(request.content)
    assert CUSTOMER_TEXT in body["messages"][1]["content"]  # 确认客户原文确实经过了 LangChain 链
    fields = {**dict.fromkeys(LeadFieldsV1.model_fields), "contact_name": "张三"}
    return httpx.Response(
        200,
        json={
            "model": "fake-model",
            "choices": [{"message": {"content": json.dumps(fields)}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1},
        },
    )


def run_processing() -> None:
    """走真实的 LangChain Runnable 管道（prompt | RunnableLambda），只把模型 HTTP 替换掉。"""
    from datetime import UTC, datetime

    source = ExtractionInput(
        CUSTOMER_TEXT, datetime(2026, 9, 12, tzinfo=UTC), "Europe/Paris", "虚构展", "", ""
    )
    item = DeepSeekAdapter(SecretStr("fake-key"), "deepseek-flash")

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(model_response)) as client:
            result = await invoke_extraction(item.build_chain(client), source, item.model_id)
        assert result.fields.contact_name == "张三"

    asyncio.run(run())


def test_processing_with_tracing_env_makes_no_tracing_call(monkeypatch, egress):
    enable_all_tracing(monkeypatch)
    create_app(Settings(_env_file=None, app_env="development"))

    for name in TRACING_SWITCHES:
        assert os.environ[name] == "false"
    for name in TRACING_DESTINATIONS:
        assert name not in os.environ
    assert not any(isinstance(h, LangChainTracer) for h in CallbackManager.configure().handlers)

    # 即使启动后又有人把 v2 开关写回 true，进程级覆盖仍然生效。
    # （v1 的 LANGCHAIN_TRACING/HANDLER 在 v2 关闭时会让 langchain-core 直接抛错而非外发，
    # 启动清理已把它们改写为 false，这里不再重复验证。）
    for name in ("LANGSMITH_TRACING", "LANGSMITH_TRACING_V2", "LANGCHAIN_TRACING_V2"):
        monkeypatch.setenv(name, "true")
    monkeypatch.setenv("LANGSMITH_API_KEY", "lsv2-fake")
    monkeypatch.setenv("LANGSMITH_ENDPOINT", "http://tracing.invalid")
    run_processing()
    assert egress == []


def test_control_without_guard_tracer_would_attach(monkeypatch, egress):
    """对照：撤掉进程级覆盖、保留开关，LangChain 会尝试创建 tracer 和 LangSmith 客户端。

    说明上面的桩能捕获真实出口，"egress == []" 不是因为桩失效。
    """
    enable_all_tracing(monkeypatch)
    for name in ("LANGCHAIN_OTEL_ENABLED", "LANGSMITH_OTEL_ENABLED", "LANGCHAIN_HANDLER"):
        monkeypatch.delenv(name)
    for name in ("LANGCHAIN_OTEL_ONLY", "LANGSMITH_OTEL_ONLY", "LANGCHAIN_TRACING"):
        monkeypatch.delenv(name)
    run_trees.configure(enabled=None)
    try:
        CallbackManager.configure()
        assert egress[:2] == ["LangChainTracer.__init__", "Client.__init__"]
    finally:
        run_trees.configure(enabled=False)


def test_production_with_tracing_switch_refuses_to_start(monkeypatch):
    monkeypatch.setenv("LANGCHAIN_TRACING_V2", "true")
    with pytest.raises(TracingConfiguredError, match="LANGCHAIN_TRACING_V2"):
        create_app(Settings(_env_file=None, app_env="production"))


def test_production_refuses_when_switch_was_scrubbed_at_import(monkeypatch):
    """导入时环境已被改写为 false；生产检查必须依据导入时记录的原始开关。"""
    monkeypatch.setattr(tracing_guard, "DETECTED_AT_IMPORT", ["LANGSMITH_TRACING"])
    with pytest.raises(TracingConfiguredError, match="LANGSMITH_TRACING"):
        create_app(Settings(_env_file=None, app_env="production"))


def test_production_with_explicit_false_starts(monkeypatch):
    monkeypatch.setenv("LANGSMITH_TRACING", "false")
    monkeypatch.setenv("LANGCHAIN_TRACING_V2", "")
    create_app(Settings(_env_file=None, app_env="production"))


def test_development_with_tracing_switch_warns_and_continues(monkeypatch, caplog):
    monkeypatch.setenv("LANGSMITH_TRACING", "true")
    with caplog.at_level("WARNING", logger="uvicorn.error"):
        create_app(Settings(_env_file=None, app_env="development"))
    assert "LANGSMITH_TRACING" in caplog.text
    assert os.environ["LANGSMITH_TRACING"] == "false"


def test_env_is_scrubbed_before_any_langchain_import():
    """新进程里先设开关再导入 app：app/__init__ 必须在 langchain 导入之前完成清理。"""
    env = {
        **os.environ,
        "LANGSMITH_TRACING": "true",
        "LANGCHAIN_TRACING_V2": "true",
        "LANGSMITH_API_KEY": "lsv2-fake",
        "APP_ENV": "development",
    }
    code = (
        "import sys, os\n"
        "import app\n"
        "assert 'langchain_core' not in sys.modules and 'langsmith' not in sys.modules\n"
        "assert os.environ['LANGSMITH_TRACING'] == 'false'\n"
        "assert os.environ['LANGCHAIN_TRACING_V2'] == 'false'\n"
        "assert 'LANGSMITH_API_KEY' not in os.environ\n"
        "from app.shared.infrastructure.tracing_guard import DETECTED_AT_IMPORT\n"
        "assert set(DETECTED_AT_IMPORT) == {'LANGSMITH_TRACING', 'LANGCHAIN_TRACING_V2'}\n"
    )
    subprocess.run(
        [sys.executable, "-c", code], cwd=BACKEND / "src", env=env, check=True, timeout=60
    )


def test_production_process_exits_on_import(monkeypatch):
    """模拟容器启动：APP_ENV=production 且带追踪开关时，导入 app.main 直接失败。"""
    env = {
        **os.environ,
        "APP_ENV": "production",
        "LANGSMITH_TRACING": "true",
    }
    result = subprocess.run(
        [sys.executable, "-c", "import app.main"],
        cwd=BACKEND / "src",
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert result.returncode != 0
    assert "TracingConfiguredError" in result.stderr
