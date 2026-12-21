"""一条命令运行后端全部测试（含真实 Supabase 数据库集成与用户隔离测试）。

用法（仓库根目录，需 Docker 已启动、已执行 ``npm ci``）::

    npm run test:integration                 # 调用 uv run --project backend python 本脚本
    npm run test:integration -- -k isolation # 额外参数原样传给 pytest
    uv run --project backend python scripts/test-integration.py --keep  # 结束后保留测试栈

流程：
1. 生成 ``.tools/supabase-test/supabase/config.toml``：复制仓库配置，但改用独立
   ``project_id``（exhibition-leads-test）和 553xx 端口。这样不会复用、停止或清空
   开发者正在使用的 exhibition-leads 本地栈及其数据卷。
2. ``supabase start`` 启动测试栈（与 ``npm run infra:start`` 排除同一批非必要服务）。
3. 创建无特权 ``app_runtime`` 角色、执行 Alembic 迁移、创建私有音频 bucket。
4. 以环境变量（覆盖 backend/.env）设置 ``TEST_LOCAL_SUPABASE=1`` 并运行 pytest。
5. 校验没有任何测试因“未开启本地集成”而被跳过，防止隔离测试静默失效。
6. 默认 ``supabase stop --no-backup`` 停止测试栈并删除其数据卷，下次从空库开始。

副作用：只在 Docker 中创建/删除 ``*_exhibition-leads-test`` 容器和卷；不写 backend/.env。
退出码：pytest 的退出码；启动、迁移或防跳过校验失败时为非零。

.NET 类比：类似用 Testcontainers 为集成测试启动一次性数据库，但这里由脚本在
测试进程外部管理生命周期，pytest 本身只通过环境变量知道连接地址。
"""

from __future__ import annotations

import argparse
import os
import re
import secrets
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
    ensure_audio_bucket,
    ensure_runtime_role,
    supabase_cli,
    supabase_status,
)

TEST_PROJECT_ID = "exhibition-leads-test"
WORKDIR = ROOT / ".tools/supabase-test"
# 与根 package.json 的 infra:start 保持一致：测试需要 db/auth/rest/storage/kong/mailpit。
EXCLUDED_SERVICES = (
    "studio,imgproxy,realtime,edge-runtime,logflare,vector,supavisor,postgres-meta"
)
OPT_IN_SKIP_MARKERS = ("opt-in", "Local opt-in")


def write_test_config() -> None:
    """生成独立测试栈配置：只改 project_id 和 543xx→553xx 端口，其余与开发配置相同。"""
    source = (ROOT / "supabase/config.toml").read_text(encoding="utf-8")
    config = re.sub(
        r'^project_id = ".*"$',
        f'project_id = "{TEST_PROJECT_ID}"',
        source,
        flags=re.MULTILINE,
    )
    config = re.sub(
        r"^(\s*#?\s*\w*port\s*=\s*)543(\d\d)\b",
        r"\g<1>553\2",
        config,
        flags=re.MULTILINE,
    )
    target = WORKDIR / "supabase/config.toml"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(config, encoding="utf-8")


def run_cli(*args: str, log_name: str) -> None:
    """执行 Supabase CLI，输出写入 .tools 日志（start 输出含本地密钥，不进控制台）。"""
    log = WORKDIR / log_name
    with log.open("w", encoding="utf-8") as handle:
        result = subprocess.run(
            [supabase_cli(), *args, "--workdir", str(WORKDIR)],
            cwd=ROOT,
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


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--keep", action="store_true", help="结束后不停止测试栈")
    args, pytest_args = parser.parse_known_args()

    if (
        subprocess.run(["docker", "info"], capture_output=True, check=False).returncode
        != 0
    ):
        print(
            "Docker is not running; start Docker Desktop (or the docker daemon) first."
        )
        return 2
    write_test_config()
    print(f"Starting isolated Supabase test stack ({TEST_PROJECT_ID}, ports 553xx)...")
    try:
        run_cli("start", "-x", EXCLUDED_SERVICES, log_name="start.log")
        status = supabase_status(WORKDIR)
        # 每次运行生成新密码：测试栈是一次性的，不需要与开发环境共享凭证。
        password = secrets.token_hex(24)
        ensure_runtime_role(status["DB_URL"], password)
        env = backend_env(status, password)
        apply_migrations(env)
        ensure_audio_bucket(status["API_URL"], status["SERVICE_ROLE_KEY"])

        with tempfile.TemporaryDirectory() as tmp:
            junit = Path(tmp) / "junit.xml"
            command = [
                sys.executable,
                "-m",
                "pytest",
                "-p",
                "no:cacheprovider",
                "--tb=short",
                "-rs",
                f"--junitxml={junit}",
                *(pytest_args or ["-q"]),
            ]
            test_env = {
                **os.environ,
                **env,
                "TEST_LOCAL_SUPABASE": "1",
                "TEST_SUPABASE_WORKDIR": str(WORKDIR),
            }
            code = subprocess.run(
                command, cwd=ROOT / "backend", env=test_env, check=False
            ).returncode
            skipped = opt_in_skips(junit)
        if skipped:
            print("Integration tests were skipped despite TEST_LOCAL_SUPABASE=1:")
            print("\n".join("  " + name for name in skipped))
            return code or 3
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
