"""pytest 插件：统计真正执行了的数据库集成测试数量，供 test-integration.py 防跳过校验。

判定“数据库测试”的依据是用例请求了 ``local_users`` 夹具（所有真实 Supabase 用例都通过它
拿到本地账号），与跳过原因的文字无关；“执行”指进入了 call 阶段（通过或失败都算，跳过不算）。
结果写入环境变量 ``DB_TEST_COUNT_FILE`` 指定的文件，格式为 JSON。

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


def pytest_sessionfinish(session) -> None:
    target = os.getenv("DB_TEST_COUNT_FILE")
    if target:
        Path(target).write_text(
            json.dumps({"collected": sorted(_db_items), "executed": sorted(_executed)}),
            encoding="utf-8",
        )
