"""数据库测试下限不能被无关的参数绕过（第 36 项；最初的问题见 PR #9、PR #10）。

``scripts/test-integration.py`` 在完整运行时要求真实执行的数据库测试不少于 ``MIN_DB_TESTS``。
只跑一部分测试时不检查——问题在于“是不是只跑一部分”怎么判断。PR #10 之前，带任何额外参数
（``-v``）都算；PR #10 改成看命令行文字，但带值的参数仍会被看错：``-W ignore::DeprecationWarning``
的值里有 ``::``，``--rootdir .`` 的值是个目录，都被当成测试路径。现在由 pytest 插件
（``scripts/pytest_db_counter.py``）按 pytest 自己解析后的配置报告。

这里真的启动 pytest 子进程（带插件）跑一个临时目录里的两个测试，再读插件写的文件；不需要数据库。
"""

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]

SAMPLE = """
import pytest

@pytest.fixture
def local_users():
    return None

def test_one(local_users):
    pass

@pytest.mark.slow
def test_two(local_users):
    pass
"""


def run_sample(tmp_path: Path, *args: str) -> dict:
    """在临时目录里带计数插件跑 pytest，返回插件写的统计。"""
    (tmp_path / "test_sample.py").write_text(SAMPLE, encoding="utf-8")
    (tmp_path / "pytest.ini").write_text("[pytest]\nmarkers = slow\n", encoding="utf-8")
    counts = tmp_path / "db-tests.json"
    env = {
        **os.environ,
        "DB_TEST_COUNT_FILE": str(counts),
        "PYTHONPATH": str(REPO / "scripts"),
    }
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "-p", "pytest_db_counter", "-p", "no:cacheprovider"]
        + list(args),
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    return json.loads(counts.read_text(encoding="utf-8"))


@pytest.mark.parametrize(
    "args",
    [
        ("-q",),
        ("-v", "-x"),
        ("--tb=long", "-rs"),
        # 带值的参数：值里有 ``::``、值是目录、值以 .py 结尾，都不是测试路径。
        ("-W", "ignore::DeprecationWarning"),
        ("--rootdir", "."),
        ("--junitxml", "report.py"),
        ("-o", "console_output_style=classic"),
        # 空表达式什么也不筛。
        ("-k", ""),
    ],
)
def test_arguments_that_keep_the_whole_suite_do_not_lift_the_floor(tmp_path, args):
    report = run_sample(tmp_path, *args)
    assert report["narrowed"] == []
    assert len(report["executed"]) == 2


@pytest.mark.parametrize(
    ("args", "reason", "executed"),
    [
        (("-k", "one"), "-k", 1),
        (("-m", "slow"), "-m", 1),
        (("--deselect", "test_sample.py::test_two"), "--deselect", 1),
        (("--ignore", "missing_dir"), "--ignore", 2),
        (("--ignore-glob", "nothing*"), "--ignore-glob", 2),
        (("test_sample.py",), "test paths", 2),
        (("test_sample.py::test_one",), "test paths", 1),
        (("-k", "one", "test_sample.py"), "-k", 1),
    ],
)
def test_arguments_that_narrow_the_selection_are_reported(tmp_path, args, reason, executed):
    report = run_sample(tmp_path, *args)
    assert reason in report["narrowed"]
    assert len(report["executed"]) == executed


@pytest.fixture
def runner():
    spec = importlib.util.spec_from_file_location(
        "test_integration_runner_floor", REPO / "scripts/test-integration.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_floor_applies_unless_pytest_reported_a_narrowed_selection(runner, tmp_path):
    minimum = runner.MIN_DB_TESTS
    assert runner.floor_failure(minimum, [], minimum) is None
    assert "at least" in runner.floor_failure(minimum - 1, [], minimum)
    assert runner.floor_failure(1, ["-k"], minimum) is None
    # 插件没写文件（没加载，或 pytest 没跑完）：当作完整运行、一个都没执行。
    assert runner.db_test_report(tmp_path / "missing.json") == (0, [])
    assert runner.floor_failure(*runner.db_test_report(tmp_path / "missing.json"), minimum)
    # 旧格式（没有 narrowed）也当作完整运行。
    old = tmp_path / "old.json"
    old.write_text(json.dumps({"collected": ["a"], "executed": ["a"]}), encoding="utf-8")
    assert runner.db_test_report(old) == (1, [])


def test_min_db_tests_can_only_be_raised(runner, monkeypatch, capsys):
    """调低下限等于关掉检查；在启动测试栈之前就拒绝（不碰 Docker）。"""

    def no_docker(*args, **kwargs):
        raise AssertionError("must stop before touching Docker")

    monkeypatch.setattr(runner.subprocess, "run", no_docker)
    for value in ("0", str(runner.MIN_DB_TESTS - 1)):
        monkeypatch.setattr(sys, "argv", ["test-integration.py", "--min-db-tests", value])
        assert runner.main() == 2
        assert "can only raise" in capsys.readouterr().out
