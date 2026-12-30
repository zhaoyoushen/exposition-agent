"""pytest 插件：统计真正执行了的数据库集成测试数量，供 test-integration.py 防跳过校验。

判定“数据库测试”的依据是用例请求了 ``local_users`` 夹具（所有真实 Supabase 用例都通过它
拿到本地账号），与跳过原因的文字无关；“执行”指进入了 call 阶段（通过或失败都算，跳过不算）。
结果写入环境变量 ``DB_TEST_COUNT_FILE`` 指定的文件，格式为 JSON。

同一个文件里还有 ``narrowed``：这次运行有没有缩小测试集合（``-k``、``-m``、``--deselect``、
``--ignore``、``--lf``，或者指定了测试路径/节点 ID）。由 pytest 自己解析后的配置判断，
而不是让运行器去猜命令行里哪个词是路径：``-W ignore::DeprecationWarning`` 的值里有 ``::``，
``--rootdir .`` 的值是个目录，按文字猜会把它们当成“只跑一部分”，于是全量运行也不检查下限。

只由 scripts/test-integration.py 通过 ``-p pytest_db_counter`` 加载，不影响普通 pytest。
"""

from __future__ import annotations

import json
import os
from pathlib import Path

DB_FIXTURE = "local_users"
_db_items: set[str] = set()
_executed: set[str] = set()


def pytest_collection_modifyitems(items) -> None:
    for item in items:
        if DB_FIXTURE in getattr(item, "fixturenames", ()):
            _db_items.add(item.nodeid)


def pytest_runtest_logreport(report) -> None:
    if report.when == "call" and report.nodeid in _db_items:
        _executed.add(report.nodeid)


def narrowing_reasons(config) -> list[str]:
    """返回缩小了测试集合的参数名；空列表表示完整运行（必须达到数据库测试下限）。

    读的是 pytest 解析后的值，所以 ``-k ""``（空表达式，什么也不筛）不算缩小。
    ``getattr`` 带默认值：``--lf`` 等参数来自可以被 ``-p no:...`` 关掉的插件。
    """
    option = config.option
    reasons = [
        flag
        for flag, name in (
            ("-k", "keyword"),
            ("-m", "markexpr"),
            ("--deselect", "deselect"),
            ("--ignore", "ignore"),
            ("--ignore-glob", "ignore_glob"),
            ("--lf", "lf"),
        )
        if getattr(option, name, None)
    ]
    # ARGS：命令行给了测试路径或节点 ID；没给时来源是 testpaths 或当前目录。
    if getattr(config.args_source, "name", "") == "ARGS":
        reasons.append("test paths")
    return reasons


def pytest_sessionfinish(session) -> None:
    target = os.getenv("DB_TEST_COUNT_FILE")
    if target:
        Path(target).write_text(
            json.dumps(
                {
                    "collected": sorted(_db_items),
                    "executed": sorted(_executed),
                    "narrowed": narrowing_reasons(session.config),
                }
            ),
            encoding="utf-8",
        )
