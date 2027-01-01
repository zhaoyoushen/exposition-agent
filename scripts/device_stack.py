"""真机测试专用的本地 Supabase（EA-DEVICE-01）：固定的项目名、端口和配置目录，不碰日常开发的那一套。

由 ``start-lan-https.ps1 -DeviceTest`` 调用，平时不用自己运行::

    python scripts/device_stack.py prepare   # 检查并生成配置，向标准输出写一行 JSON，不启动任何东西
    python scripts/device_stack.py stop      # 停止这一套，数据保留
    python scripts/device_stack.py refuse-default  # 这个目录已给真机测试用时退出码 2（平时的启动脚本先调用它）

为什么由脚本固定，不靠人设环境变量：漏设一次就会连到 54322 上的旧数据库，迁移会改它。

做法和集成测试相同：把 ``supabase/config.toml`` 换掉项目名和端口后写进 ``.tools/supabase-device``，
再用环境变量 ``SUPABASE_WORKDIR`` 让 Supabase CLI（以及调用它的现有脚本）使用这份配置。
``backend/.env`` 已经指向别的数据库端口时拒绝运行，不改那个文件。

失败语义：拒绝时抛 ``DeviceStackRefused``，命令行打印一行原因，退出码 2，此时什么都还没有改。
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import dotenv_values
from local_stack import (
    DEVICE_DB_PORT,
    DEVICE_WORKDIR,
    refuse_default_stack_in_device_directory,
    supabase_cli,
    supabase_cli_env,
)

ROOT = Path(__file__).resolve().parents[1]
WORKDIR = DEVICE_WORKDIR
PROJECT_ID = "exhibition-leads-phone"
#: 57220-57229：集成测试的 20 个端口段之一，局域网模式的防火墙规则已经覆盖。
PORT_BASE = 57200
API_PORT, DB_PORT, MAIL_PORT = PORT_BASE + 21, DEVICE_DB_PORT, PORT_BASE + 24


class DeviceStackRefused(RuntimeError):
    """不能安全地使用真机测试的数据库；信息是给人看的一行说明，不含连接密码。"""


def busy_ports() -> list[int]:
    """这一段里被占用的端口；探测方法复用集成测试脚本（文件名带连字符，只能按路径加载）。"""
    path = ROOT / "scripts/test-integration.py"
    spec = importlib.util.spec_from_file_location("integration_runner", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.busy_ports(PORT_BASE)


def running_db_port() -> int | None:
    """这个项目的数据库容器正在用的宿主机端口；没有在运行时返回 None。"""
    name = f"name=^supabase_db_{PROJECT_ID}$"
    result = subprocess.run(
        ["docker", "ps", "--filter", name, "--format", "{{.Ports}}"],
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if result.returncode != 0:
        raise DeviceStackRefused("Cannot ask Docker which stacks are running. Start Docker Desktop first.")
    match = re.search(r":(\d+)->5432/tcp", result.stdout)
    return int(match.group(1)) if match else None


def check_project_name(name: str | None) -> None:
    """环境里设了别的项目名（包括日常开发的 exhibition-leads）就拒绝，不悄悄改成自己的。"""
    if name and name != PROJECT_ID:
        raise DeviceStackRefused(
            f"SUPABASE_PROJECT_ID is {name!r}, but -DeviceTest only uses {PROJECT_ID!r}. "
            "Remove the variable and run again."
        )


def check_backend_env(path: Path) -> None:
    """已有的 ``backend/.env`` 指向别的数据库端口：说明这个目录在用另一套数据库，拒绝。"""
    values = dotenv_values(path) if path.is_file() else {}
    for name in ("DATABASE_URL", "MIGRATION_DATABASE_URL"):
        url = values.get(name)
        if not url:
            continue
        try:
            port = urlsplit(url).port
        except ValueError:
            port = None
        if port != DB_PORT:
            raise DeviceStackRefused(
                f"{name} in backend/.env uses database port {port}, not the device-test port {DB_PORT}. "
                "This directory belongs to another database; nothing was changed. "
                "Use a separate clone for the device test."
            )


def device_config(source: str) -> str:
    """仓库配置换掉项目名，543xx 端口换到固定的端口段，其余不变。"""
    config, names = re.subn(
        r'^project_id = ".*"$', f'project_id = "{PROJECT_ID}"', source, flags=re.MULTILINE
    )
    config, ports = re.subn(
        r"^(\s*#?\s*\w*port\s*=\s*)543(\d\d)\b",
        lambda match: f"{match.group(1)}{PORT_BASE + int(match.group(2))}",
        config,
        flags=re.MULTILINE,
    )
    if names != 1 or not ports:
        raise DeviceStackRefused("supabase/config.toml has an unexpected layout.")
    return config


def write_config() -> None:
    """写出配置和它引用的邮件模板；模板目录整个替换，不留下仓库里已经删掉的文件。"""
    target = WORKDIR / "supabase"
    target.mkdir(parents=True, exist_ok=True)
    source = ROOT / "supabase"
    config = device_config((source / "config.toml").read_text(encoding="utf-8"))
    (target / "config.toml").write_text(config, encoding="utf-8")
    shutil.rmtree(target / "templates", ignore_errors=True)
    shutil.copytree(source / "templates", target / "templates")


def prepare() -> dict[str, str]:
    """全部检查通过后才写配置；返回启动脚本要用的项目名、配置目录和收件箱地址。"""
    check_project_name(os.environ.get("SUPABASE_PROJECT_ID"))
    check_backend_env(ROOT / "backend/.env")
    running = running_db_port()
    if running is None:
        if taken := busy_ports():
            raise DeviceStackRefused(
                f"Ports {', '.join(map(str, taken))} are in use or reserved by Windows; the device test "
                f"needs {PORT_BASE + 20}-{PORT_BASE + 29}. Stop the program or test stack that uses them."
            )
    elif running != DB_PORT:
        raise DeviceStackRefused(
            f"{PROJECT_ID} is already running on database port {running}. Stop it first (data is kept): "
            f"npx supabase stop --project-id {PROJECT_ID}"
        )
    write_config()
    return {
        "project": PROJECT_ID,
        "workdir": str(WORKDIR),
        "mail": f"http://127.0.0.1:{MAIL_PORT}",
    }


def stop() -> int:
    """只停这一个项目；不传 ``--no-backup``，数据卷保留。"""
    command = [supabase_cli(), "stop", "--project-id", PROJECT_ID]
    return subprocess.run(command, cwd=ROOT, env=supabase_cli_env(), check=False).returncode


def main(arguments: list[str]) -> int:
    try:
        if arguments == ["prepare"]:
            print(json.dumps(prepare()))
            return 0
        if arguments == ["stop"]:
            return stop()
        if arguments == ["refuse-default"]:
            refuse_default_stack_in_device_directory()
            return 0
    except RuntimeError as error:
        print(f"Device test refused: {error}", file=sys.stderr)
        return 2
    print("Usage: device_stack.py prepare|stop|refuse-default", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
