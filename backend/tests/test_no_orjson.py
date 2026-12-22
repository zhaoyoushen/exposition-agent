"""依赖排除回归：orjson 不得出现在后端运行环境中。

背景：orjson 3.12.0 有 PYSEC-2026-4403 至 4406（1 Critical / 2 High / 1 Moderate）且无修复版本。
它只是 langsmith（langchain-core 的依赖）的可选加速包，pyproject 的
``[tool.uv] exclude-dependencies`` 把它排除出锁文件，Dockerfile 用 ``pip install --no-deps``
防止 pip 按包元数据补装。若某次升级让其他包重新带回 orjson，这里会失败，
而不是在依赖审计里才发现。

.NET 类比：类似在测试中断言某个程序集没有被加载进 AppDomain；不同的是 Python
按 ``sys.path`` 动态查找模块，所以直接尝试导入即可。
"""

import importlib

import pytest


def test_orjson_is_not_installed():
    with pytest.raises(ImportError):
        importlib.import_module("orjson")


def test_langsmith_serialization_falls_back_to_stdlib_json():
    """langsmith 缺少 orjson 时使用标准库 json 回退实现，序列化仍然可用。"""
    from langsmith._internal import _orjson

    assert _orjson.loads(_orjson.dumps({"公司": "展会"})) == {"公司": "展会"}
