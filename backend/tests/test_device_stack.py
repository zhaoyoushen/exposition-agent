"""真机测试的数据库（EA-DEVICE-01）：只用自己的项目名和端口，碰到别的数据库就拒绝、什么都不改。"""

import importlib.util
import os
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

import device_stack
import local_stack
import pytest

ROOT = Path(__file__).resolve().parents[2]
SOURCE = (ROOT / "supabase/config.toml").read_text(encoding="utf-8")


def ports(value) -> list[int]:
    """配置里所有名字以 port 结尾的数字。"""
    if not isinstance(value, dict):
        return []
    own = [number for key, number in value.items() if key.endswith("port")]
    return [n for n in own if isinstance(n, int)] + [n for v in value.values() for n in ports(v)]


@pytest.fixture
def stack(tmp_path, monkeypatch):
    """临时目录当仓库：真的 supabase/ 配置，没有 Docker，没有端口被占用。"""
    (tmp_path / "backend").mkdir()
    (tmp_path / "supabase/templates").mkdir(parents=True)
    (tmp_path / "supabase/config.toml").write_text(SOURCE, encoding="utf-8")
    (tmp_path / "supabase/templates/confirmation.html").write_text("x", encoding="utf-8")
    monkeypatch.setattr(device_stack, "ROOT", tmp_path)
    monkeypatch.setattr(device_stack, "WORKDIR", tmp_path / ".tools/supabase-device")
    monkeypatch.setattr(device_stack, "running_db_port", lambda: None)
    monkeypatch.setattr(device_stack, "busy_ports", lambda: [])
    monkeypatch.delenv("SUPABASE_PROJECT_ID", raising=False)
    return tmp_path


def refused(stack: Path, text: str) -> None:
    with pytest.raises(device_stack.DeviceStackRefused, match=text):
        device_stack.prepare()
    assert not (stack / ".tools").exists()


def test_config_differs_only_in_project_and_ports(stack):
    result = device_stack.prepare()
    written = (Path(result["workdir"]) / "supabase/config.toml").read_text(encoding="utf-8")
    config = tomllib.loads(written)
    assert config["project_id"] == result["project"] == "exhibition-leads-phone"
    assert config["api"]["port"] == device_stack.API_PORT
    assert config["db"]["port"] == device_stack.DB_PORT
    assert result["mail"] == f"http://127.0.0.1:{config['local_smtp']['port']}"
    assert not [port for port in ports(config) if 54300 <= port < 54400]
    changed = [a for a, b in zip(SOURCE.splitlines(), written.splitlines(), strict=True) if a != b]
    assert all(line.startswith("project_id") or "port = 543" in line for line in changed)
    assert (Path(result["workdir"]) / "supabase/templates/confirmation.html").is_file()


def test_the_ports_are_a_block_the_firewall_rule_covers():
    path = ROOT / "scripts/test-integration.py"
    spec = importlib.util.spec_from_file_location("integration_runner_for_device", path)
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    assert device_stack.PORT_BASE in runner.ALLOWED_PORT_BASES


@pytest.mark.parametrize("name", ["exhibition-leads", "something-else"])
def test_another_project_name_is_refused(stack, monkeypatch, name):
    monkeypatch.setenv("SUPABASE_PROJECT_ID", name)
    refused(stack, "only uses 'exhibition-leads-phone'")


def test_the_runbooks_project_name_is_accepted(stack, monkeypatch):
    monkeypatch.setenv("SUPABASE_PROJECT_ID", "exhibition-leads-phone")
    assert device_stack.prepare()["project"] == "exhibition-leads-phone"


@pytest.mark.parametrize("name", ["DATABASE_URL", "MIGRATION_DATABASE_URL"])
@pytest.mark.parametrize("port", [":54322", "", ":bad"])
def test_a_directory_with_another_database_is_refused_and_left_alone(stack, name, port):
    env = stack / "backend/.env"
    env.write_text(f'{name}="postgresql://u:hidden-password@127.0.0.1{port}/postgres"\n', "utf-8")
    before = env.read_bytes()
    with pytest.raises(device_stack.DeviceStackRefused, match="nothing was changed") as error:
        device_stack.prepare()
    assert "hidden-password" not in str(error.value)
    assert env.read_bytes() == before and not (stack / ".tools").exists()


def test_a_directory_already_set_up_for_the_device_test_is_accepted(stack):
    url = f"postgresql://u:p@127.0.0.1:{device_stack.DB_PORT}/postgres"
    (stack / "backend/.env").write_text(f'DATABASE_URL="{url}"\n', "utf-8")
    assert device_stack.prepare() == device_stack.prepare()


def test_a_copied_example_env_without_a_database_is_accepted(stack):
    example = (ROOT / "backend/.env.example").read_text(encoding="utf-8")
    (stack / "backend/.env").write_text(example, "utf-8")
    device_stack.prepare()


def test_busy_ports_and_an_old_run_on_other_ports_are_refused(stack, monkeypatch):
    monkeypatch.setattr(device_stack, "busy_ports", lambda: [57222])
    refused(stack, "57222")
    monkeypatch.setattr(device_stack, "running_db_port", lambda: 54322)
    refused(stack, "already running on database port 54322")
    # 自己正在运行：端口是自己占着的，照常继续。
    monkeypatch.setattr(device_stack, "running_db_port", lambda: device_stack.DB_PORT)
    device_stack.prepare()


def test_stop_names_only_this_project_and_keeps_the_data(monkeypatch):
    calls = []

    class Done:
        returncode = 0

    monkeypatch.setattr(device_stack, "supabase_cli", lambda: "supabase")
    monkeypatch.setattr(
        device_stack.subprocess, "run", lambda command, **_: calls.append(command) or Done
    )
    assert device_stack.main(["stop"]) == 0
    assert calls == [["supabase", "stop", "--project-id", "exhibition-leads-phone"]]


def test_the_command_line_reports_a_refusal_in_one_line(stack, monkeypatch, capsys):
    monkeypatch.setenv("SUPABASE_PROJECT_ID", "exhibition-leads")
    assert device_stack.main(["prepare"]) == 2
    output = capsys.readouterr()
    assert output.out == "" and len(output.err.splitlines()) == 1


# ---- 反方向：真机测试的目录不能用默认的开发栈（QA EA-QA-94 第 1 条） ----


@pytest.fixture
def directory(tmp_path, monkeypatch):
    (tmp_path / "backend").mkdir()
    monkeypatch.setattr(local_stack, "ROOT", tmp_path)
    monkeypatch.setattr(local_stack, "DEVICE_WORKDIR", tmp_path / ".tools/supabase-device")
    monkeypatch.delenv("SUPABASE_WORKDIR", raising=False)
    return tmp_path


def mark(directory: Path, how: str) -> None:
    if how == "workdir":
        (directory / ".tools/supabase-device").mkdir(parents=True)
    else:
        url = f"postgresql://u:hidden-password@127.0.0.1:{device_stack.DB_PORT}/postgres"
        (directory / "backend/.env").write_text(f'{how}="{url}"\n', "utf-8")


@pytest.mark.parametrize("how", ["workdir", "DATABASE_URL", "MIGRATION_DATABASE_URL"])
def test_default_stack_is_refused_before_any_command_runs(directory, monkeypatch, capsys, how):
    mark(directory, how)
    monkeypatch.setattr(local_stack.subprocess, "run", lambda *a, **k: pytest.fail("CLI was run"))
    monkeypatch.setattr(local_stack, "supabase_cli", lambda: "supabase")
    # configure-local.py、reset-app-schema.py 第一步都是 supabase_status()。
    with pytest.raises(local_stack.CleanupRefused, match="set up for the device test"):
        local_stack.supabase_status()
    assert device_stack.main(["refuse-default"]) == 2
    assert "hidden-password" not in capsys.readouterr().err


def test_the_device_stack_itself_can_still_be_read(directory, monkeypatch):
    mark(directory, "workdir")
    monkeypatch.setattr(local_stack, "supabase_cli", lambda: "supabase")

    class Stopped:
        returncode, stdout, stderr = 1, "", "not running"

    monkeypatch.setattr(local_stack.subprocess, "run", lambda *a, **k: Stopped)
    with pytest.raises(RuntimeError, match="supabase status failed"):
        local_stack.supabase_status(directory / ".tools/supabase-device")
    monkeypatch.setenv("SUPABASE_WORKDIR", ".tools/supabase-device")
    with pytest.raises(RuntimeError, match="supabase status failed"):
        local_stack.supabase_status()


@pytest.mark.parametrize("port", ["54322", "bad"])
def test_a_normal_directory_is_not_refused(directory, port):
    assert device_stack.main(["refuse-default"]) == 0
    (directory / "backend/.env").write_text(f'DATABASE_URL="postgresql://127.0.0.1:{port}/x"\n')
    assert device_stack.main(["refuse-default"]) == 0


def test_every_start_script_checks_before_it_starts_anything():
    first_action = {
        "start-infra.ps1": "docker info",
        "start-compose.ps1": "'start-infra.ps1'",
        "start-lan-https.ps1": "& docker info",
    }
    for name, action in first_action.items():
        text = (ROOT / "scripts" / name).read_text(encoding="utf-8-sig")
        assert 0 < text.index("refuse-default") < text.index(action), name


@pytest.mark.skipif(sys.platform != "win32", reason="Windows PowerShell script")
@pytest.mark.parametrize("name", ["start-compose.ps1", "start-infra.ps1", "start-lan-https.ps1"])
def test_a_relative_python_path_is_resolved_from_the_repository_root(tmp_path, name):
    """从仓库以外运行也一样（QA 第二轮第 5 条）。假的 Python 总是拒绝，什么都不会启动。"""
    repo = tmp_path / "repo"
    (repo / "tools").mkdir(parents=True)
    shutil.copytree(ROOT / "scripts", repo / "scripts", ignore=shutil.ignore_patterns("*.pyc"))
    (repo / "tools/py.cmd").write_text(f'@echo %*>>"{tmp_path}\\calls.txt"\n@exit /b 2\n')
    command = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]
    command += [str(repo / "scripts" / name), "-Python", r".\tools\py.cmd"]
    if name == "start-lan-https.ps1":
        # 只读查询本机地址，脚本要求是这台电脑的私网 IP；没有就跳过。
        query = "(Get-NetIPAddress -AddressFamily IPv4).IPAddress -match '^(10|192\\.168)\\.'"
        found = subprocess.run(
            ["powershell", "-NoProfile", "-Command", query], capture_output=True, text=True
        ).stdout.split()
        if not found:
            pytest.skip("no private IPv4 address")
        command += ["-LanIp", found[0]]
    environment = {k: v for k, v in os.environ.items() if k != "SUPABASE_WORKDIR"}
    result = subprocess.run(
        command, cwd=tmp_path, env=environment, capture_output=True, timeout=60, check=False
    )
    assert result.returncode != 0
    calls = (tmp_path / "calls.txt").read_text().split()
    assert calls == ["scripts/device_stack.py", "refuse-default"]


def test_images_have_their_own_tags():
    text = (ROOT / "deploy/compose.device-test.yaml").read_text(encoding="utf-8")
    images = [line.split()[1] for line in text.splitlines() if line.strip().startswith("image:")]
    assert sorted(images) == [
        "exhibition-leads-api:device-test",
        "exhibition-leads-web:device-test",
    ]
