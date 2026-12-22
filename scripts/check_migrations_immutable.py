"""CI 检查：迁移文件一经提交就冻结（架构师决定，ADR 0014“迁移冻结规则”）。

用法（需要完整历史，CI 中 checkout 用 fetch-depth: 0）::

    python scripts/check_migrations_immutable.py             # PR：默认与 origin/main 比较
    python scripts/check_migrations_immutable.py --base <ref> # push 到 main：--base <event.before>

记号：``base = merge-base(<--base>, HEAD)``；V = ``backend/alembic/versions/``；条目是
``git ls-tree`` 读出的 (路径, 模式, blob)。规则（架构师批准）：

(a) **base 中的迁移**：base 里 V 下的每个条目，HEAD 中必须有同一路径且模式、blob 相同。
(b) **本分支引入的迁移**：对 ``git rev-list base..HEAD`` 中的每个提交 C，若 C 中有某路径而 C 的
    **所有父提交**中都没有这个路径，就说 C“引入”了它。每个被引入的条目，HEAD 中必须仍有且
    模式、blob 与引入时相同。只看“所有父提交都没有”，所以分叉前就继承下来的文件（例如 main
    后来删除的旧迁移）不算本分支引入，merge main 带进来的迁移也不算（某个父提交里已有）。
(c) **HEAD 中的迁移都有出处**：HEAD 里 V 下的每个条目，要么与 base 中的相同，要么与 base..HEAD
    中某次引入相同。这挡住“分支修改继承来的迁移、main 删除它、合并时又把修改版带回来”。
(d) **versions/ 只放普通文件**：HEAD 和每次引入中，V 下的条目必须是模式 100644 的 ``.py`` 文件；
    符号链接（120000，可指向 V 之外的文件）、子模块（160000）、可执行位（100755）、其他扩展名都失败，
    并写明文件和模式（QA D5/G7）。

由此：后续提交修改/删除/改名/改模式、合并提交夹带修改、删除后用不同内容重建都会失败；
删除后用相同内容重建、恢复原内容再新建修订号会通过。比较的是 git blob，所以工作区的 CRLF
（被 ``.gitattributes`` 规范成 LF）不影响结果，而提交进去的 CRLF、BOM、空行都算修改。

冻结粒度是“提交”：Git 历史无法知道哪些提交推送过，所以新迁移要在一个提交里写完再推送；
本地尚未推送的提交可以 amend/squash。剩下的两个缺口靠规则约束（见 backend/alembic/README.md）。

配置文本守卫（提前提醒；migrations 任务不装 alembic）：``backend/alembic.ini`` 用 configparser 按键名
解析，``[alembic]`` 的 ``script_location`` 必须是 ``%(here)s/alembic``，不能有 ``version_locations``、
``version_path_separator`` 键（``recursive_version_locations`` 等其他键不受影响）；``backend/pyproject.toml``
用 tomllib 解析，不能有 ``[tool.alembic]`` 段。真正的保证在 backend 任务的
``backend/tests/test_migration_load_set.py``：按生产方式运行 ``alembic upgrade head`` 后，实际加载的迁移
文件必须恰好是 HEAD 跟踪的 V 下的文件（env.py 运行时改目录等写法只能由它发现，QA G4）。

退出码：0 通过；1 有违规；2 无法比较（浅克隆、base 为空或不存在）。只读 Git，不改工作区。
"""

from __future__ import annotations

import argparse
import configparser
import subprocess
import sys
import tomllib
from dataclasses import dataclass
from pathlib import Path

VERSIONS = "backend/alembic/versions/"
ALEMBIC_INI = "backend/alembic.ini"
PYPROJECT = "backend/pyproject.toml"
ALLOWED_MODE = "100644"
EXPECTED_SCRIPT_LOCATION = "%(here)s/alembic"
FROZEN_MESSAGE = "迁移提交后不能修改，请恢复原内容并新建修订号"
FULL_HISTORY_HINT = "needs full history: actions/checkout fetch-depth: 0, or git fetch --unshallow"

# (mode, blob)：mode 也比较，单独改可执行位同样算修改。
Entry = tuple[str, str]


class GitError(RuntimeError):
    """git 命令失败或历史不完整（退出码 2）。"""


@dataclass(frozen=True)
class Introduction:
    """某个提交引入（所有父提交都没有）的迁移条目。"""

    path: str
    entry: Entry
    commit: str


def git(*args: str) -> str:
    """运行只读 git 命令并返回 stdout；失败时抛 GitError。"""
    result = subprocess.run(["git", *args], capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise GitError(f"git {' '.join(args)}: {result.stderr.strip()}")
    return result.stdout


def tree_entries(commit: str) -> dict[str, Entry]:
    """读取某个提交里 V 下的完整清单 {路径: (mode, blob)}；``--full-tree`` 让路径相对仓库根。"""
    output = git("ls-tree", "-r", "--full-tree", commit, "--", VERSIONS)
    entries: dict[str, Entry] = {}
    for line in output.splitlines():
        meta, path = line.split("\t", 1)
        mode, _kind, blob = meta.split()
        entries[path] = (mode, blob)
    return entries


def describe(commit: str) -> str:
    return git("log", "-1", "--format=%h %s", commit).strip()


def resolve_base(base_ref: str) -> str:
    """校验历史完整并求 merge-base；浅克隆、空 base、base 不存在都抛 GitError（退出码 2）。"""
    if git("rev-parse", "--is-shallow-repository").strip() == "true":
        raise GitError(f"shallow repository; {FULL_HISTORY_HINT}")
    if not base_ref.strip() or set(base_ref.strip()) == {"0"}:
        raise GitError(f"empty base ref; {FULL_HISTORY_HINT}")
    return git("merge-base", base_ref, "HEAD").strip()


def introductions(base: str) -> list[Introduction]:
    """规则 (b)：base..HEAD 中每个提交引入的条目（该路径在它所有父提交中都不存在）。"""
    found: list[Introduction] = []
    trees: dict[str, dict[str, Entry]] = {}

    def tree(commit: str) -> dict[str, Entry]:
        if commit not in trees:
            trees[commit] = tree_entries(commit)
        return trees[commit]

    for line in git(
        "rev-list", "--topo-order", "--reverse", "--parents", f"{base}..HEAD"
    ).splitlines():
        commit, *parents = line.split()
        parent_paths = set().union(*(tree(p).keys() for p in parents)) if parents else set()
        for path, entry in tree(commit).items():
            if path not in parent_paths:
                found.append(Introduction(path, entry, commit))
    return found


def history_problems(base: str, base_label: str) -> tuple[list[str], list[str]]:
    """按规则 (a)(b)(c) 和 (d) 返回两组违规说明 (冻结违规, 文件类型违规)，每行写明文件和提交。

    ``base_label`` 只用于输出：写实际的基准 ref 和提交（push 事件的 before 或显式 --base 可能
    是分支提交，不能一律称为 main）。
    """
    head = tree_entries("HEAD")
    base_tree = tree_entries(base)
    problems: list[str] = []
    reported: set[str] = set()

    def mismatch(path: str, entry: Entry, origin: str) -> None:
        current = head.get(path)
        if current != entry:
            reported.add(path)
        if current is None:
            problems.append(f"{path}: 已删除或改名 (deleted or renamed; {origin})")
        elif current != entry:
            problems.append(f"{path}: 内容或模式已改变 (changed; {origin})")

    for path, entry in sorted(base_tree.items()):  # (a)
        added = git("log", "-1", "--diff-filter=A", "--format=%h %s", base, "--", path).strip()
        mismatch(path, entry, f"in base {base_label} since {added or base[:12]}")

    intros = introductions(base)
    for intro in intros:  # (b)
        mismatch(intro.path, intro.entry, f"first committed in {describe(intro.commit)}")

    kinds: list[str] = []
    for path, (mode, _blob) in sorted(head.items()):  # (d) HEAD
        kinds += file_kind_problems(path, mode, "in HEAD")
    for intro in intros:  # (d) 每次引入（之后改回 100644 也要报：引入时的形态已被冻结）
        kinds += file_kind_problems(
            intro.path, intro.entry[0], f"first committed in {describe(intro.commit)}"
        )

    known = {(path, entry) for path, entry in base_tree.items()}
    known |= {(intro.path, intro.entry) for intro in intros}
    for path, entry in sorted(head.items()):  # (c)
        if (path, entry) not in known and path not in reported:
            problems.append(
                f"{path}: HEAD 中的版本既不在基准 {base_label} 中，也不是本分支某次提交引入的 "
                "(modified copy of an inherited migration)"
            )
    return list(dict.fromkeys(problems)), list(dict.fromkeys(kinds))


def file_kind_problems(path: str, mode: str, origin: str) -> list[str]:
    """规则 (d)：V 下只能是模式 100644 的 .py 文件；否则返回写明文件和模式的说明。"""
    if mode == ALLOWED_MODE and path.endswith(".py"):
        return []
    kinds = {"120000": "symlink", "160000": "submodule", "100755": "executable"}
    kind = kinds.get(mode, "not a .py file" if mode == ALLOWED_MODE else "unexpected mode")
    return [
        f"{path}: mode {mode} ({kind}) is not allowed; {VERSIONS} may only contain regular "
        f"non-executable .py files (mode {ALLOWED_MODE}) ({origin})"
    ]


def config_problems(root: Path) -> list[str]:
    """Alembic 配置文本守卫：按键名解析，不做子串匹配（QA G9）。

    只是提前提醒：env.py 运行时改目录、``-c``/``ALEMBIC_CONFIG`` 等写法由 backend 任务的实际加载集合
    测试和调用点测试发现。
    """
    problems: list[str] = []
    parser = configparser.ConfigParser(interpolation=None)  # 与 Alembic 一样，键名不区分大小写
    try:
        parser.read(root / ALEMBIC_INI, encoding="utf-8")
    except configparser.Error as error:
        return [f"{ALEMBIC_INI}: cannot parse ({error.__class__.__name__})"]
    section = parser["alembic"] if parser.has_section("alembic") else {}
    if section.get("script_location") != EXPECTED_SCRIPT_LOCATION:
        problems.append(f"{ALEMBIC_INI}: script_location must be {EXPECTED_SCRIPT_LOCATION}")
    for key in ("version_locations", "version_path_separator"):
        if key in section:
            problems.append(f"{ALEMBIC_INI}: {key} is not allowed (only {VERSIONS} is checked)")
    pyproject = root / PYPROJECT
    if pyproject.exists():
        try:
            data = tomllib.loads(pyproject.read_text(encoding="utf-8"))
        except tomllib.TOMLDecodeError as error:
            return [*problems, f"{PYPROJECT}: cannot parse ({error})"]
        if "alembic" in data.get("tool", {}):
            problems.append(
                f"{PYPROJECT}: [tool.alembic] is not allowed (Alembic reads it; configure "
                f"Alembic only in {ALEMBIC_INI})"
            )
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="origin/main", help="比较基准，默认 origin/main")
    args = parser.parse_args()
    try:
        base = resolve_base(args.base)
        problems, kinds = history_problems(base, f"{args.base} @ {base[:12]}")
        root = Path(git("rev-parse", "--show-toplevel").strip())
    except GitError as error:
        print(f"Cannot compare with {args.base!r}: {error}")
        return 2
    config = config_problems(root)
    if problems:
        print(f"{FROZEN_MESSAGE} (migrations are frozen once committed; base {base[:12]}):")
        print("\n".join("  " + item for item in problems))
    if kinds:
        print(f"{VERSIONS} 只能放模式 100644 的 .py 普通文件 (regular files only):")
        print("\n".join("  " + item for item in kinds))
    if config:
        print("Alembic 配置不能使用 backend/alembic/versions 以外的迁移目录:")
        print("\n".join("  " + item for item in config))
    if problems or kinds or config:
        return 1
    print(f"Migration freeze check passed against {args.base} (merge-base {base[:12]}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
