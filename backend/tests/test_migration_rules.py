"""迁移文件规则（架构师决定，ADR 0014“迁移冻结”）：不连数据库的单元测试。

1. 本地提前发现改动：``backend/alembic/versions.sha256`` 每行是一个迁移文件的 SHA-256
   和文件名；``versions/`` 中每个文件都必须在列表里且哈希一致，列表里也不能有多余的行。
   新增迁移时在列表末尾追加一行；修改已有行的 PR 必须在说明里写明并经架构师评审。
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

    def write(self, name: str, content: str) -> None:
        path = self.root / REL_VERSIONS / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8", newline="\n")
        self.git("add", "-A")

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
