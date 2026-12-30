"""EA-SEC-02：追踪开关存在时，AI 处理不得产生任何 LangSmith 外发；生产环境拒绝启动。

不联网：模型 HTTP 用 httpx.MockTransport，LangSmith 出口全部打桩计数。
对照用例证明桩是有效的——关闭防线后同样的调用确实会挂上 LangSmith tracer。
"""

import ast
import asyncio
import json
import os
import re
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


@pytest.fixture(autouse=True)
def fresh_guard_state(monkeypatch: pytest.MonkeyPatch) -> None:
    """每个用例从干净的进程状态开始：没有“已警告过”的记录，也没有导入时记下的变量名，
    环境里没有 LangSmith 凭证/地址（开发机上遗留的变量不影响结果）。"""
    monkeypatch.setattr(tracing_guard, "_WARNED", set())
    monkeypatch.setattr(tracing_guard, "DETECTED_AT_IMPORT", [])
    monkeypatch.setattr(tracing_guard, "DESTINATIONS_AT_IMPORT", [])
    for name in TRACING_DESTINATIONS:
        monkeypatch.delenv(name, raising=False)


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


def test_development_warning_is_printed_once_per_process(monkeypatch, caplog):
    """同一个进程里多次 create_app（PO 2026-12-22：开发环境的警告出现两次）只警告一次；
    之后出现的另一个开关仍然会警告。"""
    monkeypatch.setattr(tracing_guard, "DETECTED_AT_IMPORT", ["LANGSMITH_TRACING"])
    with caplog.at_level("WARNING", logger="uvicorn.error"):
        create_app(Settings(_env_file=None, app_env="development"))
        create_app(Settings(_env_file=None, app_env="development"))
        assert caplog.text.count("!!!") == 1
        monkeypatch.setenv("LANGCHAIN_TRACING_V2", "true")
        create_app(Settings(_env_file=None, app_env="development"))
    assert caplog.text.count("!!!") == 2
    assert caplog.records[-1].getMessage().count("LANGSMITH_TRACING") == 0


@pytest.mark.parametrize("name", ["LANGSMITH_API_KEY", "LANGCHAIN_ENDPOINT"])
@pytest.mark.parametrize("at_import", [True, False])
def test_production_with_only_key_or_endpoint_warns_once_and_starts(
    monkeypatch, caplog, name, at_import
):
    """生产环境只配了 Key 或上报地址、开关没开：照常启动，警告一次，只写变量名不写值。"""
    if at_import:  # 导入时已被删除，靠导入时记下的名称
        monkeypatch.setattr(tracing_guard, "DESTINATIONS_AT_IMPORT", [name])
    else:
        monkeypatch.setenv(name, "secret-value-7f3a")
    with caplog.at_level("WARNING", logger="uvicorn.error"):
        create_app(Settings(_env_file=None, app_env="production"))
        create_app(Settings(_env_file=None, app_env="production"))
    warnings = [record.getMessage() for record in caplog.records if "!!!" in record.getMessage()]
    assert len(warnings) == 1
    assert name in warnings[0] and "secret-value-7f3a" not in caplog.text
    assert name not in os.environ


def test_key_or_endpoint_alone_is_silent_outside_production(monkeypatch, caplog):
    monkeypatch.setenv("LANGSMITH_API_KEY", "secret-value-7f3a")
    with caplog.at_level("WARNING", logger="uvicorn.error"):
        create_app(Settings(_env_file=None, app_env="development"))
    assert "!!!" not in caplog.text
    assert "LANGSMITH_API_KEY" not in os.environ


def test_production_with_switch_and_key_still_refuses(monkeypatch):
    monkeypatch.setenv("LANGSMITH_TRACING", "true")
    monkeypatch.setenv("LANGSMITH_API_KEY", "secret-value-7f3a")
    with pytest.raises(TracingConfiguredError) as error:
        create_app(Settings(_env_file=None, app_env="production"))
    assert "secret-value-7f3a" not in str(error.value)


# ---- 静态检查（PO 2026-12-22）：产品代码不能显式打开追踪
#
# 运行时的防线管的是环境变量；这里管的是代码自己动手的写法——有人在 src 里写
# ``tracing_context(enabled=True)``、``@traceable``、自己建 ``LangChainTracer`` 或
# ``langsmith.Client``、把开关写成 true，都会绕过或抵消防线。
# 只扫描 backend/src（进生产镜像的代码），不扫描测试。
# 这是文本检查：拼接字符串、动态导入之类故意绕开的写法挡不住，靠评审和上面的外发用例。

SRC = BACKEND / "src"
GUARD_FILE = "app/shared/infrastructure/tracing_guard.py"
_SWITCH_NAMES = "|".join(sorted(TRACING_SWITCHES, key=len, reverse=True))
FORBIDDEN_IN_PRODUCT_CODE = {
    "langsmith tracing API": re.compile(
        r"\b(tracing_context|traceable|tracing_v2_enabled|collect_runs|LangChainTracer"
        r"|wait_for_all_tracers|register_configure_hook)\b"
    ),
    "langsmith client": re.compile(
        r"\blangsmith\.(client|Client|wrappers)\b|\bfrom\s+langsmith(\.\w+)*\s+import\b"
        r"|\bimport\s+langsmith\b"
    ),
    "tracing override not False": re.compile(r"\bconfigure\(\s*enabled\s*=\s*(?!False\b)"),
    "tracing switch literal": re.compile(rf"""["'](?:{_SWITCH_NAMES})["']"""),
}
# tracing_guard.py 是唯一可以碰 langsmith 的文件，而且只能这样写（关闭）。
GUARD_ALLOWED = {
    "    from langsmith import run_trees",
    "    run_trees.configure(enabled=False, client=None)",
    '    "LANGCHAIN_HANDLER",',
}


def docstring_lines(text: str) -> set[int]:
    """模块、类、函数 docstring 占的行号：说明文字里会提到这些名字，不算代码。"""
    try:
        tree = ast.parse(text)
    except SyntaxError:  # 反例是单独一行，不一定能解析；那就一行也不跳过
        return set()
    lines: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Module | ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef):
            first = node.body[0] if node.body else None
            if (
                isinstance(first, ast.Expr)
                and isinstance(first.value, ast.Constant)
                and isinstance(first.value.value, str)
            ):
                lines.update(range(first.lineno, (first.end_lineno or first.lineno) + 1))
    return lines


def explicit_tracing_problems(relative: str, text: str) -> list[str]:
    """返回一个产品代码文件里显式打开（或可能打开）追踪的写法，每项写明文件、行号和种类。

    不看 docstring 和 ``#`` 注释；其余每一行（包括普通字符串）都检查。
    """
    problems = []
    skipped = docstring_lines(text)
    for number, line in enumerate(text.splitlines(), 1):
        if number in skipped or (relative == GUARD_FILE and line in GUARD_ALLOWED):
            continue
        for kind, pattern in FORBIDDEN_IN_PRODUCT_CODE.items():
            if pattern.search(line.split("#", 1)[0]):
                problems.append(f"{relative}:{number}: {kind}")
    return problems


def test_product_code_never_turns_tracing_on():
    files = sorted(SRC.rglob("*.py"))
    assert len(files) > 20 and (SRC / GUARD_FILE) in files  # 确实扫到了产品代码
    problems = []
    for path in files:
        relative = path.relative_to(SRC).as_posix()
        problems += explicit_tracing_problems(relative, path.read_text(encoding="utf-8"))
    assert problems == []


@pytest.mark.parametrize(
    "line",
    [
        "with tracing_context(enabled=True):",
        "@traceable",
        "from langchain_core.tracers.context import tracing_v2_enabled",
        "callbacks=[LangChainTracer()]",
        "client = langsmith.Client()",
        "from langsmith import Client",
        "import langsmith",
        "run_trees.configure(enabled=True)",
        "run_trees.configure(enabled=flag)",
        'os.environ["LANGSMITH_TRACING"] = "true"',
        "os.environ.setdefault('LANGCHAIN_TRACING_V2', 'true')",
    ],
)
def test_static_check_catches_explicit_tracing(line):
    """检查本身有效：这些写法放进任何产品文件（包括 tracing_guard.py）都会被报出来。"""
    assert explicit_tracing_problems("app/modules/leads/x.py", line) != []
    assert explicit_tracing_problems(GUARD_FILE, "    " + line) != []
    # 放在函数体里（能解析的完整文件）同样报；只写在 docstring 里不报。
    in_function = f"def f():\n    {line}\n" + ("        pass\n" if line.endswith(":") else "")
    if not line.startswith("@"):
        assert explicit_tracing_problems("app/x.py", in_function) != []
    assert explicit_tracing_problems("app/x.py", f"def f():\n    '''doc: {line} '''\n") == []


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
        "from app.shared.infrastructure.tracing_guard import DESTINATIONS_AT_IMPORT\n"
        "assert DESTINATIONS_AT_IMPORT == ['LANGSMITH_API_KEY']\n"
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
        # 子进程的错误信息有中文。让它固定输出 UTF-8、这边按 UTF-8 读，结果就不取决于系统代码页：
        # 中文 Windows（GBK）上，子进程和父进程用的编码不一致时，读输出的线程会抛
        # UnicodeDecodeError（本机不设任何环境变量也要能通过）。
        "PYTHONIOENCODING": "utf-8",
    }
    result = subprocess.run(
        [sys.executable, "-c", "import app.main"],
        cwd=BACKEND / "src",
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    assert result.returncode != 0
    assert "TracingConfiguredError" in result.stderr
