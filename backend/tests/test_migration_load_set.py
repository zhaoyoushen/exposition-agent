"""迁移“实际加载集合”测试（架构师设计 EA-SEC-04，QA D3/D4/G4/G5/G6）：需要本地数据库。

断言：按生产方式（在 backend/ 执行 ``python -m alembic upgrade head``，CLI 自己读取 alembic.ini 和
pyproject.toml，真的执行 env.py）运行一次，**实际加载**的迁移文件，必须恰好等于 HEAD 中
git 跟踪的 ``backend/alembic/versions/`` 下的文件——多一个（别的目录里的迁移，不受冻结检查约束）
或少一个（例如放进子目录而没被加载）都失败。

为什么不再检查配置写法：QA G4 用字符串拼接 ``"version_" + "locations"`` 就绕过了文本守卫。
不管用什么写法把目录指出去，结果都会体现在“实际加载了哪些文件”上，所以直接断言结果。
文本守卫（scripts/check_migrations_immutable.py）只是 migrations 任务里的提前提醒。

不可跳过：CI backend 任务通过 scripts/test-integration.py 运行；主用例使用 ``local_users`` 夹具，
计入防跳过的数据库测试下限（MIN_DB_TESTS）；没开启本地集成时以 “opt-in” 原因跳过，
test-integration.py 会把这种跳过判为失败。运行时清除 ``ALEMBIC_CONFIG``（它会换掉配置文件）。

反例用例（复制 backend 的 alembic 相关文件到临时目录再改坏）：G5 ``[tool.alembic]``、G4 env.py
拼接属性名、子目录中的迁移。反例里额外的迁移 ``down_revision = None``，会形成第二个 head，
``upgrade head`` 在动库之前就报“多个 head”，所以不会改动测试数据库。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from local_stack import alembic_child_env
from test_workspace_integration import local_users  # noqa: F401

from app.shared.infrastructure.config import Settings

pytestmark = pytest.mark.skipif(
    os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Requires explicit local integration opt-in"
)

BACKEND = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND.parent
DRIVER = BACKEND / "tests" / "alembic_load_set.py"
EXTRA_MIGRATION = (
    "revision = 'zz_extra'\ndown_revision = None\nbranch_labels = None\ndepends_on = None\n\n\n"
    "def upgrade():\n    raise RuntimeError('counter-example migration must never run')\n\n\n"
    "def downgrade():\n    pass\n"
)


def run_production_upgrade(backend: Path, tmp_path: Path, app_env: str | None = None) -> dict:
    """在 ``backend`` 目录按生产方式运行 upgrade head，返回驱动脚本写出的 JSON。

    ``app_env`` 不为 None 时把子进程的 ``APP_ENV`` 设成它（环境变量优先于 backend/.env）；
    None 表示沿用测试运行器的环境（本机和 CI 都是 development）。
    """
    output = tmp_path / "load-set.json"
    # 子进程环境（EA-SEC-05）：去掉全部 PG* 变量，迁移连接串（与 env.py 一样取自 Settings，
    # 必须是字面回环地址）显式传入；alembic 找配置和迁移的方式不变，仍然不带 ALEMBIC_CONFIG。
    url = Settings().migration_database_url.get_secret_value()
    env = {key: value for key, value in alembic_child_env(url).items() if key != "ALEMBIC_CONFIG"}
    env["LOAD_SET_OUTPUT"] = str(output)
    if app_env is not None:
        env = {key: value for key, value in env.items() if key.upper() != "APP_ENV"}
        env["APP_ENV"] = app_env
    result = subprocess.run(
        [sys.executable, str(DRIVER)],
        cwd=backend,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    assert output.exists(), f"driver wrote no result:\n{result.stdout}\n{result.stderr}"
    report = json.loads(output.read_text(encoding="utf-8"))
    report["output"] = result.stdout + result.stderr
    return report


def loaded_migrations(report: dict, backend: Path) -> set[str]:
    """这次运行实际加载的迁移：walk_revisions 的路径 ∪ Alembic 加载的 Python 文件，去掉 env.py。"""
    env_py = os.path.realpath(backend / "alembic" / "env.py")
    return (set(report["scripts"]) | set(report["loaded"])) - {env_py}


def tracked_migrations() -> set[str]:
    """HEAD 中 git 跟踪的 versions/ 下的文件（不跟随符号链接：链接会解析到别处，于是不相等）。"""
    names = subprocess.run(
        [
            "git",
            "ls-tree",
            "-r",
            "--name-only",
            "--full-tree",
            "HEAD",
            "--",
            "backend/alembic/versions/",
        ],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()
    root = Path(os.path.realpath(REPO_ROOT))
    return {str(root / name) for name in names}


def files_under(versions: Path) -> set[str]:
    """反例目录里“相当于 git 跟踪”的文件：versions/ 下全部普通文件（递归，忽略 __pycache__）。"""
    root = Path(os.path.realpath(versions))
    return {
        str(root / path.relative_to(versions))
        for path in versions.rglob("*")
        if path.is_file() and "__pycache__" not in path.parts
    }


def load_set_problems(loaded: set[str], expected: set[str]) -> list[str]:
    extra = sorted(loaded - expected)
    missing = sorted(expected - loaded)
    problems = [f"loaded but not covered by the freeze check: {path}" for path in extra]
    problems += [f"tracked but not loaded by alembic: {path}" for path in missing]
    return problems


@pytest.mark.parametrize("app_env", [None, "production"])
def test_production_upgrade_loads_exactly_the_tracked_migrations(local_users, tmp_path, app_env):  # noqa: F811
    """主用例：真实 backend/ 的 upgrade head 成功，且加载集合 == HEAD 跟踪的 versions/ 文件。

    跑两遍：一遍沿用运行器的环境，一遍 ``APP_ENV=production``（PR #20 的后续，PO 2026-12-22）。
    生产容器里迁移就是带着这个值运行的；env.py 会构造应用的 Settings，要确认生产环境下
    它照样能加载、加载的文件集合也一样。两遍都用 ``local_users``，所以数据库测试数 +1。
    """
    report = run_production_upgrade(BACKEND, tmp_path, app_env)
    assert report["exit_code"] == 0, report["output"][-3000:]
    assert report["script_dirs"] == [os.path.realpath(BACKEND / "alembic")]
    expected = tracked_migrations()
    assert expected, "no tracked migrations found"
    assert load_set_problems(loaded_migrations(report, BACKEND), expected) == []


# --- 反例：每个都必须让上面的断言失败 ------------------------------------------------------


@pytest.fixture
def backend_copy(tmp_path: Path) -> Path:
    """复制 alembic.ini、pyproject.toml、alembic/ 和 src/（env.py 导入应用配置）到临时目录。"""
    copy = tmp_path / "backend"
    ignore = shutil.ignore_patterns("__pycache__")
    shutil.copytree(BACKEND / "alembic", copy / "alembic", ignore=ignore)
    shutil.copytree(BACKEND / "src", copy / "src", ignore=ignore)
    for name in ("alembic.ini", "pyproject.toml"):
        shutil.copy2(BACKEND / name, copy / name)
    return copy


def assert_load_set_mismatch(copy: Path, tmp_path: Path, expected_problem: str) -> None:
    """反例必须恰好产生一条差异，且就是预期的那条（排除“驱动崩溃、什么都没加载”的假阳性）。"""
    report = run_production_upgrade(copy, tmp_path)
    problems = load_set_problems(
        loaded_migrations(report, copy), files_under(copy / "alembic" / "versions")
    )
    assert len(problems) == 1 and expected_problem in problems[0], (problems, report["output"])


def test_counter_example_g5_pyproject_tool_alembic_extra_directory(backend_copy, tmp_path):
    """QA G5：pyproject.toml 的 [tool.alembic] 加一个迁移目录（文本守卫关掉也必须失败）。"""
    (backend_copy / "alembic" / "extra").mkdir()
    (backend_copy / "alembic" / "extra" / "zz_extra.py").write_text(EXTRA_MIGRATION, "utf-8")
    with (backend_copy / "pyproject.toml").open("a", encoding="utf-8") as handle:
        handle.write(
            '\n[tool.alembic]\nversion_locations = ["%(here)s/alembic/versions", '
            '"%(here)s/alembic/extra"]\n'
        )
    assert_load_set_mismatch(backend_copy, tmp_path, "loaded but not covered")


def test_counter_example_g4_env_py_concatenated_attribute(backend_copy, tmp_path):
    """QA G4：env.py 用拼接的属性名在运行时加一个迁移目录。"""
    (backend_copy / "alembic" / "extra").mkdir()
    (backend_copy / "alembic" / "extra" / "zz_extra.py").write_text(EXTRA_MIGRATION, "utf-8")
    env_py = backend_copy / "alembic" / "env.py"
    source = env_py.read_text(encoding="utf-8")
    hook = (
        "import os as _os\n"
        'setattr(context.script, "version_" + "locations", [\n'
        '    _os.path.join(context.script.dir, "versions"),\n'
        '    _os.path.join(context.script.dir, "extra"),\n'
        "])\n"
    )
    env_py.write_text(
        source.replace("\nrun_migrations()\n", f"\n{hook}run_migrations()\n"), "utf-8"
    )
    assert hook in env_py.read_text(encoding="utf-8")
    assert_load_set_mismatch(backend_copy, tmp_path, "loaded but not covered")


def test_counter_example_migration_in_a_subdirectory_is_not_loaded(backend_copy, tmp_path):
    """versions/ 的子目录里放迁移，但没开 recursive_version_locations：跟踪了却没加载 → 失败。"""
    (backend_copy / "alembic" / "versions" / "sub").mkdir()
    (backend_copy / "alembic" / "versions" / "sub" / "zz_extra.py").write_text(
        EXTRA_MIGRATION, "utf-8"
    )
    assert_load_set_mismatch(backend_copy, tmp_path, "tracked but not loaded")
