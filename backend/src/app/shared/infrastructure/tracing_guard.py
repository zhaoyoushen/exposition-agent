"""强制关闭 LangSmith/LangChain 追踪，防止客户内容经追踪通道离开系统。

背景：langchain-core 依赖 langsmith。只要进程环境里出现 ``LANGSMITH_TRACING=true``、
``LANGCHAIN_TRACING_V2=true`` 等开关，LangChain 在每次 Runnable 调用时都会自动挂上
``LangChainTracer`` 回调，把提示词（含客户原文）和模型输出批量上传到 LangSmith，
即使没有配置 API Key 也会尝试发送。本项目规定客户数据绝不经追踪外发。

两道防线：

1. ``scrub_tracing_environment``：在 ``app/__init__.py`` 里、任何 LangChain 导入之前执行，
   把所有追踪开关改写为 ``false``，并删除 LangSmith 凭证和自定义上报地址。
   langsmith 每次调用时读 ``os.environ``，所以改写环境变量即可让它判定“未启用”。
2. ``enforce_tracing_policy``：``create_app`` 启动时调用。生产环境发现过追踪开关就拒绝启动；
   开发/测试只打醒目警告。随后再次清理环境，并用 ``langsmith.configure(enabled=False)``
   设置进程级覆盖——它的优先级高于环境变量，即使之后有人再写入开关也不会挂 tracer。

.NET 类比：类似在 Program.cs 最早处强制移除某个 OpenTelemetry Exporter 的注册，
并在启动校验（``IValidateOptions``）里拒绝生产配置。差异：Python 没有 DI 容器统一管理
这类全局回调，LangChain 直接读进程环境变量，所以必须在“导入前”改环境，而不是只改配置对象。

本模块只依赖标准库，保证在 LangChain 导入之前可以安全导入。
"""

import logging
import os
from collections.abc import MutableMapping

logger = logging.getLogger("uvicorn.error")

# langsmith ``get_env_var`` 会依次查找 LANGSMITH_ 与 LANGCHAIN_ 两种前缀；
# langchain-core 另外检查旧版 v1 的 LANGCHAIN_TRACING / LANGCHAIN_HANDLER。
# OTEL_* 开关会让 langsmith 把运行数据通过 OpenTelemetry 导出，同样属于外发通道。
_SWITCH_SUFFIXES = ("TRACING", "TRACING_V2", "OTEL_ENABLED", "OTEL_ONLY")
TRACING_SWITCHES: tuple[str, ...] = (
    *(f"{prefix}_{suffix}" for suffix in _SWITCH_SUFFIXES for prefix in ("LANGSMITH", "LANGCHAIN")),
    "LANGCHAIN_HANDLER",
)

# 凭证和上报地址即使在追踪关闭时也不需要；删除后即使某处绕过开关也没有可用目的地/身份。
TRACING_DESTINATIONS: tuple[str, ...] = tuple(
    f"{prefix}_{suffix}"
    for suffix in ("API_KEY", "ENDPOINT", "RUNS_ENDPOINTS")
    for prefix in ("LANGSMITH", "LANGCHAIN")
)

_OFF_VALUES = {"", "0", "false", "no", "off"}


class TracingConfiguredError(RuntimeError):
    """生产环境配置了追踪开关；进程应退出，而不是带着可疑配置运行。"""


def detect_tracing_switches(environ: MutableMapping[str, str] | None = None) -> list[str]:
    """返回值为“开启”语义的追踪开关名称（只返回名称，不返回值，避免日志泄露配置）。

    ``false``/``0``/空值视为未开启，这样显式写 ``LANGSMITH_TRACING=false`` 的部署不会被拒绝。
    """
    env = os.environ if environ is None else environ
    return [
        name for name in TRACING_SWITCHES if env.get(name, "").strip().lower() not in _OFF_VALUES
    ]


def scrub_tracing_environment(environ: MutableMapping[str, str] | None = None) -> list[str]:
    """把追踪开关全部写成 ``false``、删除凭证与上报地址；返回清理前处于开启状态的开关。

    副作用：修改进程环境变量（默认 ``os.environ``）。幂等，可重复调用。
    写成 ``false`` 而不是删除：若之后有库补默认值或其他代码 ``setdefault``，显式 false 仍占位。
    """
    env = os.environ if environ is None else environ
    detected = detect_tracing_switches(env)
    for name in TRACING_SWITCHES:
        env[name] = "false"
    for name in TRACING_DESTINATIONS:
        env.pop(name, None)
    return detected


def detect_tracing_destinations(environ: MutableMapping[str, str] | None = None) -> list[str]:
    """返回环境里存在且非空的 LangSmith 凭证/上报地址变量名（只返回名称，不返回值）。"""
    env = os.environ if environ is None else environ
    return [name for name in TRACING_DESTINATIONS if env.get(name, "").strip()]


# app/__init__.py 导入时记录的结果。导入时已经把开关改写成 false，
# 若不保存，create_app 再检查时就看不到原始配置，生产拒绝启动会失效。
DETECTED_AT_IMPORT: list[str] = []
# 同理记下导入时存在的凭证/上报地址变量名（清理时已删除）：生产环境只配了 Key 或地址、
# 开关没开时要提醒一次（PO 2026-12-22），否则部署者不知道这些变量被丢弃了。
DESTINATIONS_AT_IMPORT: list[str] = []
# 本进程已经警告过的变量名。create_app 在同一个进程里可能被调用多次（测试、脚本、
# 模块级 ``app = create_app()`` 之外再建一个实例），同一件事只说一次。
_WARNED: set[str] = set()


def disable_tracing_at_import() -> None:
    """供 ``app/__init__.py`` 调用：导入 LangChain 前清理环境并记住原始开关和凭证/地址变量名。"""
    for name in detect_tracing_destinations():
        if name not in DESTINATIONS_AT_IMPORT:
            DESTINATIONS_AT_IMPORT.append(name)
    for name in scrub_tracing_environment():
        if name not in DETECTED_AT_IMPORT:
            DETECTED_AT_IMPORT.append(name)


def _not_yet_warned(names: list[str]) -> list[str]:
    """返回还没警告过的变量名，并把它们记为已警告。"""
    fresh = [name for name in names if name not in _WARNED]
    _WARNED.update(fresh)
    return fresh


def enforce_tracing_policy(app_env: str) -> None:
    """启动策略：生产拒绝启动，其他环境警告后强制关闭。

    失败语义：生产环境发现过任一开启的追踪开关时抛出 ``TracingConfiguredError``；
    uvicorn 导入 ``app.main`` 时即失败退出，部署健康检查会立刻暴露问题。
    选择“拒绝启动”而不是“忽略并警告”：配置了开关说明部署者以为追踪在工作，
    静默忽略会掩盖错误认知；而部署模板本身从不设置这些变量，拒绝不会影响正常发布。

    生产环境开关没开、但配了 LangSmith 的 Key 或上报地址时不拒绝启动（追踪并没有开），
    只警告一次并写明变量名：这些变量已被删除、不起作用，应从部署环境里去掉。

    两种警告在同一个进程里对同一个变量名只打印一次，重复调用（多次 ``create_app``）不重复打印。
    """
    detected = list(dict.fromkeys([*DETECTED_AT_IMPORT, *detect_tracing_switches()]))
    destinations = list(dict.fromkeys([*DESTINATIONS_AT_IMPORT, *detect_tracing_destinations()]))
    if detected and app_env == "production":
        raise TracingConfiguredError(
            "生产环境禁止启用 LangSmith/LangChain 追踪，客户内容不得经追踪外发。"
            f"请从部署环境删除这些变量后重启：{', '.join(detected)}"
        )
    fresh = _not_yet_warned(detected)
    if fresh:
        logger.warning(
            "!!! 检测到追踪开关 %s；已强制关闭，客户内容不会发送到 LangSmith。"
            "生产环境配置这些变量会拒绝启动。",
            ", ".join(fresh),
        )
    fresh_destinations = _not_yet_warned(destinations) if app_env == "production" else []
    if fresh_destinations and not detected:
        logger.warning(
            "!!! 生产环境配置了 LangSmith 凭证或上报地址 %s，但追踪开关没有开启。"
            "本系统禁止追踪，这些变量已被删除、不会生效；请从部署环境中去掉它们。",
            ", ".join(fresh_destinations),
        )
    scrub_tracing_environment()
    lock_tracing_off()


def lock_tracing_off() -> None:
    """设置 langsmith 进程级覆盖 ``enabled=False``。

    langsmith 判定顺序：上下文变量 → 当前 run tree → 进程级覆盖 → 环境变量。
    本项目不使用 ``tracing_context``/``@traceable``，进程级覆盖足以压过任何环境变量。
    这里才导入 langsmith：调用时环境已清理，导入顺序不再敏感。
    """
    from langsmith import run_trees

    run_trees.configure(enabled=False, client=None)
