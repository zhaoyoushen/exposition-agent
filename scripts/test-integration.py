"""一条命令运行后端全部测试（含真实 Supabase 数据库集成与用户隔离测试）。

用法（仓库根目录，需 Docker 已启动、已执行 ``npm ci``）::

    npm run test:integration                 # 调用 uv run --project backend python 本脚本
    npm run test:integration -- -k isolation # 额外参数原样传给 pytest
    uv run --project backend python scripts/test-integration.py --keep  # 结束后保留测试栈

流程：
1. 生成 ``.tools/supabase-test/supabase/config.toml``：复制仓库配置，但改用独立
   ``project_id``（exhibition-leads-test-<仓库路径哈希>）和按哈希选择的端口段
   （基数为 55300–57200 中 100 的整数倍，原 543xx 端口的末两位不变，即只用 xx20–xx29；
   其他基数会被拒绝，因为局域网模式的防火墙规则只覆盖这些段）。这样既不会复用、停止或清空开发者
   正在使用的 exhibition-leads 本地栈，也不会与其他 git worktree 同时运行的测试栈互相干扰
   （名称固定时，另一个 worktree 收尾的 stop 会删掉正在使用的栈）。端口段冲突时
   ``supabase start`` 会报端口占用，可用 ``--port-base`` 指定。
   同时把 ``supabase/templates``（邮件模板）整个换成仓库里的内容，见 ``copy_templates``。
2. ``supabase start`` 启动测试栈（与 ``npm run infra:start`` 排除同一批非必要服务）。
3. 创建无特权 ``app_runtime`` 角色、执行 Alembic 迁移（不再创建音频 bucket）。
4. 以环境变量（覆盖 backend/.env）设置 ``TEST_LOCAL_SUPABASE=1`` 并运行 pytest。
5. 防跳过：没有测试因“未开启本地集成”被跳过；完整运行（额外 pytest 参数不缩小测试集合，
   例如只有 ``-v``/``-x``）时，使用 ``local_users`` 夹具并真正执行的数据库测试不少于 MIN_DB_TESTS 个
   （由 scripts/pytest_db_counter.py 统计，不依赖跳过原因的文字）。是否缩小了集合也由该插件按
   pytest 解析后的配置报告，不按命令行文字猜；``--min-db-tests`` 只能把要求调高。
6. 默认 ``supabase stop --no-backup`` 停止测试栈并删除其数据卷，下次从空库开始。

副作用：只在 Docker 中创建/删除 ``*_exhibition-leads-test-<哈希>`` 容器和卷；不写 backend/.env。
退出码：pytest 的退出码；启动、迁移或防跳过校验失败时为非零。

.NET 类比：类似用 Testcontainers 为集成测试启动一次性数据库，但这里由脚本在
测试进程外部管理生命周期，pytest 本身只通过环境变量知道连接地址。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from local_supabase import (  # noqa: E402
    ROOT,
    apply_migrations,
    backend_env,
    ensure_runtime_role,
    supabase_cli,
    supabase_cli_env,
    supabase_status,
)

# 按仓库路径区分测试栈：同一台机器上多个 worktree 可同时运行而不互相 stop。
_WORKTREE_HASH = int(hashlib.sha256(str(ROOT).lower().encode()).hexdigest(), 16)
TEST_PROJECT_ID = f"exhibition-leads-test-{_WORKTREE_HASH % 16**6:06x}"
# 允许的端口基数：55300..57200、步长 100（共 20 段）。测试栈只用基数 +20..+29，
# 即 55320-55329 … 57220-57229。局域网 HTTPS 模式的防火墙阻止规则正是按这 20 段（加开发栈 54320-54329）
# 配置的（见 docs/真机测试/局域网HTTPS与证书.md 2.1 节），所以端口基数必须落在这里，否则测试栈的
# 数据库（默认超级用户密码）会对局域网开放，scripts/start-lan-https.ps1 也会拒绝启动。
ALLOWED_PORT_BASES = tuple(range(55300, 57201, 100))
DEFAULT_PORT_BASE = ALLOWED_PORT_BASES[_WORKTREE_HASH % len(ALLOWED_PORT_BASES)]
WORKDIR = ROOT / ".tools/supabase-test"
# 与根 package.json 的 infra:start 保持一致：测试需要 db/auth/rest/storage/kong/mailpit。
EXCLUDED_SERVICES = (
    "studio,imgproxy,realtime,edge-runtime,logflare,vector,supavisor,postgres-meta"
)
OPT_IN_SKIP_MARKERS = ("opt-in", "Local opt-in")
# 完整运行时至少要真实执行的数据库测试数（EA-02a 团队基线后为 57 个：原有 10 个，
# 加上 ADR 0014 隔离/权限/成员关系、基线版本与授权暴露测试 47 个；EA-SEC-04 加 1 个迁移实际加载集合
# 测试 tests/test_migration_load_set.py；EA-03 邀请与成员管理再加 13 个，共 71 个；EA-22 提交回执
# 再加 14 个：五个接口各 1 个、并发 5 个、他人确认/回执隔离/被移除成员各 1 个、tb0006 迁移 1 个，共 85 个；
# QA EA-QA-11 D1 修复再加 3 个整理编号的用例，共 88 个；EA-03b 接受前的核对再加 5 个
# tests/test_invite_preview.py：五种情况预览不改数据且与接受一致、401/404/字段集合、等锁期间作废、
# 预览后锁已释放、没读过 /me 的新用户，共 93 个；EA-02b 录入人与 Excel 三列再加 4 个
# tests/test_recorder_and_export.py：补记不改录入人、删第一条/删光、被移除成员的随手记、随手记带时区，共 97 个；
# EA-SEC-05 第二个 PR 再加 4 个 tests/test_team_structure.py 的真实栈用例：设了 PGHOSTADDR、PGHOST、PGPORT、
# PGSERVICE 时 alembic_upgrade、apply_migrations、ensure_runtime_role 仍连本机栈，共 101 个；
# EA-05+06 后台整理再加 21 个 tests/test_async_processing.py：架构师验收第 1–7、10–12、14、15、17–20、22 项
# 和 409 原因，其中第 7、11、17/18 项各两种情况，另有关闭时不写库、基线在开始前变化各 1 个，共 122 个；
# QA EA-QA-17 D1、D2 再加 7 个模型调用次数的用例：一直 503 / 一直不回应各 1 个、长历史 1 个、成功 1 个、
# 401/403/400 拒绝各 1 个，共 129 个；
# EA-07 再加 8 个 tests/test_ea07_pending.py：提交带采集方式和按原文重试、提交核对后的文字（改文字 + 分配 +
# 整理、重放、种类冲突）、校验和展会笔记再分配、我的待处理分组和转交项、按客户合成的需要重试、首页数字、
# 客户搜索、tb0008 回填，共 137 个；
# 之后各 PR 只改了下面的数字；EA-09 名片再加 9 个：tests/test_card_flow.py 3 个、tests/test_card_drafts.py 6 个，
# 190 → 199；第 36 项再加 1 个 tests/test_runtime_role_change.py：运行中误授 BYPASSRLS 时
# 已建立的连接、/ready 和新连接各自的结果，共 200 个）。
# 删除或新增 DB 测试时同步调整。
MIN_DB_TESTS = 200


def copy_templates() -> None:
    """把仓库的 ``supabase/templates`` 复制到生成目录，先删旧目录再复制。

    config.toml 用 ``content_path`` 引用这些文件，缺文件时 CLI 拒绝加载配置（EA-SEC-06）。
    生成目录会重复使用，合并复制会留下仓库里已经删掉的模板，所以是替换。只接受普通文件：
    有子目录或符号链接就抛 RuntimeError，此时还没有删除或复制任何东西。
    """
    source = ROOT / "supabase/templates"
    target = WORKDIR / "supabase/templates"
    for entry in source.iterdir() if source.is_dir() else ():
        if entry.is_symlink() or not entry.is_file():
            raise RuntimeError(f"supabase/templates/{entry.name} is not a regular file")
    if target.exists():
        shutil.rmtree(target)
    if source.is_dir():
        shutil.copytree(source, target)


def write_test_config(port_base: int) -> None:
    """生成独立测试栈配置，与仓库配置的差别只有三处：

    - ``project_id``：换成本 worktree 的测试项目名；
    - 端口：543xx 换到 port_base 段；
    - ``api.enabled``：仓库配置关闭了 Data API（EA-SEC-03），这里有意打开。PR #9 的探针
      （tests/test_team_structure.py）必须打到真实的 PostgREST，才能证明数据库层的权限撤销本身有效；
      Data API 关着时这些请求一律失败，探针什么也证明不了。tests/test_data_api_off.py 固定这个差异。

    其余相同；``config.toml`` 引用的邮件模板原样复制（``copy_templates``）。
    """
    source = (ROOT / "supabase/config.toml").read_text(encoding="utf-8")
    config = re.sub(
        r'^project_id = ".*"$',
        f'project_id = "{TEST_PROJECT_ID}"',
        source,
        flags=re.MULTILINE,
    )
    config = re.sub(
        r"^(\s*#?\s*\w*port\s*=\s*)543(\d\d)\b",
        lambda match: f"{match.group(1)}{port_base + int(match.group(2))}",
        config,
        flags=re.MULTILINE,
    )
    config, replaced = re.subn(
        r"^(\[api\]\n(?:#.*\n)*enabled = )false$",
        r"\g<1>true",
        config,
        flags=re.MULTILINE,
    )
    if replaced != 1:
        raise RuntimeError("supabase/config.toml: expected [api] enabled = false")
    target = WORKDIR / "supabase/config.toml"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(config, encoding="utf-8")
    copy_templates()


def run_cli(*args: str, log_name: str) -> None:
    """执行 Supabase CLI，输出写入 .tools 日志（start 输出含本地密钥，不进控制台）。"""
    log = WORKDIR / log_name
    with log.open("w", encoding="utf-8") as handle:
        result = subprocess.run(
            [supabase_cli(), *args, "--workdir", str(WORKDIR)],
            cwd=ROOT,
            # 不带代理变量、关闭 CLI 遥测（EA-SEC-05，见 local_stack.supabase_cli_env）。
            env=supabase_cli_env(),
            stdout=handle,
            stderr=subprocess.STDOUT,
            check=False,
        )
    if result.returncode != 0:
        raise RuntimeError(f"supabase {args[0]} failed; see {log.relative_to(ROOT)}")


def opt_in_skips(junit_path: Path) -> list[str]:
    """返回因未开启本地集成而被跳过的测试名；运行器内出现即视为配置错误。"""
    if not junit_path.exists():
        return []
    skipped = []
    for case in ET.parse(junit_path).iter("testcase"):
        for skip in case.iter("skipped"):
            message = skip.get("message", "")
            if any(marker in message for marker in OPT_IN_SKIP_MARKERS):
                skipped.append(f"{case.get('classname')}::{case.get('name')}")
    return skipped


def db_test_report(counts_path: Path) -> tuple[int, list[str]]:
    """读取插件的统计：(已执行的数据库测试数, 缩小测试集合的参数名)。

    文件缺失（插件没加载，或 pytest 没跑到结束）时按 (0, []) 处理，也就是当作完整运行、
    一个都没执行：下限检查会失败，而不是因为“不知道”就放过。
    """
    if not counts_path.exists():
        return 0, []
    report = json.loads(counts_path.read_text(encoding="utf-8"))
    return len(report["executed"]), list(report.get("narrowed", []))


def floor_failure(executed: int, narrowed: list[str], minimum: int) -> str | None:
    """完整运行却没达到数据库测试下限时返回失败说明，否则 None。

    只有 pytest 自己确认缩小了测试集合（``-k``、``-m``、``--deselect``、``--ignore``、``--lf``
    或测试路径/节点 ID）才不检查。只影响输出或失败处理的参数（``-v``、``-x``、``--tb=long``）
    和带值的参数（``-W ignore::DeprecationWarning``、``--rootdir .``）都不能绕过。
    """
    if narrowed or executed >= minimum:
        return None
    return f"FAIL: expected at least {minimum} executed database tests"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--keep", action="store_true", help="结束后不停止测试栈")
    parser.add_argument(
        "--min-db-tests",
        type=int,
        default=MIN_DB_TESTS,
        help=f"完整运行时至少真实执行的数据库测试数；只能调高，不能低于 {MIN_DB_TESTS}",
    )
    parser.add_argument(
        "--port-base",
        type=int,
        default=DEFAULT_PORT_BASE,
        help="测试栈端口段起点（API=起点+21，DB=起点+22）；必须是 55300..57200 中 100 的整数倍",
    )
    args, pytest_args = parser.parse_known_args()
    if args.min_db_tests < MIN_DB_TESTS:
        # 调低等于关掉防跳过检查；只想跑一部分测试时用 -k 或测试路径，那时本来就不检查下限。
        print(
            f"--min-db-tests {args.min_db_tests} is below the required {MIN_DB_TESTS}; "
            "it can only raise the minimum. To run a subset, pass -k or test paths."
        )
        return 2
    if args.port_base not in ALLOWED_PORT_BASES:
        print(
            f"--port-base {args.port_base} is not allowed; use one of 55300, 55400, ..., 57200 "
            "(ports base+20..base+29 are covered by the LAN-mode firewall rule)."
        )
        return 2

    if (
        subprocess.run(["docker", "info"], capture_output=True, check=False).returncode
        != 0
    ):
        print(
            "Docker is not running; start Docker Desktop (or the docker daemon) first."
        )
        return 2
    write_test_config(args.port_base)
    print(
        f"Starting isolated Supabase test stack ({TEST_PROJECT_ID}, "
        f"API port {args.port_base + 21})..."
    )
    try:
        run_cli("start", "-x", EXCLUDED_SERVICES, log_name="start.log")
        status = supabase_status(WORKDIR)
        # 每次运行生成新密码：测试栈是一次性的，不需要与开发环境共享凭证。
        password = secrets.token_hex(24)
        ensure_runtime_role(status["DB_URL"], password)
        env = backend_env(status, password)
        apply_migrations(env)

        with tempfile.TemporaryDirectory() as tmp:
            junit = Path(tmp) / "junit.xml"
            counts_path = Path(tmp) / "db-tests.json"
            command = [
                sys.executable,
                "-m",
                "pytest",
                "-p",
                "no:cacheprovider",
                "--tb=short",
                "-rs",
                "-p",
                "pytest_db_counter",
                f"--junitxml={junit}",
                *(pytest_args or ["-q"]),
            ]
            test_env = {
                **os.environ,
                **env,
                "TEST_LOCAL_SUPABASE": "1",
                "TEST_SUPABASE_WORKDIR": str(WORKDIR),
                "DB_TEST_COUNT_FILE": str(counts_path),
                "PYTHONPATH": os.pathsep.join(
                    [str(ROOT / "scripts"), os.environ.get("PYTHONPATH", "")]
                ),
            }
            code = subprocess.run(
                command, cwd=ROOT / "backend", env=test_env, check=False
            ).returncode
            skipped = opt_in_skips(junit)
            executed, narrowed = db_test_report(counts_path)
        if skipped:
            print("Integration tests were skipped despite TEST_LOCAL_SUPABASE=1:")
            print("\n".join("  " + name for name in skipped))
            return code or 3
        print(f"Database tests executed: {executed}")
        if narrowed:
            print(
                f"Minimum of {args.min_db_tests} database tests not enforced: "
                f"selection narrowed by {', '.join(narrowed)}"
            )
        if failure := floor_failure(executed, narrowed, args.min_db_tests):
            print(failure)
            return code or 4
        return code
    finally:
        if not args.keep:
            print("Stopping Supabase test stack and removing its volumes...")
            try:
                run_cli("stop", "--no-backup", log_name="stop.log")
            except RuntimeError as error:
                print(f"Warning: {error}")


if __name__ == "__main__":
    sys.exit(main())
