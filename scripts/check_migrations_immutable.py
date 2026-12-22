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

由此：后续提交修改/删除/改名/改模式、合并提交夹带修改、删除后用不同内容重建都会失败；
删除后用相同内容重建、恢复原内容再新建修订号会通过。比较的是 git blob，所以工作区的 CRLF
（被 ``.gitattributes`` 规范成 LF）不影响结果，而提交进去的 CRLF、BOM、空行都算修改。

冻结粒度是“提交”：Git 历史无法知道哪些提交推送过，所以新迁移要在一个提交里写完再推送；
本地尚未推送的提交可以 amend/squash。剩下的两个缺口靠规则约束（见 backend/alembic/README.md）。

另外检查 Alembic 配置没有把迁移目录指到 V 之外（``alembic.ini`` 的 ``script_location`` 必须是
``%(here)s/alembic``，``alembic.ini`` 和 ``env.py`` 不能设置 ``version_locations``），否则别的目录
里的迁移不受本检查约束。后端测试另用 Alembic 的 ScriptDirectory 复核实际生效的目录。

退出码：0 通过；1 有违规；2 无法比较（浅克隆、base 为空或不存在）。只读 Git，不改工作区。
"""

from __future__ import annotations

import argparse
import configparser
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

VERSIONS = "backend/alembic/versions/"
ALEMBIC_INI = "backend/alembic.ini"
ENV_PY = "backend/alembic/env.py"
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


def history_problems(base: str, base_label: str) -> list[str]:
    """按规则 (a)(b)(c) 返回违规说明（每行写明文件和它出现的提交）。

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

    known = {(path, entry) for path, entry in base_tree.items()}
    known |= {(intro.path, intro.entry) for intro in intros}
    for path, entry in sorted(head.items()):  # (c)
        if (path, entry) not in known and path not in reported:
            problems.append(
                f"{path}: HEAD 中的版本既不在基准 {base_label} 中，也不是本分支某次提交引入的 "
                "(modified copy of an inherited migration)"
            )
    return list(dict.fromkeys(problems))


def config_problems(root: Path) -> list[str]:
    """Alembic 配置不能把迁移目录指到 V 之外（纯文本检查，CI migrations 任务不装 alembic）。"""
    problems: list[str] = []
    parser = configparser.ConfigParser(interpolation=None)
    parser.read(root / ALEMBIC_INI, encoding="utf-8")
    section = parser["alembic"] if parser.has_section("alembic") else {}
    if section.get("script_location") != EXPECTED_SCRIPT_LOCATION:
        problems.append(f"{ALEMBIC_INI}: script_location must be {EXPECTED_SCRIPT_LOCATION}")
    for key in ("version_locations", "version_path_separator"):
        if key in section:
            problems.append(f"{ALEMBIC_INI}: {key} is not allowed (only {VERSIONS} is checked)")
    for name in (ENV_PY, ALEMBIC_INI):
        path = root / name
        if path.exists() and "version_locations" in path.read_text(encoding="utf-8"):
            problems.append(f"{name}: must not set version_locations (only {VERSIONS} is checked)")
    return list(dict.fromkeys(problems))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="origin/main", help="比较基准，默认 origin/main")
    args = parser.parse_args()
    try:
        base = resolve_base(args.base)
        problems = history_problems(base, f"{args.base} @ {base[:12]}")
        root = Path(git("rev-parse", "--show-toplevel").strip())
    except GitError as error:
        print(f"Cannot compare with {args.base!r}: {error}")
        return 2
    config = config_problems(root)
    if problems:
        print(f"{FROZEN_MESSAGE} (migrations are frozen once committed; base {base[:12]}):")
        print("\n".join("  " + item for item in problems))
    if config:
        print("Alembic 配置不能使用 backend/alembic/versions 以外的迁移目录:")
        print("\n".join("  " + item for item in config))
    if problems or config:
        return 1
    print(f"Migration freeze check passed against {args.base} (merge-base {base[:12]}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
