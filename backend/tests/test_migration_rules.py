"""迁移文件规则（架构师决定，ADR 0014“迁移冻结”）：不连数据库的单元测试。

1. 本地提前发现改动：``backend/alembic/versions.sha256`` 每行是一个迁移文件的 SHA-256
   和文件名；``versions/`` 中每个文件都必须在列表里且哈希一致，列表里也不能有多余的行。
   新增迁移时在列表末尾追加一行。PO 规则：修改本文件、检查脚本、versions/、Alembic 配置、
   调用 alembic 的脚本或 CI 工作流的 PR，须先取得 Software Architect 的书面批准，PO 才做业务
   验收，否则不能合并（见 backend/alembic/README.md 规则 5）。
   真正的冻结规则由 CI 的 ``scripts/check_migrations_immutable.py`` 按提交历史判断（哈希列表
   可以和迁移一起被改掉，QA r5 U8），本文件后半部分在临时 git 仓库里测试它。
   哈希按 LF 换行计算（``.gitattributes`` 固定 LF；为容忍 Windows 上已有的 CRLF 检出，先把 CRLF
   归一为 LF），所以任何可见字符、注释或格式变化都会失败。
2. 迁移文件只能导入 alembic 和标准库：不导入应用代码，也不互相导入——应用代码以后会变，
   而迁移必须永远按当初的样子重放。
"""

import ast
import hashlib
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
VERSIONS = BACKEND / "alembic" / "versions"
CHECKSUMS = BACKEND / "alembic" / "versions.sha256"
FROZEN_MESSAGE = "迁移提交后不能修改，请恢复原内容并新建修订号"


def file_hash(path: Path) -> str:
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def test_migration_files_match_the_frozen_checksums():
    listed = {}
    for line in CHECKSUMS.read_text(encoding="utf-8").splitlines():
        digest, name = line.split("  ", 1)
        assert name not in listed, f"{FROZEN_MESSAGE}: duplicate line for {name}"
        listed[name] = digest
    actual = {path.name: file_hash(path) for path in sorted(VERSIONS.glob("*.py"))}
    missing = sorted(set(actual) - set(listed))
    extra = sorted(set(listed) - set(actual))
    changed = sorted(name for name in set(actual) & set(listed) if actual[name] != listed[name])
    assert not missing, f"新迁移要在 versions.sha256 末尾追加一行: {missing}"
    assert not extra, f"{FROZEN_MESSAGE}: 列表中的迁移文件不存在 {extra}"
    assert not changed, f"{FROZEN_MESSAGE}: {changed}"


def test_migrations_import_only_alembic_and_the_standard_library():
    allowed = set(sys.stdlib_module_names) | {"alembic", "__future__"}
    for path in sorted(VERSIONS.glob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                roots = [alias.name.split(".")[0] for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                assert node.level == 0, f"{path.name}: relative import"
                roots = [(node.module or "").split(".")[0]]
            else:
                continue
            for root in roots:
                assert root in allowed, f"{path.name} imports {root!r}; only alembic/stdlib allowed"


# ---------------------------------------------------------------------------
# scripts/check_migrations_immutable.py：在临时 git 仓库里构造历史，验证“初始内容”规则。
# 不需要数据库，CI migrations 任务（每个 PR 都跑）和 backend 任务都会运行。
# ---------------------------------------------------------------------------

REPO_ROOT = BACKEND.parent
CHECK_SCRIPT = REPO_ROOT / "scripts" / "check_migrations_immutable.py"
REL_VERSIONS = "backend/alembic/versions"
ALEMBIC_INI = "[alembic]\nscript_location = %(here)s/alembic\n"


class Repo:
    """临时 git 仓库的小工具：写文件、提交、切分支、运行冻结检查。"""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "test@example.invalid")
        self.git("config", "user.name", "test")
        self.git("config", "core.autocrlf", "false")
        self.git("config", "commit.gpgsign", "false")

    def git(self, *args: str) -> str:
        result = subprocess.run(
            ["git", *args], cwd=self.root, capture_output=True, text=True, check=False
        )
        assert result.returncode == 0, f"git {args}: {result.stderr}"
        return result.stdout.strip()

    def write_file(self, relative: str, content: str | bytes) -> None:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        data = content if isinstance(content, bytes) else content.encode("utf-8")
        path.write_bytes(data)
        self.git("add", "-A")

    def write(self, name: str, content: str | bytes) -> None:
        self.write_file(f"{REL_VERSIONS}/{name}", content)

    def write_checksums(self) -> None:
        """模拟同时更新 versions.sha256（U8/C7：哈希列表一起改也挡不住历史检查）。"""
        lines = [
            f"{file_hash(path)}  {path.name}"
            for path in sorted((self.root / REL_VERSIONS).glob("*.py"))
        ]
        checksums = self.root / "backend" / "alembic" / "versions.sha256"
        checksums.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
        self.git("add", "-A")

    def remove(self, name: str) -> None:
        self.git("rm", "-q", f"{REL_VERSIONS}/{name}")

    def commit(self, message: str) -> str:
        self.git("commit", "-q", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def check(self, base: str = "main") -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, str(CHECK_SCRIPT), "--base", base],
            cwd=self.root,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
            check=False,
        )


@pytest.fixture
def repo(tmp_path: Path) -> Repo:
    """main 上已有 m1（已合并的迁移），当前在分支 feature 上。"""
    repo = Repo(tmp_path)
    repo.write_file("backend/alembic.ini", ALEMBIC_INI)
    repo.write_file("backend/alembic/env.py", "# env\n")
    repo.write("m1.py", "revision = 'm1'\n")
    repo.commit("m1 on main")
    repo.git("checkout", "-q", "-b", "feature")
    return repo


def assert_passes(result: subprocess.CompletedProcess) -> None:
    assert result.returncode == 0, result.stdout + result.stderr


def assert_frozen(result: subprocess.CompletedProcess, name: str) -> None:
    assert result.returncode == 1, result.stdout + result.stderr
    assert FROZEN_MESSAGE in result.stdout
    assert f"{REL_VERSIONS}/{name}" in result.stdout


def test_freeze_only_adding_migrations_passes(repo: Repo):
    repo.write("m2.py", "revision = 'm2'\n")
    repo.commit("add m2")
    repo.write("m3.py", "revision = 'm3'\n")
    repo.commit("add m3")
    assert_passes(repo.check())


def test_freeze_modifying_a_branch_migration_in_a_later_commit_fails(repo: Repo):
    repo.write("m2.py", "revision = 'm2'\n")
    repo.commit("add m2")
    repo.write("m2.py", "revision = 'm2'\n# tweak\n")
    repo.commit("modify m2")
    assert_frozen(repo.check(), "m2.py")


def test_freeze_restoring_original_and_adding_new_revision_passes(repo: Repo):
    repo.write("m2.py", "revision = 'm2'\n")
    repo.commit("add m2")
    repo.write("m2.py", "revision = 'm2'\n# tweak\n")
    repo.commit("modify m2")
    repo.write("m2.py", "revision = 'm2'\n")
    repo.write("m3.py", "revision = 'm3'  # the change, as a new revision\n")
    repo.commit("restore m2, add m3")
    assert_passes(repo.check())


def test_freeze_merging_main_that_added_a_migration_passes(repo: Repo):
    repo.write("m2.py", "revision = 'm2'\n")
    repo.commit("add m2 on feature")
    repo.git("checkout", "-q", "main")
    repo.write("m9.py", "revision = 'm9'\n")
    repo.commit("main adds m9")
    repo.git("checkout", "-q", "feature")
    repo.git("merge", "-q", "--no-edit", "main")
    assert_passes(repo.check())


def test_freeze_modifying_a_migration_already_on_main_fails(repo: Repo):
    repo.write("m1.py", "revision = 'm1'\n# tweak\n")
    repo.commit("modify m1")
    assert_frozen(repo.check(), "m1.py")


@pytest.mark.parametrize("name", ["m1.py", "m2.py"])
def test_freeze_delete_then_recreate_with_different_content_fails(repo: Repo, name: str):
    if name == "m2.py":
        repo.write("m2.py", "revision = 'm2'\n")
        repo.commit("add m2")
    repo.remove(name)
    repo.commit(f"delete {name}")
    repo.write(name, "revision = 'recreated'\n")
    repo.commit(f"recreate {name}")
    assert_frozen(repo.check(), name)


@pytest.mark.parametrize("name", ["m1.py", "m2.py"])
def test_freeze_rename_fails(repo: Repo, name: str):
    if name == "m2.py":
        repo.write("m2.py", "revision = 'm2'\n")
        repo.commit("add m2")
    repo.git("mv", f"{REL_VERSIONS}/{name}", f"{REL_VERSIONS}/renamed_{name}")
    repo.commit(f"rename {name}")
    assert_frozen(repo.check(), name)


@pytest.mark.parametrize("name", ["m1.py", "m2.py"])
def test_freeze_modification_smuggled_in_a_merge_commit_fails(repo: Repo, name: str):
    repo.write("m2.py", "revision = 'm2'\n")
    repo.commit("add m2")
    repo.git("checkout", "-q", "main")
    repo.write("m9.py", "revision = 'm9'\n")
    repo.commit("main adds m9")
    repo.git("checkout", "-q", "feature")
    repo.git("merge", "-q", "--no-commit", "--no-ff", "main")
    repo.write(name, "revision = 'smuggled'\n")
    repo.commit("merge main (with a hidden edit)")
    # 合并提交的 diff 对两个父提交都“不像修改”，但完整树里内容变了。
    assert repo.git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD") == ""
    assert_frozen(repo.check(), name)


def test_freeze_mode_only_change_fails(repo: Repo):
    repo.git("update-index", "--chmod=+x", f"{REL_VERSIONS}/m1.py")
    repo.commit("chmod m1")
    assert_frozen(repo.check(), "m1.py")


def test_freeze_qa_u8_modify_branch_migration_and_its_hash_together_fails(repo: Repo):
    """QA r5 U8：迁移只在分支上（不在 main），同时修改迁移和 versions.sha256 中的哈希。"""
    repo.write("m2.py", "revision = 'm2'\n")
    repo.write_checksums()
    repo.commit("add m2 + checksum")
    repo.write("m2.py", "revision = 'm2'\n# security fix in place\n")
    repo.write_checksums()
    repo.commit("modify m2 and update its checksum")
    assert_frozen(repo.check(), "m2.py")


def test_freeze_qa_c7_modify_in_a_second_pr_commit_fails_against_main(repo: Repo):
    """QA r5 C7：PR 分支已推送 m2，后续 PR 提交再改它；CI 只与 origin/main（此处 main）比较。"""
    repo.write("m2.py", "revision = 'm2'\n")
    repo.write_checksums()
    pushed = repo.commit("first PR commit (pushed)")
    repo.write("m2.py", "revision = 'm2'\n# second PR commit edits it\n")
    repo.write_checksums()
    repo.commit("second PR commit")
    assert_frozen(repo.check("main"), "m2.py")
    assert_frozen(repo.check(pushed), "m2.py")


def test_freeze_push_event_uses_before_sha_as_base(repo: Repo):
    """push 到 main：base = github.event.before。"""
    repo.git("checkout", "-q", "main")
    before = repo.git("rev-parse", "HEAD")
    repo.write("m2.py", "revision = 'm2'\n")
    repo.commit("push adds m2")
    assert_passes(repo.check(before))
    repo.write("m1.py", "revision = 'm1'\n# tweak\n")
    repo.commit("push modifies m1")
    assert_frozen(repo.check(before), "m1.py")


def test_freeze_unknown_base_exits_2(repo: Repo):
    assert repo.check("does-not-exist").returncode == 2


# --- 架构师批准的 (a)(b)(c) 规则的补充用例（QA EA-QA-09 B） ---


def test_freeze_old_branch_merging_main_that_deleted_a_migration_passes(repo: Repo):
    """QA D1 / PR #4：分支分叉后只改了无关文件，main 删除了一个迁移，分支 merge main → 通过。

    分叉前就有的 m1 存在于分支第一个提交的父提交中，不算本分支引入。
    """
    repo.write_file("docs/unrelated.txt", "x\n")
    repo.commit("branch: unrelated change")
    repo.git("checkout", "-q", "main")
    repo.remove("m1.py")
    repo.commit("main: sanctioned deletion of m1")
    repo.git("checkout", "-q", "feature")
    repo.git("merge", "-q", "--no-edit", "main")
    assert_passes(repo.check())


def test_freeze_resurrecting_a_modified_inherited_migration_fails(repo: Repo):
    """规则 (c)：分支改了继承来的 m1，main 删除 m1，合并时保留修改版 → 失败。"""
    repo.write("m1.py", "revision = 'm1'\n# edited on branch\n")
    repo.commit("branch edits m1")
    repo.git("checkout", "-q", "main")
    repo.remove("m1.py")
    repo.commit("main deletes m1")
    repo.git("checkout", "-q", "feature")
    subprocess.run(["git", "merge", "--no-edit", "main"], cwd=repo.root, capture_output=True)
    repo.write("m1.py", "revision = 'm1'\n# edited on branch\n")  # 解决冲突：保留修改版
    repo.commit("merge main, keep edited m1")
    assert_frozen(repo.check(), "m1.py")


def test_freeze_cherry_pick_from_main_then_merge_main_passes(repo: Repo):
    repo.git("checkout", "-q", "main")
    repo.write("m9.py", "revision = 'm9'\n")
    picked = repo.commit("main adds m9")
    repo.git("checkout", "-q", "feature")
    repo.git("cherry-pick", picked)
    repo.write("m2.py", "revision = 'm2'\n")
    repo.commit("add m2")
    repo.git("merge", "-q", "--no-edit", "main")
    assert_passes(repo.check())


@pytest.mark.parametrize("name", ["m1.py", "m2.py"])
def test_freeze_delete_then_recreate_with_identical_content_passes(repo: Repo, name: str):
    content = "revision = 'm1'\n" if name == "m1.py" else "revision = 'm2'\n"
    if name == "m2.py":
        repo.write("m2.py", content)
        repo.commit("add m2")
    repo.remove(name)
    repo.commit(f"delete {name}")
    repo.write(name, content)
    repo.commit(f"recreate {name} identically")
    assert_passes(repo.check())


@pytest.mark.parametrize("keep", ["main", "branch", "move_branch_copy"])
def test_freeze_add_add_conflict_with_main_fails(repo: Repo, keep: str):
    """同名新增冲突：无论保留哪一边，后合并的分支都失败（不能静默通过）。"""
    repo.write("m5.py", "revision = 'm5'  # branch\n")
    repo.commit("branch adds m5")
    repo.git("checkout", "-q", "main")
    repo.write("m5.py", "revision = 'm5'  # main\n")
    repo.commit("main adds m5")
    repo.git("checkout", "-q", "feature")
    subprocess.run(["git", "merge", "--no-edit", "main"], cwd=repo.root, capture_output=True)
    repo.write("m5.py", f"revision = 'm5'  # {'branch' if keep == 'branch' else 'main'}\n")
    if keep == "move_branch_copy":
        repo.write("m6.py", "revision = 'm6'  # branch\n")
    repo.commit("resolve conflict")
    assert_frozen(repo.check(), "m5.py")


def test_freeze_two_sub_branches_adding_same_name_differently_fails(repo: Repo):
    """QA A9e：分支内部两条子分支各自新增同名迁移（内容不同）后合并 → 失败。"""
    repo.git("checkout", "-q", "-b", "sub")
    repo.write("m5.py", "revision = 'm5'  # sub\n")
    repo.commit("sub adds m5")
    repo.git("checkout", "-q", "feature")
    repo.write("m5.py", "revision = 'm5'  # feature\n")
    repo.commit("feature adds m5")
    subprocess.run(["git", "merge", "--no-edit", "sub"], cwd=repo.root, capture_output=True)
    repo.write("m5.py", "revision = 'm5'  # feature\n")
    repo.commit("merge sub")
    assert_frozen(repo.check(), "m5.py")


def test_freeze_failure_names_the_introducing_commit(repo: Repo):
    repo.write("m2.py", "revision = 'm2'\n")
    introduced = repo.commit("add m2 here")
    repo.write("m2.py", "revision = 'm2'\n# tweak\n")
    repo.commit("modify m2")
    result = repo.check()
    assert_frozen(result, "m2.py")
    assert f"first committed in {introduced[:7]}" in result.stdout
    assert "add m2 here" in result.stdout


def test_freeze_crlf_working_copy_normalised_by_gitattributes_passes(repo: Repo):
    repo.write_file(".gitattributes", "*.py text eol=lf\n")
    repo.commit("attributes")
    repo.write("m1.py", b"revision = 'm1'\r\n")  # Windows 检出形态；git add 规范成 LF
    repo.commit("touch m1 with CRLF working copy")
    assert repo.git("status", "--porcelain") == ""
    assert_passes(repo.check())


@pytest.mark.parametrize(
    "content",
    [b"revision = 'm1'\r\n", b"\xef\xbb\xbfrevision = 'm1'\n", b"revision = 'm1'\n\n"],
    ids=["committed-crlf", "bom", "trailing-blank-line"],
)
def test_freeze_line_endings_bom_and_blank_lines_are_changes(repo: Repo, content: bytes):
    repo.write("m1.py", content)
    repo.commit("byte-level change")
    assert_frozen(repo.check(), "m1.py")


def test_freeze_shallow_clone_exits_2_with_hint(repo: Repo, tmp_path_factory):
    repo.write("m2.py", "revision = 'm2'\n")
    repo.commit("add m2")
    clone = tmp_path_factory.mktemp("shallow")
    subprocess.run(
        ["git", "clone", "-q", "--depth", "1", "--no-single-branch", repo.root.as_uri(), clone],
        check=True,
        capture_output=True,
    )
    shallow = Repo.__new__(Repo)
    shallow.root = clone
    shallow.git("checkout", "-q", "feature")
    result = shallow.check("origin/main")
    assert result.returncode == 2, result.stdout
    assert "fetch-depth: 0" in result.stdout


@pytest.mark.parametrize("base", ["", "0000000000000000000000000000000000000000"])
def test_freeze_empty_push_before_exits_2(repo: Repo, base: str):
    assert repo.check(base).returncode == 2


@pytest.mark.parametrize(
    ("relative", "content"),
    [
        ("backend/alembic.ini", ALEMBIC_INI + "version_locations = %(here)s/elsewhere\n"),
        ("backend/alembic.ini", ALEMBIC_INI + "Version_Locations = %(here)s/elsewhere\n"),
        ("backend/alembic.ini", ALEMBIC_INI + "version_path_separator = ;\n"),
        ("backend/alembic.ini", "[alembic]\nscript_location = %(here)s/other\n"),
        (
            "backend/pyproject.toml",
            '[project]\nname = "x"\n\n[tool.alembic]\nversion_locations = '
            '["%(here)s/alembic/versions", "%(here)s/alembic/extra"]\n',
        ),
        ("backend/pyproject.toml", '[tool.alembic]\nscript_location = "%(here)s/alembic"\n'),
    ],
    ids=[
        "ini-version-locations",
        "ini-version-locations-case",
        "ini-version-path-separator",
        "ini-script-location",
        "pyproject-tool-alembic-g5",
        "pyproject-tool-alembic-any-key",
    ],
)
def test_freeze_config_guard_rejects_extra_migration_directories(
    repo: Repo, relative: str, content: str
):
    """QA A14d/G5：配置把迁移目录指到检查范围之外，文本守卫提前失败（按键名解析）。"""
    repo.write_file(relative, content)
    repo.commit("point alembic elsewhere")
    result = repo.check()
    assert result.returncode == 1, result.stdout
    assert relative in result.stdout


@pytest.mark.parametrize(
    ("relative", "content"),
    [
        ("backend/alembic.ini", ALEMBIC_INI + "recursive_version_locations = true\n"),
        ("backend/alembic.ini", ALEMBIC_INI + "# version_locations = %(here)s/x\n"),
        ("backend/alembic/env.py", "# context.config version_locations: see README\n"),
        ("backend/pyproject.toml", "[tool.ruff]\nline-length = 100\n"),
    ],
    ids=["g9-recursive-version-locations", "ini-comment", "env-py-mention", "pyproject-no-alembic"],
)
def test_freeze_config_guard_has_no_substring_false_positives(
    repo: Repo, relative: str, content: str
):
    """QA G9：只按键名判断；recursive_version_locations、注释和 env.py 中的文字都不误报。

    env.py 运行时改目录（QA G4）不靠文本发现，由 backend 任务的实际加载集合测试兜住。
    """
    repo.write_file(relative, content)
    repo.commit("harmless config")
    assert_passes(repo.check())


# --- 规则 (d)：versions/ 只能放模式 100644 的 .py 普通文件（QA D5/G7） ---


def add_index_entry(repo: Repo, mode: str, name: str, content: str) -> None:
    """不经过工作区直接写入索引项，Windows 上也能构造符号链接（120000）。"""
    if mode == "160000":
        sha = repo.git("rev-parse", "HEAD")  # 子模块条目指向一个提交
    else:
        sha = subprocess.run(
            ["git", "hash-object", "-w", "--stdin"],
            cwd=repo.root,
            input=content,
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
    repo.git("update-index", "--add", "--cacheinfo", f"{mode},{sha},{REL_VERSIONS}/{name}")


def assert_kind_rejected(result: subprocess.CompletedProcess, name: str, mode: str) -> None:
    assert result.returncode == 1, result.stdout + result.stderr
    assert f"{REL_VERSIONS}/{name}: mode {mode}" in result.stdout, result.stdout


def test_freeze_qa_g7_symlink_in_versions_fails_naming_mode(repo: Repo):
    """QA G7：versions/ 下的符号链接指向目录外的文件（之后改目标文件，检查看不到）。"""
    repo.write_file("outside/m7.py", "revision = 'm7'\n")
    add_index_entry(repo, "120000", "m7.py", "../../../outside/m7.py")
    repo.commit("add symlinked migration")
    assert_kind_rejected(repo.check(), "m7.py", "120000")


def test_freeze_submodule_in_versions_fails_naming_mode(repo: Repo):
    add_index_entry(repo, "160000", "vendored", "")
    repo.commit("add submodule entry")
    assert_kind_rejected(repo.check(), "vendored", "160000")


def test_freeze_executable_migration_fails_naming_mode(repo: Repo):
    repo.write("m2.py", "revision = 'm2'\n")
    repo.git("update-index", "--chmod=+x", f"{REL_VERSIONS}/m2.py")
    repo.commit("add executable m2")
    assert_kind_rejected(repo.check(), "m2.py", "100755")


@pytest.mark.parametrize("name", ["notes.txt", "m2.pyc", "README"])
def test_freeze_non_py_file_in_versions_fails(repo: Repo, name: str):
    repo.write(name, "not a migration\n")
    repo.commit(f"add {name}")
    result = repo.check()
    assert_kind_rejected(result, name, "100644")
    assert "not a .py file" in result.stdout


def test_freeze_symlink_introduced_then_replaced_still_fails(repo: Repo):
    """引入时是符号链接、之后换成普通文件：引入时的形态也要检查（链接可能已被执行过）。"""
    add_index_entry(repo, "120000", "m7.py", "../elsewhere.py")
    repo.commit("add symlink m7")
    repo.git("rm", "-q", "--cached", f"{REL_VERSIONS}/m7.py")
    repo.write("m7.py", "revision = 'm7'\n")
    repo.commit("replace m7 with a regular file")
    result = repo.check()
    assert result.returncode == 1, result.stdout
    assert f"{REL_VERSIONS}/m7.py: mode 120000" in result.stdout


# ---------------------------------------------------------------------------
# 调用点测试（架构师设计 EA-SEC-04）：仓库里每个调用 alembic 的地方都必须正好是
# ``python -m alembic upgrade head``——不带 -c、-x、ALEMBIC_CONFIG。实际加载集合测试
# （tests/test_migration_load_set.py）只验证这一种启动方式，别的写法会让它验证的不是生产实际执行的。
# 新增调用点时必须把文件加入 CALL_SITES（发现测试会扫描所有被 git 跟踪的文件）。
# ---------------------------------------------------------------------------

# 文件 -> 其中列表形式的 ``[..., "-m", "alembic", ...]`` 调用个数。数为 0 的文件通过
# local_supabase.apply_migrations() 间接调用（只传 backend_env 生成的变量），或者（Dockerfile）
# 只复制迁移文件；它们同样不能出现 ALEMBIC_CONFIG 或其他 alembic 命令行。
CALL_SITES = {
    "scripts/local_supabase.py": 1,  # apply_migrations：本机配置、重置和集成测试共用
    "scripts/reset-app-schema.py": 0,
    "scripts/configure-local.py": 0,
    "scripts/test-integration.py": 0,
    "deploy/compose.yaml": 1,  # 生产迁移命令（maintenance 服务）
    "backend/Dockerfile": 0,
    "backend/tests/test_team_structure.py": 1,
}
# 数据库测试的辅助函数可以把库升级到指定 revision（例如先停在 tb0004 再验证 tb0005，PR #16），
# 所以目标可以不是 head；但同样不能带 -c、-x 或 ALEMBIC_CONFIG——配置加载路径与生产相同，
# 实际加载集合测试的结论对它们同样成立。生产和本机脚本的调用点必须正好是 upgrade head。
TEST_HELPER_SITES = {"backend/tests/test_team_structure.py"}
TEST_HELPER_ARGUMENTS = re.compile(r""",["']upgrade["'],(["'][A-Za-z0-9_]+["']|[A-Za-z_]\w*)""")
# 测试工具本身（会出现被检查的写法）和文档不算调用点。
HARNESS = {
    "backend/tests/test_migration_rules.py",
    "backend/tests/test_migration_load_set.py",
    "backend/tests/alembic_load_set.py",
}
LIST_CALL = re.compile(r"""\[([^\[\]]*?)["']-m["']\s*,\s*["']alembic["']([^\]]*)\]""")
ALLOWED_LAUNCHERS = {'"python",', "python,", "sys.executable,"}
PY_HINTS = re.compile(
    r"""["']-m["']\s*,\s*["']alembic["']|apply_migrations\(|["']ALEMBIC_CONFIG["']"""
    r"""|alembic\.command|from alembic import command|alembic\.config import main|CommandLine\("""
    r"""|run_module\(\s*["']alembic"""
)
TEXT_HINTS = re.compile(
    r"""-m["',\s]+alembic\b|ALEMBIC_CONFIG|\balembic\s+(upgrade|downgrade|stamp|heads?|current"""
    r"""|history|revision|merge|check|branches|show|edit|init|ensure_version)\b"""
)


def call_site_problems(relative: str, text: str, expected_calls: int) -> list[str]:
    """检查一个调用点文件：列表形式的调用必须正好是 python -m alembic upgrade head。"""
    problems = []
    calls = LIST_CALL.findall(text)
    for launcher, rest in calls:
        launcher = " ".join(launcher.split())
        arguments = "".join(rest.split()).replace("'", '"')
        if relative in TEST_HELPER_SITES:
            allowed = TEST_HELPER_ARGUMENTS.fullmatch(arguments) is not None
        else:
            allowed = arguments == ',"upgrade","head"'
        if launcher not in ALLOWED_LAUNCHERS or not allowed:
            problems.append(f"{relative}: must be exactly python -m alembic upgrade head")
    if len(calls) != expected_calls:
        problems.append(
            f"{relative}: expected {expected_calls} alembic call(s), found {len(calls)}"
        )
    if "ALEMBIC_CONFIG" in text:
        problems.append(f"{relative}: must not use ALEMBIC_CONFIG")
    if not relative.endswith(".py") and re.search(
        r"\balembic\b[^\n]*\s(-c|--config|-x|-n)\b", text
    ):
        problems.append(f"{relative}: alembic options -c/-x/-n are not allowed")
    return problems


def tracked_files() -> list[str]:
    return subprocess.run(
        ["git", "ls-files", "-z"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    ).stdout.split("\0")[:-1]


@pytest.mark.parametrize(("relative", "expected"), sorted(CALL_SITES.items()))
def test_alembic_call_sites_use_exactly_upgrade_head(relative: str, expected: int):
    text = (REPO_ROOT / relative).read_text(encoding="utf-8")
    assert call_site_problems(relative, text, expected) == []


def test_every_alembic_call_site_is_listed():
    """发现测试：被跟踪的文件中凡是像在调用 alembic 的，都必须在 CALL_SITES 里。"""
    unlisted = []
    for relative in tracked_files():
        if (
            relative in CALL_SITES
            or relative in HARNESS
            or relative.endswith(".md")
            or relative.startswith(("docs/", f"{REL_VERSIONS}/"))
        ):
            continue
        try:
            text = (REPO_ROOT / relative).read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):  # 二进制文件、已删除未提交的文件
            continue
        hints = PY_HINTS if relative.endswith(".py") else TEXT_HINTS
        if hints.search(text):
            unlisted.append(relative)
    assert unlisted == [], f"new alembic call sites must be added to CALL_SITES: {unlisted}"


MUTATIONS = {
    "dash-c": '"alembic", "-c", "other.ini", "upgrade"',
    "dash-x": '"alembic", "-x", "dir=extra", "upgrade"',
    "heads": '"upgrade", "heads"',  # 只对必须是 upgrade head 的调用点
}


@pytest.mark.parametrize(
    ("relative", "mutation"),
    [
        (relative, mutation)
        for relative, count in sorted(CALL_SITES.items())
        if count
        for mutation in MUTATIONS
        if not (mutation == "heads" and relative in TEST_HELPER_SITES)
    ],
)
def test_call_site_check_rejects_other_alembic_invocations(relative: str, mutation: str):
    """验收：把任何调用改成带 ``-c other.ini``（或 -x、别的目标）都会被发现。"""
    text = (REPO_ROOT / relative).read_text(encoding="utf-8")
    if mutation == "heads":
        pattern = r"""["']upgrade["']\s*,\s*["']head["']"""
    else:
        pattern = r"""["']alembic["']\s*,\s*["']upgrade["']"""
    mutated = re.sub(pattern, MUTATIONS[mutation], text, count=1)
    assert mutated != text
    assert call_site_problems(relative, mutated, CALL_SITES[relative]) != []


@pytest.mark.parametrize(
    "text",
    [
        "    environment:\n      ALEMBIC_CONFIG: /app/other.ini\n",
        "ENV ALEMBIC_CONFIG=/app/other.ini\n",
        "RUN python -m alembic -c other.ini upgrade head\n",
    ],
    ids=["compose-env", "dockerfile-env", "dockerfile-run"],
)
def test_call_site_check_rejects_alembic_config_and_shell_forms(text: str):
    assert call_site_problems("backend/Dockerfile", text, 0) != []
