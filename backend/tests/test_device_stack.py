"""真机测试的数据库（EA-DEVICE-01）：只用自己的项目名和端口，碰到别的数据库就拒绝、什么都不改。"""

import importlib.util
import tomllib
from pathlib import Path

import device_stack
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
