"""EA-SEC-06 守卫：config.toml 引用的邮件模板在仓库里，也会进集成测试栈。不需要数据库。

模板文件缺失时 Supabase CLI 拒绝加载整份配置（``Invalid config for … content_path``），
测试栈起不来；
邮件里出现链接则会让验证码失效（两者共用一个凭证），所以两件事都在这里检查。
"""

from __future__ import annotations

import importlib.util
import os
import tomllib
from pathlib import Path
from types import ModuleType

import pytest

REPO = Path(__file__).resolve().parents[2]


@pytest.fixture
def runner(tmp_path, monkeypatch) -> ModuleType:
    """加载 scripts/test-integration.py，生成目录改到临时目录，不动正在用的 .tools。"""
    spec = importlib.util.spec_from_file_location(
        "test_integration_runner", REPO / "scripts/test-integration.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, "WORKDIR", tmp_path / "work")
    return module


def content_paths(value: object) -> list[str]:
    """配置里所有 content_path（邮件模板和通知模板都算）。"""
    if not isinstance(value, dict):
        return []
    found = [value["content_path"]] if "content_path" in value else []
    return found + [path for item in value.values() for path in content_paths(item)]


def test_every_content_path_exists_in_repository_and_generated_stack(runner):
    runner.write_test_config(55300)
    for root in (REPO, runner.WORKDIR):
        config = tomllib.loads((root / "supabase/config.toml").read_text(encoding="utf-8"))
        paths = content_paths(config)
        assert len(paths) >= 2
        # CLI 按 --workdir（supabase/ 的上一级）解析相对路径。
        assert [path for path in paths if not (root / path).is_file()] == []


def test_templates_are_replaced_not_merged(runner):
    runner.write_test_config(55300)
    copied = runner.WORKDIR / "supabase/templates"
    (copied / "deleted-from-repository.html").write_text("old", encoding="utf-8")
    runner.write_test_config(55300)
    assert {p.name for p in copied.iterdir()} == {
        p.name for p in (REPO / "supabase/templates").iterdir()
    }


@pytest.mark.parametrize("kind", ["directory", "symlink"])
def test_only_regular_template_files_are_copied(runner, tmp_path, monkeypatch, kind):
    root = tmp_path / "repo"
    templates = root / "supabase/templates"
    templates.mkdir(parents=True)
    (root / "supabase/config.toml").write_text(
        'project_id = "x"\n\n[api]\nenabled = false\n', encoding="utf-8"
    )
    if kind == "directory":
        (templates / "nested").mkdir()
    else:
        outside = tmp_path / "outside.html"
        outside.write_text("secret", encoding="utf-8")
        try:
            os.symlink(outside, templates / "link.html")
        except OSError:
            pytest.skip("this Windows account cannot create symbolic links")
    monkeypatch.setattr(runner, "ROOT", root)
    with pytest.raises(RuntimeError, match="not a regular file"):
        runner.write_test_config(55300)
    assert not (runner.WORKDIR / "supabase/templates").exists()


def test_confirmation_and_recovery_mails_hold_a_code_and_no_link():
    config = tomllib.loads((REPO / "supabase/config.toml").read_text(encoding="utf-8"))
    email = config["auth"]["email"]
    assert (email["otp_expiry"], email["otp_length"]) == (600, 6)
    for name in ("confirmation", "recovery"):
        html = (REPO / email["template"][name]["content_path"]).read_text(encoding="utf-8")
        assert html.count("{{ .Token }}") == 1
        for link in ("ConfirmationURL", "TokenHash", "RedirectTo", "SiteURL", "href", "http"):
            assert link not in html, f"{name}: {link}"
