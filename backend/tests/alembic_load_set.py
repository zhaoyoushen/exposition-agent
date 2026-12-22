"""按生产方式运行 ``python -m alembic upgrade head``，并记录这次运行实际加载了哪些迁移文件。

不是测试文件（文件名不以 ``test_`` 开头），由 ``tests/test_migration_load_set.py`` 用子进程调用::

    cd backend && LOAD_SET_OUTPUT=<json 路径> python tests/alembic_load_set.py

为什么要它（架构师设计 EA-SEC-04）：迁移冻结检查只覆盖 ``backend/alembic/versions/``。Alembic 的
迁移目录可以由 alembic.ini、pyproject.toml 的 ``[tool.alembic]``、``ALEMBIC_CONFIG``/``-c``、甚至
env.py 运行时改 ``context.script`` 的属性决定（QA G4/G5/G6）。逐个猜这些写法总会漏，所以改为检查
结果：这次生产方式的运行**实际加载**的文件，必须恰好是检查覆盖的文件。

做法：
1. 与 ``python -m alembic`` 一样把当前目录放在 ``sys.path[0]``，用 ``runpy`` 执行 ``alembic`` 包的
   ``__main__``，命令行参数固定为 ``upgrade head``。这样走的是 CLI 自己的配置加载路径
   （``CommandLine._inis_from_config``：alembic.ini 和 pyproject.toml 都生效），env.py 也真的执行。
2. 包一层公开方法 ``ScriptDirectory.run_env``，记下这次运行使用的 ScriptDirectory；再包一层
   ``alembic.util.load_python_file``，记下 Alembic 加载的每个 Python 文件。
3. 运行结束（成功或失败）后，用公开 API ``walk_revisions()`` 读出每个迁移的 ``path``；
   ``revision_map`` 已缓存，读到的就是这次运行真正使用的迁移表，env.py 中途改过的目录也包括在内。

.NET 类比：像在集成测试里用真实的宿主启动（``WebApplicationFactory``），再从容器里取出实际注册的
服务来断言，而不是去解析 appsettings.json 猜它会注册什么。差别是这里没有 DI 容器，只能在 Alembic
的两个调用点上包装函数来“观察”。

输出：``LOAD_SET_OUTPUT`` 指定的 JSON 文件，包含 ``exit_code``、``error``、``scripts``
（walk_revisions
得到的路径）、``loaded``（load_python_file 加载的全部文件，含 env.py），路径都已解析成真实路径。
退出码：与 alembic 命令相同（0 成功，非 0 失败）。副作用：对 ``MIGRATION_DATABASE_URL`` 指向的
数据库执行 ``upgrade head``（已经是 head 时什么也不改）。
"""

from __future__ import annotations

import json
import os
import runpy
import sys
import traceback
from pathlib import Path

from alembic.script import ScriptDirectory

from alembic import util

COMMAND = ["upgrade", "head"]


def main() -> int:
    output = Path(os.environ["LOAD_SET_OUTPUT"])
    used_dirs: list[ScriptDirectory] = []
    loaded: list[str] = []

    original_run_env = ScriptDirectory.run_env
    original_load = util.load_python_file

    def run_env(self: ScriptDirectory) -> None:
        used_dirs.append(self)
        original_run_env(self)

    def load_python_file(dir_, filename):  # noqa: ANN001  与 alembic 的签名一致
        loaded.append(os.path.realpath(os.path.join(dir_, filename)))
        return original_load(dir_, filename)

    ScriptDirectory.run_env = run_env  # type: ignore[method-assign]
    util.load_python_file = load_python_file

    # ``python -m alembic`` 的 sys.path[0] 是当前目录；本脚本作为文件运行时是 tests/，改回来。
    sys.path[0] = os.getcwd()
    sys.argv = ["alembic", *COMMAND]
    exit_code, error = 0, None
    try:
        runpy.run_module("alembic", run_name="__main__", alter_sys=True)
    except SystemExit as stop:  # argparse / util.err 通过 sys.exit 退出
        exit_code = stop.code if isinstance(stop.code, int) else 1
    except BaseException:  # noqa: BLE001  失败也要输出已加载的文件，再以非 0 退出
        exit_code, error = 1, traceback.format_exc()

    scripts: list[str] = []
    for script_dir in used_dirs:
        try:
            scripts += [os.path.realpath(s.path) for s in script_dir.walk_revisions()]
        except BaseException:  # noqa: BLE001  例如多个 head：仍报告 load_python_file 的结果
            error = (error or "") + traceback.format_exc()
    output.write_text(
        json.dumps(
            {
                "exit_code": exit_code,
                "error": error,
                "script_dirs": [os.path.realpath(d.dir) for d in used_dirs],
                "scripts": sorted(set(scripts)),
                "loaded": sorted(set(loaded)),
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
